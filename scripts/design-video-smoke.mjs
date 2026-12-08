// Run with node_modules/.bin/electron scripts/design-video-smoke.mjs <output> [--webm] [--runtime].
import { app, BrowserWindow, protocol, session } from 'electron';
import assert from 'node:assert/strict';
import { copyFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createServer } from 'vite';
import { BlobSource, Input, MP4, WEBM } from 'mediabunny';
import { openAsBlob } from 'node:fs';

const [destination, ...flags] = process.argv.slice(2);
const forceWebm = flags.includes('--webm');
if (!destination || flags.some((flag) => !['--webm', '--runtime'].includes(flag))) {
  console.error('Usage: electron scripts/design-video-smoke.mjs <output> [--webm] [--runtime]');
  app.exit(2);
} else {
  protocol.registerSchemesAsPrivileged([{
    scheme: 'design-video',
    privileges: { standard: true, secure: true, stream: true, supportFetchAPI: true, corsEnabled: true },
  }]);
  app.on('window-all-closed', () => {});
  void app.whenReady().then(main).catch((error) => { console.error(error); app.exit(1); });
}

async function main() {
  const dir = await mkdtemp(join(tmpdir(), 'triumvir-video-smoke-'));
  globalThis.designSmokeElectron = { BrowserWindow, session };
  const server = await createServer({
    plugins: [{
      name: 'design-smoke-electron',
      enforce: 'pre',
      resolveId(id) { if (id === 'virtual:design-smoke-electron') return '\0design-smoke-electron'; },
      load(id) {
        if (id === '\0design-smoke-electron') return 'export const { BrowserWindow, session } = globalThis.designSmokeElectron;';
      },
    }],
    ssr: { noExternal: ['electron'] },
    configFile: false, logLevel: 'error', resolve: { alias: [{ find: /^electron$/, replacement: 'virtual:design-smoke-electron' },
      { find: '@shared', replacement: join(import.meta.dirname, '..', 'src', 'shared') }] },
    server: { middlewareMode: true, hmr: false, ws: false },
  });
  let exitCode = 0;
  try {
    const [{ DesignStore }, { ChromiumVideoRenderer }, { DesignGenerator }, { VideoGenerator }, { adapters }] = await Promise.all([
      server.ssrLoadModule('/src/main/design/store.ts'), server.ssrLoadModule('/src/main/design/video-render.ts'),
      server.ssrLoadModule('/src/main/design/generate.ts'), server.ssrLoadModule('/src/main/design/video-generate.ts'),
      server.ssrLoadModule('/src/main/agents/registry.ts'),
    ]);
    const store = new DesignStore(dir);
    const renderer = new ChromiumVideoRenderer(resolve('out/renderer'), store, forceWebm);
    const video = new VideoGenerator(store, renderer);
    const generator = new DesignGenerator(store, dir, adapters, undefined, true, undefined, video);
    let project = await store.create('Video smoke');
    const shots = ['a', 'b'].map((id) => ({
      id, name: id, kind: 'code', durationFrames: id === 'a' ? 96 : 90, html: '<span></span>',
      css: `.shot-root{width:1280px;height:720px;background:${id === 'a' ? '#193850' : '#a1434a'};}span{display:block;position:absolute;top:220px;width:75px;height:75px;background:#ffe9a0;animation:slide 3s linear both;}@keyframes slide{to{transform:translateX(900px);}}`,
      overlays: [{ id: 'sub', kind: 'subtitle', x: 200, y: 610, width: 880, height: 80,
        startFrame: 0, endFrame: 90, color: '#ffffff', fontSize: 44, text: `Scene ${id.toUpperCase()}` }],
      ...(id === 'a' ? { transitionToNext: { kind: 'crossfade', durationFrames: 6 } } : {}),
    }));
    project = await store.update(project.id, (live) => ({ ...live, cards: [{
      id: 'video', kind: 'video', createdAt: 0, name: 'Video smoke', origin: 'local', x: 0, y: 0,
      timeline: { aspectRatio: '16:9', fps: 30, shots },
    }] }));
    const run = async (op) => {
      console.log(op.kind, op.shotId ?? '');
      await new Promise((done, reject) => {
        generator.generate(project.id, op, project.rev, (event) => {
          if (event.type === 'error') reject(new Error(JSON.stringify(event.error)));
          if (event.type === 'video-progress' && event.progress && (event.progress.completed % 30 === 0 || event.progress.completed === event.progress.total)) {
            console.log(event.phase, event.progress.completed, '/', event.progress.total);
          }
          if (event.type === 'done') done();
        }).catch(reject);
      });
      project = await store.open(project.id);
    };
    for (const { id } of shots) await run({ kind: 'video-render-shot', cardId: 'video', shotId: id });
    await run({ kind: 'video-compose', cardId: 'video' });
    assert.equal(project.assets.length, 5);
    const info = await store.videoFile(project.id, project.cards[0].composition.assetId);
    assert.equal(info.mime, forceWebm ? 'video/webm' : 'video/mp4');
    await copyFile(info.path, resolve(destination));

    const input = new Input({ formats: [MP4, WEBM], source: new BlobSource(await openAsBlob(info.path)) });
    try {
      const track = await input.getPrimaryVideoTrack();
      assert(track);
      const duration = await track.computeDuration();
      const stats = await track.computePacketStats();
      const width = await track.getDisplayWidth();
      const height = await track.getDisplayHeight();
      assert(Math.abs(duration - 6) < 0.04);
      assert.equal(width, 1280);
      assert.equal(height, 720);
      assert.equal(stats.packetCount, 180);
      assert(Math.abs(stats.averagePacketRate - 30) < 0.05);
      assert.equal((await input.getAudioTracks()).length, 0);
      console.log(JSON.stringify({ mime: info.mime, codec: await track.getCodec(), width, height,
        duration, frames: stats.packetCount, fps: stats.averagePacketRate, bytes: info.size }));
    } finally {
      input.dispose();
    }

    const cancelled = [];
    await new Promise((done, reject) => {
      generator.generate(project.id, { kind: 'video-compose', cardId: 'video' }, project.rev, (event) => {
        if (event.type === 'video-progress' && event.progress?.completed === 6) generator.cancel(event.taskId);
        if (event.type === 'video-card' || event.type === 'error') cancelled.push(event);
        if (event.type === 'done') done();
      }).catch(reject);
    });
    assert.deepEqual(cancelled.map((event) => [event.type, event.error?.code]), [['error', 'CANCELLED']]);
    assert.deepEqual(await store.open(project.id), project);
    console.log('Cancellation verified without publishing new assets.');
  } catch (error) {
    console.error(error);
    exitCode = 1;
  } finally {
    await server.close();
    await rm(dir, { recursive: true, force: true });
    app.exit(exitCode);
  }
}

// node_modules/.bin/electron scripts/design-p4-export-smoke.mjs <export-directory>
import { app, BrowserWindow } from 'electron';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createServer } from 'vite';

const destination = process.argv[2];
app.on('window-all-closed', () => {});
if (!destination || process.argv.length !== 3) {
  console.error('Usage: electron scripts/design-p4-export-smoke.mjs <export-directory>');
  app.exit(2);
} else {
  void app.whenReady().then(main).then(() => app.exit(0), (error) => {
    console.error(error);
    app.exit(1);
  });
}

async function main() {
  const selectedDir = resolve(destination);
  await mkdir(selectedDir, { recursive: true });
  const userData = await mkdtemp(join(tmpdir(), 'triumvir-p4-smoke-'));
  globalThis.designSmokeElectron = { BrowserWindow };
  const server = await createServer({
    configFile: false, logLevel: 'error', ssr: { noExternal: ['electron'] },
    resolve: { alias: [
      { find: /^electron$/, replacement: 'virtual:design-smoke-electron' },
      { find: '@shared', replacement: join(import.meta.dirname, '..', 'src', 'shared') },
    ] },
    plugins: [{
      name: 'design-smoke-electron',
      resolveId(id) { if (id === 'virtual:design-smoke-electron') return '\0design-smoke-electron'; },
      load(id) { if (id === '\0design-smoke-electron') return 'export const { BrowserWindow } = globalThis.designSmokeElectron;'; },
    }],
    server: { middlewareMode: true, hmr: false, ws: false },
  });
  try {
    const [{ DesignStore }, { ChromiumImageRenderer }, { exportSlides, exportBrand }, { sampleSpec }] = await Promise.all([
      server.ssrLoadModule('/src/main/design/store.ts'), server.ssrLoadModule('/src/main/design/image-render.ts'),
      server.ssrLoadModule('/src/main/design/p4-export.ts'), server.ssrLoadModule('/src/shared/design/test-fixture.ts'),
    ]);
    const runtimeDir = resolve('out/renderer');
    const store = new DesignStore(userData);
    let project = await store.create('P4 export smoke');
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="300" height="150" viewBox="0 0 300 150"><rect width="300" height="150" fill="#165a72"/></svg>';
    const logoFile = join(userData, 'fixture.svg');
    await writeFile(logoFile, svg);
    const asset = await store.importAsset(project.id, logoFile);
    const { tokens, components } = sampleSpec();
    const card = { id: 'slides', kind: 'slides', origin: 'local', x: 0, y: 0, createdAt: 0, annotations: [], spec: {
      specVersion: 1, aspectRatio: '16:9', name: 'Slide export', tokens, components,
      slides: [
        { id: 'one', title: 'First slide', layout: 'title', blocks: [] },
        { id: 'two', title: 'Second slide', layout: 'image-text', imageAssetId: asset.id, blocks: [] },
      ],
    } };
    const brand = { ...card, id: 'brand', kind: 'brand', spec: {
      specVersion: 1, name: 'Brand export', palette: tokens.color,
      fonts: { family: tokens.font.family, mono: tokens.font.mono, weightRegular: tokens.font.weightRegular, weightBold: tokens.font.weightBold },
      logo: { kind: 'asset', assetId: asset.id },
      examples: ['business-card', 'app-icon'].map((kind) => ({ id: kind, kind, composition: { width: 300, height: 150, layers: [] } })),
    } };
    project = await store.update(project.id, (live) => ({ ...live, cards: [card, brand], assets: [asset] }));

    for (const [aspectRatio, pageWidth] of [['16:9', 960], ['4:3', 720]]) {
      const slides = { ...card, spec: { ...card.spec, aspectRatio } };
      const output = await exportSlides(store, project.id, slides, 'pdf', selectedDir, runtimeDir);
      const file = join(output.dir, output.files[0]);
      const pdf = (await readFile(file)).toString('latin1');
      assert(pdf.startsWith('%PDF-'));
      assert.equal([...pdf.matchAll(/\/Type \/Page\b/g)].length, 2);
      assert.deepEqual([...pdf.matchAll(/\/MediaBox\s*\[\s*0\s+0\s+([\d.]+)\s+([\d.]+)/g)]
        .map((match) => [Number(match[1]), Number(match[2])]), [[pageWidth, 540], [pageWidth, 540]]);
      console.log('PDF', aspectRatio, file);
    }
    const html = await exportSlides(store, project.id, card, 'html', selectedDir, runtimeDir);
    const htmlFile = join(html.dir, html.files[0]);
    const window = new BrowserWindow({ show: false, webPreferences: { sandbox: true, nodeIntegration: false } });
    try {
      await window.loadFile(htmlFile);
      const contents = await window.webContents.executeJavaScript(`(async () => {
        await window.__DESIGN_SLIDES__.ready;
        return {
          titles: [...document.querySelectorAll('.ds-slide h1')].map((node) => node.textContent),
          image: document.querySelector('.ds-slide img').naturalWidth,
        };
      })()`);
      assert.deepEqual(contents, { titles: ['First slide', 'Second slide'], image: 300 });
      console.log('HTML', htmlFile);
    } finally {
      window.destroy();
    }
    const renderer = new ChromiumImageRenderer(runtimeDir);
    for (const format of ['svg', 'png', 'tokens-json']) {
      const output = await exportBrand(store, project.id, brand, format, renderer, selectedDir);
      const file = join(output.dir, output.files[0]);
      const result = await readFile(file);
      if (format === 'svg') assert(result.toString('utf8').includes('<rect'));
      if (format === 'png') {
        assert.equal(result.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
        assert.deepEqual([result.readUInt32BE(16), result.readUInt32BE(20)], [300, 150]);
      }
      if (format === 'tokens-json') assert.deepEqual(JSON.parse(result.toString('utf8')), {
        name: brand.spec.name, palette: brand.spec.palette, fonts: brand.spec.fonts,
      });
      console.log(format, file);
    }
  } finally {
    await server.close();
    await rm(userData, { recursive: true, force: true });
  }
}

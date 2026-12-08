import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DESIGN_PROJECT_SCHEMA_VERSION, type ImageCard } from '@shared/design/types';
import { DesignStore, migrateProject } from './store';

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+c4xkAAAAASUVORK5CYII=';
let dir: string;
let store: DesignStore;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'triumvir-design-store-'));
  store = new DesignStore(dir);
});
afterEach(() => rm(dir, { recursive: true, force: true }));

describe('设计项目存储', () => {
  it('创建、重开、列出、保存和移除项目', async () => {
    expect(await store.list()).toEqual([]);
    const project = await store.create('  投资仪表板 ');
    expect(project).toMatchObject({ name: '投资仪表板', rev: 0, schemaVersion: DESIGN_PROJECT_SCHEMA_VERSION, settings: { crossReview: false } });
    expect(JSON.parse(await readFile(join(dir, 'design', project.id, 'project.json'), 'utf8'))).toEqual(project);
    const updated = await store.save(project.id, 0, [{ op: 'replace', path: '/name', value: '组合' }]);
    expect(updated).toMatchObject({ name: '组合', rev: 1 });
    expect(await new DesignStore(dir).open(project.id)).toEqual(updated);
    expect(await store.list()).toMatchObject([{ id: project.id, name: '组合', cardCount: 0 }]);
    expect(await store.remove(project.id)).toBe(true);
    await expect(store.open(project.id)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(store.open('../project')).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('对同一 rev 的竞争保存仅接受一次，失败写入不增加 rev', async () => {
    const project = await store.create('初稿');
    const winner = store.save(project.id, 0, [{ op: 'replace', path: '/name', value: '版本 A' }]);
    const loser = store.save(project.id, 0, [{ op: 'replace', path: '/name', value: '版本 B' }]);
    await expect(loser).rejects.toMatchObject({ code: 'CONFLICT', retryable: true });
    await expect(winner).resolves.toMatchObject({ rev: 1, name: '版本 A' });
    await expect(store.save(project.id, 1, [{ op: 'replace', path: '/cards/0/x', value: 20 }])).rejects.toThrow();
    expect(await store.open(project.id)).toMatchObject({ rev: 1, name: '版本 A' });
  });

  it('导入只写素材文件，注册素材和引用卡片可在一次 save 提交', async () => {
    const project = await store.create('有素材');
    const image = join(dir, 'reference.png');
    await writeFile(image, Buffer.from(PNG, 'base64'));
    const asset = await store.importAsset(project.id, image);
    expect(await store.open(project.id)).toMatchObject({ rev: 0, assets: [] });
    await store.save(project.id, 0, [
      { op: 'add', path: '/assets/-', value: asset },
      { op: 'add', path: '/cards/-', value: { id: 'ref', kind: 'reference', x: 0, y: 0, createdAt: 0, asset } },
    ]);
    await expect(store.assetUrl(project.id, asset.id)).resolves.toBe(`data:image/png;base64,${PNG}`);
  });

  it('迁移入口逐版本执行并拒绝未知版本', async () => {
    const project = await store.create('迁移样本');
    expect(migrateProject(project)).toEqual(project);
    const old = { ...project, schemaVersion: 0 };
    const steps = new Map([
      [0, (raw: Record<string, unknown>) => ({ ...raw, schemaVersion: 1 })],
      [1, (raw: Record<string, unknown>) => ({ ...raw, schemaVersion: 2 })],
    ]);
    expect(migrateProject(old, steps)).toEqual(project);
    expect(() => migrateProject({ ...project, schemaVersion: 3 })).toThrow('无法读取');
    expect(() => migrateProject(old, new Map([[0, () => old]]))).toThrow('迁移未生成预期版本');
  });

  it('保留 P1 卡片和 rev，下一次保存落盘为 v2 并支持图片卡片', async () => {
    const project = await store.create('历史项目');
    const filename = join(dir, 'design', project.id, 'project.json');
    const group = { id: 'g', kind: 'group', label: '原分组', x: 50, y: 60, createdAt: 1 };
    const legacy = { ...project, schemaVersion: 1, rev: 4, cards: [group] };
    await writeFile(filename, JSON.stringify(legacy));
    await expect(store.open(project.id)).resolves.toEqual({ ...legacy, schemaVersion: 2 });
    const card: ImageCard = {
      kind: 'image', origin: 'local', id: 'picture', name: '分层图片', groupId: 'g', x: 30, y: 40, createdAt: 1,
      composition: { width: 320, height: 240, layers: [
        { kind: 'ai', id: 'background', x: 0, y: 0, width: 320, height: 240, opacity: 1, blendMode: 'normal',
          prompt: '蓝色背景', referenceAssetIds: [] },
      ] },
    };
    const next = await store.save(project.id, 4, [{ op: 'add', path: '/cards/-', value: card }]);
    expect(next).toMatchObject({ schemaVersion: 2, rev: 5, cards: [group, card] });
    expect(JSON.parse(await readFile(filename, 'utf8'))).toEqual(next);
    await expect(store.save(project.id, 5, [
      { op: 'add', path: '/cards/1/composition/layers/0/resultAssetId', value: 'missing' },
    ])).rejects.toMatchObject({ code: 'INVALID_PROJECT' });
  });

  it('导入和已入库图片读取均拦截错标尺寸的 PNG', async () => {
    const project = await store.create('pixel limit');
    const path = join(dir, 'reference.png');
    const image = Buffer.from(PNG, 'base64');
    image.writeUInt32BE(32768, 16);
    await writeFile(path, image);
    await expect(store.importAsset(project.id, path)).rejects.toMatchObject({ code: 'INVALID_ASSET' });

    await writeFile(path, Buffer.from(PNG, 'base64'));
    const asset = await store.importAsset(project.id, path);
    await store.save(project.id, project.rev, [{ op: 'add', path: '/assets/-', value: asset }]);
    await writeFile(join(dir, 'design', project.id, asset.file), image);
    await expect(store.assetUrl(project.id, asset.id)).rejects.toMatchObject({ code: 'INVALID_ASSET' });
  });

  it('保留已落盘的早期长提示词，拒绝新写入的超长图层', async () => {
    const project = await store.create('legacy prompt');
    const geometry = { id: 'layer', x: 0, y: 0, width: 40, height: 40, opacity: 1, blendMode: 'normal' } as const;
    const ai: ImageCard = {
      kind: 'image', id: 'old', name: 'Old image', origin: 'local', x: 0, y: 0, createdAt: 0,
      composition: { width: 40, height: 40, layers: [
        { ...geometry, kind: 'ai', prompt: '原'.repeat(16_001), referenceAssetIds: [] },
      ] },
    };
    await writeFile(join(dir, 'design', project.id, 'project.json'), JSON.stringify({ ...project, cards: [ai] }));
    await expect(store.open(project.id)).resolves.toMatchObject({ cards: [ai] });
    await store.save(project.id, 0, [{ op: 'replace', path: '/name', value: 'Still readable' }]);
    await expect(store.save(project.id, 1, [
      { op: 'replace', path: '/cards/0/composition/layers/0/prompt', value: '新'.repeat(16_001) },
    ])).rejects.toMatchObject({ code: 'INVALID_PROJECT' });
    await expect(store.save(project.id, 1, [
      { op: 'add', path: '/cards/0/composition/layers/-', value: {
        ...geometry, id: 'new', kind: 'svg', svg: '<svg>' + ' '.repeat(256_000) + '</svg>',
      } },
    ])).rejects.toMatchObject({ code: 'INVALID_PROJECT' });
  });

  it('以标准 SVG MIME 导入并兼容旧素材记录', async () => {
    const project = await store.create('SVG 参考图');
    const image = join(dir, 'reference.SVG');
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="2" height="2"><rect width="2" height="2"/></svg>';
    await writeFile(image, svg);
    const asset = await store.importAsset(project.id, image);
    expect(asset.mime).toBe('image/svg+xml');
    const next = await store.save(project.id, 0, [
      { op: 'add', path: '/assets/-', value: { ...asset, mime: 'image/svg' } },
    ]);
    await expect(store.assetUrl(project.id, asset.id))
      .resolves.toBe(`data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`);
    await expect(store.save(project.id, next.rev, [{ op: 'replace', path: '/name', value: '旧素材仍可保存' }]))
      .resolves.toMatchObject({ rev: 2 });
  });
});

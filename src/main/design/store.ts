import { randomUUID } from 'node:crypto';
import { constants, existsSync, lstatSync } from 'node:fs';
import { copyFile, lstat, mkdir, open, readFile, readdir, rename, rm, stat } from 'node:fs/promises';
import { extname, isAbsolute, join } from 'node:path';
import { z } from 'zod';
import { applyPatch } from '@shared/design/patch';
import { DESIGN_PROJECT_SCHEMA_VERSION, type AssetRef, type DesignProject, type DesignProjectSummary, type Patch, type VideoArtifact } from '@shared/design/types';
import { writeJsonAtomic } from '../util/fsAtomic';
import { DesignFailure } from './errors';
import { assertBitmap, imageBytes, MAX_ASSET_BYTES, type RasterImage } from './image-bytes';
import { assertEmbeddedBitmapSizes } from './image-svg';
import { hasStaleVideoArtifacts } from './video-timeline';
import { videoBytes, MAX_VIDEO_BYTES, type VideoBytes } from './video-bytes';
import { MAX_LAYER_PROMPT, MAX_LAYER_SVG, patchSchema, projectSchema } from './schema';

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const IMAGE_TYPES: Record<string, string> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp',
  '.gif': 'image/gif', '.avif': 'image/avif', '.bmp': 'image/bmp', '.svg': 'image/svg+xml',
};
type Migration = (document: Record<string, unknown>) => Record<string, unknown>;
const migrations: ReadonlyMap<number, Migration> = new Map([
  [1, (document) => ({ ...document, schemaVersion: 2 })],
  [2, (document) => ({ ...document, schemaVersion: 3 })],
]);

const artifactReceipt = z.tuple([
  z.string(), z.string().nullable(), z.enum(['poster', 'clip', 'composition']),
  z.string().regex(UUID), z.string().regex(/^[0-9a-f]{64}$/),
]);
const artifactHistory = z.array(artifactReceipt);
type ArtifactReceipt = z.infer<typeof artifactReceipt>;

function* videoReceipts(project: DesignProject): Generator<ArtifactReceipt> {
  function receipt(cardId: string, shotId: string | null, kind: ArtifactReceipt[2], artifact: VideoArtifact): ArtifactReceipt {
    return [cardId, shotId, kind, artifact.assetId, artifact.sourceHash];
  }
  for (const card of project.cards) {
    if (card.kind !== 'video') continue;
    if (card.composition) yield receipt(card.id, null, 'composition', card.composition);
    for (const shot of card.timeline.shots) {
      if (shot.poster) yield receipt(card.id, shot.id, 'poster', shot.poster);
      if (shot.clip) yield receipt(card.id, shot.id, 'clip', shot.clip);
    }
  }
}

function assetFilename(asset: AssetRef): string | undefined {
  const extension = extname(asset.file).toLowerCase();
  const filename = `${asset.id}${extension}`;
  const validMime = IMAGE_TYPES[extension] === asset.mime ||
    (extension === '.svg' && asset.mime === 'image/svg') || (extension === '.mp4' && asset.mime === 'video/mp4') ||
    (extension === '.webm' && asset.mime === 'video/webm');
  if (UUID.test(asset.id) && validMime &&
      asset.file.replaceAll('\\', '/') === ['assets', filename].join('/')) return filename;
}

function parseProject(document: unknown, code: string): DesignProject {
  const parsed = projectSchema.safeParse(document);
  if (!parsed.success) {
    const field = parsed.error.issues[0]?.path.join('.') || '根节点';
    throw new DesignFailure(code, `设计项目数据无效（${field}）`);
  }
  for (const card of parsed.data.cards) {
    if (card.kind === 'video' && hasStaleVideoArtifacts(card)) {
      throw new DesignFailure(code, '视频分镜规格已变更，请同时清理失效的静帧、片段或整片引用');
    }
    if (card.kind !== 'image') continue;
    for (const layer of card.composition.layers) {
      if (layer.kind === 'svg') assertEmbeddedBitmapSizes(layer.svg);
    }
  }
  return parsed.data;
}

export function migrateProject(document: unknown, steps: ReadonlyMap<number, Migration> = migrations): DesignProject {
  if (!document || typeof document !== 'object' || Array.isArray(document)) {
    throw new DesignFailure('INVALID_PROJECT', '设计项目文件格式无效');
  }
  let current = document as Record<string, unknown>;
  while (current.schemaVersion !== DESIGN_PROJECT_SCHEMA_VERSION) {
    const version = current.schemaVersion;
    const step = typeof version === 'number' && Number.isInteger(version) && version >= 0 &&
      version < DESIGN_PROJECT_SCHEMA_VERSION ? steps.get(version) : undefined;
    if (!step) throw new DesignFailure('UNSUPPORTED_SCHEMA', '当前版本的 Triumvir 无法读取该设计项目');
    current = step(current);
    if (current.schemaVersion !== (version as number) + 1) {
      throw new DesignFailure('INVALID_PROJECT', '设计项目迁移未生成预期版本');
    }
  }
  return parseProject(current, 'INVALID_PROJECT');
}

export function assertRev(project: DesignProject, baseRev: number): void {
  if (project.rev !== baseRev) throw new DesignFailure('CONFLICT', '项目已在别处更新，请重新打开后再合并修改', true);
}

export class DesignStore {
  private readonly root: string;
  private readonly writes = new Map<string, Promise<unknown>>();

  constructor(userData: string) {
    this.root = join(userData, 'design');
  }

  private directory(id: string): string {
    if (typeof id !== 'string' || !UUID.test(id)) throw new DesignFailure('NOT_FOUND', '找不到该设计项目');
    return join(this.root, id);
  }

  private serial<T>(id: string, run: () => Promise<T>): Promise<T> {
    const task = (this.writes.get(id) ?? Promise.resolve()).then(run, run);
    this.writes.set(id, task);
    const clear = (): void => {
      if (this.writes.get(id) === task) this.writes.delete(id);
    };
    void task.then(clear, clear);
    return task;
  }

  private persist(dir: string, project: DesignProject, issued = new Map<string, ArtifactReceipt>()): void {
    for (const receipt of videoReceipts(project)) issued.set(JSON.stringify(receipt), receipt);
    writeJsonAtomic(join(dir, 'project.json'), issued.size ? { ...project, videoArtifactHistory: [...issued.values()] } : project);
  }

  async list(): Promise<DesignProjectSummary[]> {
    const children = await readdir(this.root, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    const projects = await Promise.all(children.filter((child) => child.isDirectory() && UUID.test(child.name))
      .map((child) => this.open(child.name).catch((error: unknown) => {
        if (error instanceof DesignFailure) return undefined;
        throw error;
      })));
    return projects.flatMap((project) => project
      ? [{ id: project.id, name: project.name, updatedAt: project.updatedAt, cardCount: project.cards.length }]
      : []).sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async create(name: string): Promise<DesignProject> {
    if (typeof name !== 'string' || !name.trim()) throw new DesignFailure('INVALID_INPUT', '请输入设计项目名称');
    const id = randomUUID();
    const dir = this.directory(id);
    const now = Date.now();
    const project: DesignProject = {
      schemaVersion: DESIGN_PROJECT_SCHEMA_VERSION, id, name: name.trim(), rev: 0, createdAt: now,
      updatedAt: now, cards: [], edges: [], assets: [], settings: { crossReview: false },
    };
    await mkdir(this.root, { recursive: true });
    await mkdir(dir);
    try {
      await mkdir(join(dir, 'assets'));
      this.persist(dir, project);
      return project;
    } catch (error) {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
      throw error;
    }
  }

  async open(id: string): Promise<DesignProject> {
    return (await this.readDocument(id)).project;
  }

  private async readDocument(id: string): Promise<{ project: DesignProject; issued: Map<string, ArtifactReceipt> }> {
    const raw = await readFile(join(this.directory(id), 'project.json'), 'utf8')
      .catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') throw new DesignFailure('NOT_FOUND', '找不到该设计项目');
        throw error;
      });
    let document: unknown;
    try {
      document = JSON.parse(raw.replace(/^\uFEFF/, ''));
    } catch {
      throw new DesignFailure('INVALID_PROJECT', '设计项目文件已损坏');
    }
    const issued = new Map<string, ArtifactReceipt>();
    if (document && typeof document === 'object' && 'videoArtifactHistory' in document) {
      const { videoArtifactHistory, ...data } = document;
      const parsed = artifactHistory.safeParse(videoArtifactHistory);
      if (!parsed.success) throw new DesignFailure('INVALID_PROJECT', '视频产物签发记录无效');
      for (const receipt of parsed.data) issued.set(JSON.stringify(receipt), receipt);
      document = data;
    }
    const project = migrateProject(document);
    if (project.id !== id) throw new DesignFailure('INVALID_PROJECT', '设计项目 ID 与文件目录不一致');
    // Earlier v3 projects have no history. Only their current backend-owned references can be seeded.
    for (const receipt of videoReceipts(project)) issued.set(JSON.stringify(receipt), receipt);
    return { project, issued };
  }

  update(id: string, mutate: (project: DesignProject) => DesignProject): Promise<DesignProject> {
    return this.updateDocument(id, mutate);
  }

  private updateDocument(id: string, mutate: (project: DesignProject, issued: ReadonlyMap<string, ArtifactReceipt>) => DesignProject) {
    const dir = this.directory(id);
    return this.serial(id, async () => {
      const { project: current, issued } = await this.readDocument(id);
      const next = this.nextRevision(current, mutate(current, issued));
      this.persist(dir, next, issued);
      return next;
    });
  }

  commitImages(id: string, images: RasterImage[], mutate: (project: DesignProject, assets: AssetRef[]) => DesignProject,
    signal: AbortSignal,
  ): Promise<{ project: DesignProject; assets: AssetRef[] }> {
    return this.commitMedia(id, images, mutate, signal);
  }

  commitMedia(id: string, media: (RasterImage | VideoBytes)[], mutate: (project: DesignProject, assets: AssetRef[]) => DesignProject,
    signal: AbortSignal,
  ): Promise<{ project: DesignProject; assets: AssetRef[] }> {
    const dir = this.directory(id);
    const assets = media.map(({ bytes, mime }) => {
      const asset = mime.startsWith('video/') ? videoBytes(bytes) : imageBytes(bytes);
      const id = randomUUID();
      return { id, mime: asset.mime, file: join('assets', `${id}.${asset.extension}`) };
    });
    return this.serial(id, async () => {
      const { project: current, issued } = await this.readDocument(id);
      signal.throwIfAborted();
      const next = this.nextRevision(current, mutate(current, assets));
      const written: string[] = [];
      try {
        for (const [index, asset] of assets.entries()) {
          const path = join(dir, asset.file);
          const handle = await open(path, 'wx');
          written.push(path);
          try {
            await handle.writeFile(media[index].bytes, { signal });
          } finally {
            await handle.close();
          }
        }
        signal.throwIfAborted();
        this.persist(dir, next, issued);
        return { project: next, assets };
      } catch (error) {
        await Promise.allSettled(written.map((path) => rm(path, { force: true })));
        throw error;
      }
    });
  }

  save(id: string, baseRev: number, patch: Patch): Promise<DesignProject> {
    return this.updateDocument(id, (current, issued) => {
      assertRev(current, baseRev);
      const ops = patchSchema.safeParse(patch);
      if (!ops.success || ops.data.some(({ op, path }) =>
        !(path === '/brief' && op === 'replace') && !/^\/(?:name|cards|edges|assets|settings)(?:\/|$)/.test(path))) {
        throw new DesignFailure('INVALID_PATCH', '修改包含无效操作或受保护字段');
      }
      const next = parseProject(applyPatch(current, ops.data), 'INVALID_PROJECT');
      for (const asset of next.assets) {
        const filename = assetFilename(asset);
        if (!filename || !existsSync(join(this.directory(id), 'assets', filename))) {
          throw new DesignFailure('INVALID_ASSET', '设计素材尚未导入或文件已丢失');
        }
      }
      const currentReceipts = new Set([...videoReceipts(current)].map((receipt) => JSON.stringify(receipt)));
      const assets = new Map(next.assets.map((asset) => [asset.id, asset]));
      for (const receipt of videoReceipts(next)) {
        const key = JSON.stringify(receipt);
        if (!issued.has(key)) throw new DesignFailure('INVALID_PATCH', '视频渲染产物只能由后端写入');
        if (currentReceipts.has(key)) continue;
        const asset = assets.get(receipt[3]);
        const filename = asset && assetFilename(asset);
        if (!filename || !lstatSync(join(this.directory(id), 'assets', filename), { throwIfNoEntry: false })?.isFile()) {
          throw new DesignFailure('INVALID_ASSET', '待恢复的视频产物文件已丢失');
        }
      }
      return next;
    });
  }

  async remove(id: string): Promise<true> {
    const dir = this.directory(id);
    return this.serial(id, async () => {
      await this.open(id);
      await rm(dir, { recursive: true });
      return true as const;
    });
  }

  async importAsset(id: string, source: string): Promise<AssetRef> {
    const dir = this.directory(id);
    if (typeof source !== 'string' || !isAbsolute(source)) throw new DesignFailure('INVALID_ASSET', '请选择本地图片文件');
    const ext = extname(source).toLowerCase();
    const mime = IMAGE_TYPES[ext];
    if (!mime) throw new DesignFailure('INVALID_ASSET', '暂不支持这种图片格式');
    const info = await stat(source).catch(() => { throw new DesignFailure('INVALID_ASSET', '无法读取这张图片'); });
    if (!info.isFile() || info.size > MAX_ASSET_BYTES) throw new DesignFailure('INVALID_ASSET', '请选择不超过 20 MB 的图片');
    const assetId = randomUUID();
    const file = `${assetId}${ext}`;
    // AssetRef 使用便于持久化的相对路径，实际文件访问由项目目录和文件名组成。
    const asset = { id: assetId, file: join('assets', file), mime };
    return this.serial(id, async () => {
      await this.open(id);
      const temp = join(dir, 'assets', `${file}.tmp`);
      const dest = join(dir, 'assets', file);
      try {
        await mkdir(join(dir, 'assets'), { recursive: true });
        await copyFile(source, temp, constants.COPYFILE_EXCL);
        if ((await stat(temp)).size > MAX_ASSET_BYTES) throw new DesignFailure('INVALID_ASSET', '请选择不超过 20 MB 的图片');
        const bytes = await readFile(temp);
        if (mime === 'image/svg+xml') assertEmbeddedBitmapSizes(bytes.toString('utf8'));
        else assertBitmap(bytes, mime);
        await rename(temp, dest);
        return asset;
      } catch (error) {
        await Promise.allSettled([rm(temp, { force: true }), rm(dest, { force: true })]);
        throw error;
      }
    });
  }

  async assetUrl(id: string, assetId: string): Promise<string> {
    const project = await this.open(id);
    const asset = project.assets.find((item) => item.id === assetId);
    const filename = asset && assetFilename(asset);
    if (!asset || !filename) {
      throw new DesignFailure('NOT_FOUND', '找不到该设计素材');
    }
    if (asset.mime.startsWith('video/')) {
      await this.videoFile(id, assetId);
      return `design-video://asset/${id}/${assetId}`;
    }
    const path = join(this.directory(id), 'assets', filename);
    if ((await stat(path)).size > MAX_ASSET_BYTES) throw new DesignFailure('INVALID_ASSET', '请选择不超过 20 MB 的图片');
    const contents = await readFile(path);
    const mime = IMAGE_TYPES[extname(filename)];
    if (mime === 'image/svg+xml') assertEmbeddedBitmapSizes(contents.toString('utf8'));
    else assertBitmap(contents, mime);
    // Renderer 只把素材 URL 用作 <img> 的 src（SVG 的图像模式禁用脚本）。
    return `data:${mime};base64,${contents.toString('base64')}`;
  }

  async videoFile(id: string, assetId: string): Promise<{ path: string; mime: string; size: number }> {
    const project = await this.open(id);
    const asset = project.assets.find((item) => item.id === assetId);
    const filename = asset && assetFilename(asset);
    if (!filename || !asset?.mime.startsWith('video/')) throw new DesignFailure('NOT_FOUND', '找不到该视频素材');
    const path = join(this.directory(id), 'assets', filename);
    const info = await lstat(path).catch(() => null);
    if (!info?.isFile() || info.size < 16 || info.size > MAX_VIDEO_BYTES) {
      throw new DesignFailure('INVALID_ASSET', '视频素材无法读取，或文件已损坏/超过 128 MB 上限');
    }
    return { path, mime: asset.mime, size: info.size };
  }

  private nextRevision(current: DesignProject, next: DesignProject): DesignProject {
    const validated = parseProject({ ...next, id: current.id, schemaVersion: current.schemaVersion,
      createdAt: current.createdAt, updatedAt: Date.now(), rev: current.rev + 1 }, 'INVALID_PROJECT');
    // 已落盘的早期 P2 图层可继续读取和保存；限制新增内容和实际修改。
    const previousCards = new Map(current.cards.map((card) => [card.id, card]));
    const sourceIds = new Map(validated.edges.map(({ to, from }) => [to, from]));
    for (const card of validated.cards) {
      if (card.kind !== 'image') continue;
      const sourceId = sourceIds.get(card.id);
      const previous = previousCards.get(card.id) ?? (sourceId ? previousCards.get(sourceId) : undefined);
      for (const layer of card.composition.layers) {
        const old = previous?.kind === 'image' && previous.composition.layers.find((item) => item.id === layer.id);
        if (layer.kind === 'ai' && layer.prompt.length > MAX_LAYER_PROMPT && !(old && old.kind === 'ai' && old.prompt === layer.prompt)) {
          throw new DesignFailure('INVALID_PROJECT', `AI 图层意图不能超过 ${MAX_LAYER_PROMPT} 个字符`);
        }
        if (layer.kind === 'svg' && layer.svg.length > MAX_LAYER_SVG && !(old && old.kind === 'svg' && old.svg === layer.svg)) {
          throw new DesignFailure('INVALID_PROJECT', `SVG 图层源码不能超过 ${MAX_LAYER_SVG} 个字符`);
        }
      }
    }
    return validated;
  }
}

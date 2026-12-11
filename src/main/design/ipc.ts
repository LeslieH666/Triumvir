import { BrowserWindow, dialog, ipcMain, protocol, safeStorage, type IpcMainInvokeEvent } from 'electron';
import { readFile } from 'node:fs/promises';
import type { DesignApi, DesignProgress, DesignResult } from '@shared/design/types';
import type { AvailabilityMap } from '@shared/types';
import { adapters } from '../agents/registry';
import { DesignFailure, designResult } from './errors';
import { exportDesign, writeDesignExport } from './export';
import { availableBriefRoute, DesignGenerator } from './generate';
import { ImageApiSettings } from './image-api';
import { ImageGenerator } from './image-generate';
import { ChromiumImageRenderer, exportImage } from './image-render';
import { DesignStore } from './store';
import { VideoGenerator } from './video-generate';
import { ChromiumVideoRenderer } from './video-render';
import { registerVideoProtocol } from './video-protocol';

import { exportBrand, exportSlides } from './p4-export';
import { WorkflowPresets } from './workflow-presets';
import { WorkflowRunner } from './workflow-runner';

function sendProgress(event: IpcMainInvokeEvent) {
  return (progress: DesignProgress) => {
    if (!event.sender.isDestroyed()) event.sender.send('design:progress', progress);
  };
}

export function registerDesignIpc(userData: string, runtimeDir: string, availability: () => Promise<AvailabilityMap>): () => void {
  const store = new DesignStore(userData);
  const renderer = new ChromiumImageRenderer(runtimeDir);
  const imageSettings = new ImageApiSettings(userData, safeStorage);
  const images = new ImageGenerator(store, userData, adapters, renderer, imageSettings);
  registerVideoProtocol(protocol, store);
  const videos = new VideoGenerator(store, new ChromiumVideoRenderer(runtimeDir, store), imageSettings, undefined, async (source) => {
    const png = await renderer.raster(source, { width: 768, height: 768 }, undefined, true);
    return { type: 'image', data: png.bytes.toString('base64'), mime_type: 'image/png' };
  });
  const generator = new DesignGenerator(store, userData, adapters, async () => availableBriefRoute(await availability()), true, images, videos);
  const presets = new WorkflowPresets(userData);
  const workflows = new WorkflowRunner(store, presets, generator);
  const exportLifetime = new AbortController();
  type Method = Exclude<keyof DesignApi, 'onProgress'>;
  type Value<K extends Method> = Awaited<ReturnType<DesignApi[K]>> extends DesignResult<infer T> ? T : never;
  function handle<K extends Method>(name: K, run: (
    event: IpcMainInvokeEvent, ...args: Parameters<DesignApi[K]>
  ) => Value<K> | Promise<Value<K>>): void {
    ipcMain.handle(`design:${name}`, (event, ...args: Parameters<DesignApi[K]>) =>
      designResult(() => run(event, ...args)));
  }

  handle('list', () => store.list());
  handle('create', (_event, name) => store.create(name));
  handle('open', (_event, id) => store.open(id));
  handle('save', async (_event, id, baseRev, patch) => ({ rev: (await store.save(id, baseRev, patch)).rev }));
  handle('remove', (_event, id) => store.remove(id));
  handle('estimate', (_event, id, op) => generator.estimate(id, op));
  handle('generate', (event, id, op, baseRev, token) => generator.generate(id, op, baseRev, sendProgress(event), token));
  handle('cancel', (_event, taskId) => generator.cancel(taskId));
  handle('importAsset', (_event, id, path) => store.importAsset(id, path));
  handle('listAssets', async (_event, id) => (await store.open(id)).assets);
  handle('assetUrl', (_event, id, assetId) => store.assetUrl(id, assetId));
  handle('listImageApiConfigs', () => imageSettings.list());
  handle('setImageApiConfig', (_event, input) => imageSettings.set(input));
  handle('listWorkflowPresets', () => presets.list());
  handle('saveWorkflowPreset', (_event, input) => presets.save(input));
  handle('removeWorkflowPreset', (_event, id, baseRev) => presets.remove(id, baseRev));
  handle('estimateWorkflow', (_event, request) => workflows.estimate(request));
  handle('startWorkflow', (event, request, baseRev) => workflows.start(request, baseRev, sendProgress(event)));
  handle('getWorkflowRun', (_event, projectId) => workflows.get(projectId));
  handle('controlWorkflow', (_event, runId, command) => workflows.control(runId, command));
  handle('exportCard', async (event, id, cardId, format) => {
    const video = format === 'mp4' || format === 'webm';
    const image = format === 'png' || format === 'svg';
    if (!video && !image && format !== 'html' && format !== 'react' && format !== 'pdf' && format !== 'tokens-json') {
      throw new DesignFailure('INVALID_INPUT', '请选择支持的导出格式');
    }
    const project = await store.open(id);
    const card = project.cards.find((item) => item.id === cardId);
    if (!card) throw new DesignFailure('NOT_FOUND', '找不到要导出的卡片');
    const supported = card.kind === 'slides' ? format === 'html' || format === 'pdf'
      : card.kind === 'brand' ? image || format === 'tokens-json'
      : card.kind === 'candidate' ? format === 'html' || format === 'react'
      : card.kind === 'video' ? video : card.kind === 'image' && image;
    if (!supported) {
      throw new DesignFailure('INVALID_INPUT', '该卡片不支持所选导出格式');
    }
    let videoFile: Awaited<ReturnType<DesignStore['videoFile']>> | undefined;
    if (video && card.kind === 'video') {
      if (!card.composition) throw new DesignFailure('VIDEO_NOT_READY', '请先合成整片视频后再导出');
      videoFile = await store.videoFile(id, card.composition.assetId);
      if (videoFile.mime !== `video/${format}`) {
        throw new DesignFailure('VIDEO_FORMAT_UNAVAILABLE', `当前成片为 ${videoFile.mime === 'video/webm' ? 'WebM' : 'MP4'}，请选择对应的导出格式`);
      }
    }
    const options: Electron.OpenDialogOptions = { title: '选择导出目录', properties: ['openDirectory', 'createDirectory'] };
    const window = BrowserWindow.fromWebContents(event.sender);
    const selection = window ? await dialog.showOpenDialog(window, options) : await dialog.showOpenDialog(options);
    if (selection.canceled || !selection.filePaths[0]) return null;
    if (videoFile) {
      const current = (await store.open(id)).cards.find((item) => item.id === cardId);
      if (card.kind !== 'video' || current?.kind !== 'video' || current.composition?.assetId !== card.composition?.assetId) {
        throw new DesignFailure('VIDEO_NOT_READY', '导出期间整片已发生变化，请重新导出最新成片');
      }
      return writeDesignExport(selection.filePaths[0], format, new Map([[`video.${format}`, await readFile(videoFile.path)]]));
    }
    if (card.kind === 'slides' && (format === 'html' || format === 'pdf')) {
      return exportSlides(store, id, card, format, selection.filePaths[0], runtimeDir, exportLifetime.signal);
    }
    if (card.kind === 'brand' && (image || format === 'tokens-json')) {
      return exportBrand(store, id, card, format, renderer, selection.filePaths[0]);
    }
    if (image && card.kind === 'image') return exportImage(store, id, card, renderer, format, selection.filePaths[0]);
    if ((format === 'html' || format === 'react') && card.kind === 'candidate') return exportDesign(card, project.mockData ?? {}, format, selection.filePaths[0], runtimeDir);
    return null;
  });

  return () => {
    exportLifetime.abort();
    workflows.dispose();
    generator.dispose();
  };
}

import { BrowserWindow, dialog, ipcMain, type IpcMainInvokeEvent } from 'electron';
import type { DesignApi, DesignResult } from '@shared/design/types';
import type { AvailabilityMap } from '@shared/types';
import { adapters } from '../agents/registry';
import { DesignFailure, designResult } from './errors';
import { exportDesign } from './export';
import { availableBriefRoute, DesignGenerator } from './generate';
import { DesignStore } from './store';

export function registerDesignIpc(userData: string, runtimeDir: string, availability: () => Promise<AvailabilityMap>): () => void {
  const store = new DesignStore(userData);
  const generator = new DesignGenerator(store, userData, adapters, async () => availableBriefRoute(await availability()));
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
  handle('generate', (event, id, op, baseRev) => generator.generate(id, op, baseRev, (progress) => {
    if (!event.sender.isDestroyed()) event.sender.send('design:progress', progress);
  }));
  handle('cancel', (_event, taskId) => generator.cancel(taskId));
  handle('importAsset', (_event, id, path) => store.importAsset(id, path));
  handle('assetUrl', (_event, id, assetId) => store.assetUrl(id, assetId));
  handle('exportCard', async (event, id, cardId, format) => {
    if (format !== 'html' && format !== 'react') throw new DesignFailure('INVALID_INPUT', '请选择 HTML 或 React 导出格式');
    const project = await store.open(id);
    const card = project.cards.find((item) => item.id === cardId);
    if (!card || card.kind !== 'candidate') throw new DesignFailure('NOT_FOUND', '找不到要导出的方案卡片');
    const options: Electron.OpenDialogOptions = { title: '选择导出目录', properties: ['openDirectory', 'createDirectory'] };
    const window = BrowserWindow.fromWebContents(event.sender);
    const selection = window ? await dialog.showOpenDialog(window, options) : await dialog.showOpenDialog(options);
    if (selection.canceled || !selection.filePaths[0]) return null;
    return exportDesign(card, project.mockData ?? {}, format, selection.filePaths[0], runtimeDir);
  });

  return () => generator.dispose();
}

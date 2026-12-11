import { EventEmitter } from 'node:events';
import { afterEach, expect, it, vi } from 'vitest';
import { printSlides } from './p4-export';

const electron = vi.hoisted(() => ({ opened: vi.fn() }));
vi.mock('electron', () => ({
  BrowserWindow: class extends EventEmitter {
    private destroyed = false;
    readonly webContents = Object.assign(new EventEmitter(), {
      isDestroyed: () => this.destroyed,
      setWindowOpenHandler: vi.fn(),
      executeJavaScript: vi.fn(() => new Promise(() => {})),
    });
    constructor() {
      super();
      electron.opened(this);
    }
    async loadFile() {}
    isDestroyed() { return this.destroyed; }
    destroy() {
      this.destroyed = true;
      this.emit('closed');
    }
  },
}));

afterEach(() => electron.opened.mockClear());

it.each([
  ['崩溃', 'SLIDES_EXPORT_FAILED'],
  ['退出', 'CANCELLED'],
])('PDF 预览挂起时，隐藏窗口在%s时快速释放', async (mode, code) => {
  const controller = new AbortController();
  const exported = printSlides('<!doctype html>', '16:9', controller.signal);
  const result = expect(exported).rejects.toMatchObject({ code });
  await vi.waitFor(() => expect(electron.opened).toHaveBeenCalledTimes(1));
  const [[window]] = electron.opened.mock.calls;
  if (mode === '崩溃') window.webContents.emit('render-process-gone');
  else controller.abort();
  await result;
  expect(window.isDestroyed()).toBe(true);
  expect(window.listenerCount('closed')).toBe(0);
});

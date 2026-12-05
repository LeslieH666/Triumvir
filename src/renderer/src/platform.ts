/** 平台相关的小工具（renderer 侧）。平台标识由 preload 同步注入：window.hub.platform */
export const platform: string =
  (typeof window !== 'undefined' && window.hub?.platform) || 'darwin';
export const isMac = platform === 'darwin';
export const isWindows = platform === 'win32';

/** 主修饰键文案：macOS 为 ⌘，其余为 Ctrl */
export const modKeyLabel = isMac ? '⌘' : 'Ctrl+';
/** 键盘事件是否按下了主修饰键（macOS 看 metaKey，其余看 ctrlKey） */
export const hasModKey = (e: { metaKey: boolean; ctrlKey: boolean }): boolean => (isMac ? e.metaKey : e.ctrlKey);

/** 取路径最后一段，同时支持 POSIX（/）与 Windows（\）分隔符 */
export const baseName = (p: string): string => p.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || p;

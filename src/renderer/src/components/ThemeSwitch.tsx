import { useEffect, useState, useSyncExternalStore } from 'react';
import type { ThemeMode } from '@shared/types';
import { IconButton, Section, Segmented, type IconName } from '../ui';

/**
 * 外观设置。主进程把选择写入 nativeTheme.themeSource，
 * 样式表只跟随 prefers-color-scheme，因此首帧即为正确配色，原生控件也一致。
 */
let mode: ThemeMode = 'system';
const listeners = new Set<() => void>();
const emit = (): void => listeners.forEach((l) => l());
void window.hub.themeMode().then((m) => ((mode = m), emit()));

function useThemeMode(): [ThemeMode, (m: ThemeMode) => void] {
  const current = useSyncExternalStore(
    (l) => (listeners.add(l), () => listeners.delete(l)),
    () => mode,
  );
  const set = (m: ThemeMode): void => {
    mode = m;
    emit();
    void window.hub.setThemeMode(m);
  };
  return [current, set];
}

/** 当前实际生效的是否为深色（跟随系统时随系统变化） */
function useIsDark(): boolean {
  const mq = window.matchMedia('(prefers-color-scheme: dark)');
  const [dark, setDark] = useState(mq.matches);
  useEffect(() => {
    const on = (): void => setDark(mq.matches);
    mq.addEventListener('change', on);
    return () => mq.removeEventListener('change', on);
  }, [mq]);
  return dark;
}

const OPTIONS: { value: ThemeMode; label: string; icon: IconName }[] = [
  { value: 'system', label: '跟随系统', icon: 'auto' },
  { value: 'light', label: '浅色', icon: 'sun' },
  { value: 'dark', label: '深色', icon: 'moon' },
];

/** 配置页中的外观选择 */
export function ThemePanel(): React.JSX.Element {
  const [current, set] = useThemeMode();
  return (
    <Section title="外观">
      <Segmented stretch value={current} onChange={set} options={OPTIONS} />
    </Section>
  );
}

/** 顶栏快捷切换：跟随系统 → 浅色 → 深色 */
export function ThemeToggle(): React.JSX.Element {
  const [current, set] = useThemeMode();
  const dark = useIsDark();
  const i = OPTIONS.findIndex((o) => o.value === current);
  const next = OPTIONS[(i + 1) % OPTIONS.length];
  const icon: IconName = current === 'system' ? 'auto' : dark ? 'moon' : 'sun';
  return <IconButton icon={icon} label={`外观：${OPTIONS[i]?.label ?? ''}（点击切换为${next.label}）`} onClick={() => set(next.value)} />;
}

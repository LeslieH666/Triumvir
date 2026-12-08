import { useEffect, useState } from 'react';
import { Button, Icon, IconButton, Section, focusInLayer, hasOpenLayer, isComposing, type IconName } from '../ui';
import { useUpdate } from '../updateStore';
import { AgentPanel } from './AgentPanel';
import { DevicePanel } from './Devices';
import { LifecyclePanel } from './LifecyclePanel';
import { ThemePanel } from './ThemeSwitch';
import { TrashDialog } from './Trash';
import { UpdatePanel } from './Update';
import { ImageApiPanel } from '../design/ImageApiPanel';

export type SettingsCategory = 'general' | 'agents' | 'imageApi' | 'devices' | 'storage' | 'update' | 'about';

export const SETTINGS_CATEGORIES: { id: SettingsCategory; label: string; icon: IconName }[] = [
  { id: 'general', label: '通用', icon: 'sun' },
  { id: 'agents', label: '成员', icon: 'users' },
  { id: 'imageApi', label: '图片 API', icon: 'key' },
  { id: 'devices', label: '远程设备', icon: 'server' },
  { id: 'storage', label: '对话与存储', icon: 'archive' },
  { id: 'update', label: '更新', icon: 'rotate' },
  { id: 'about', label: '关于', icon: 'info' },
];

export const REPO_URL = 'https://github.com/LeslieH666/Triumvir';
export const isSettingsCategory = (v: string): v is SettingsCategory => SETTINGS_CATEGORIES.some((c) => c.id === v);

/** 设置页：左侧分类导航 + 右侧内容；记住上次所在分类 */
export function SettingsView({
  category: raw,
  onCategory,
  onClose,
  onAddDevice,
  onConnectDevice,
  onManageDevices,
  onOpenLibrary,
}: {
  /** 当前分类（由 App 用 usePersisted 记住；无效值回退到「通用」） */
  category: string;
  onCategory(c: SettingsCategory): void;
  onClose(): void;
  onAddDevice(): void;
  onConnectDevice(hostId: string): void;
  onManageDevices(hostId?: string): void;
  onOpenLibrary(): void;
}): React.JSX.Element {
  const category: SettingsCategory = isSettingsCategory(raw) ? raw : 'general';
  const current = SETTINGS_CATEGORIES.find((c) => c.id === category)!;

  // Esc 返回工作视图。弹层 / 对话框优先：事件已被处理、页面上有打开的弹层或焦点在弹层里时都不离开；
  // 输入法组字中、输入框里按 Esc 也不离开
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape' || e.defaultPrevented || isComposing(e)) return;
      if (hasOpenLayer() || focusInLayer()) return;
      const t = e.target as HTMLElement | null;
      if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
      onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  return (
    <div className="settings">
      <nav className="settings-nav" aria-label="设置分类">
        <div className="settings-nav-head">
          <span className="settings-nav-title">设置</span>
        </div>
        {SETTINGS_CATEGORIES.map((c) => (
          <button
            key={c.id}
            type="button"
            className={`settings-nav-item ${c.id === category ? 'is-active' : ''}`}
            aria-label={c.label}
            aria-current={c.id === category ? 'page' : undefined}
            title={c.label}
            onClick={() => onCategory(c.id)}
          >
            <Icon name={c.icon} size={15} />
            <span>{c.label}</span>
          </button>
        ))}
      </nav>
      <div className="settings-content">
        <header className="settings-head">
          <h2>{current.label}</h2>
          <IconButton icon="x" label="关闭设置（Esc）" onClick={onClose} />
        </header>
        <div className="settings-body" key={category}>
          {category === 'general' && <ThemePanel />}
          {category === 'agents' && <AgentPanel />}
          {category === 'imageApi' && <ImageApiPanel />}
          {category === 'devices' && <DevicePanel onAdd={onAddDevice} onConnect={onConnectDevice} onManage={onManageDevices} />}
          {category === 'storage' && <StorageSettings />}
          {category === 'update' && <UpdatePanel />}
          {category === 'about' && <AboutSettings onOpenLibrary={onOpenLibrary} />}
        </div>
      </div>
    </div>
  );
}

function StorageSettings(): React.JSX.Element {
  const [trash, setTrash] = useState(false);
  return (
    <>
      <LifecyclePanel />
      <Section title="回收站">
        <div className="muted small">删除后 7 天内可恢复对话及其上下文。</div>
        <div>
          <Button variant="soft" icon="trash" onClick={() => setTrash(true)}>
            打开回收站
          </Button>
        </div>
      </Section>
      {trash && <TrashDialog onClose={() => setTrash(false)} />}
    </>
  );
}

function AboutSettings({ onOpenLibrary }: { onOpenLibrary(): void }): React.JSX.Element {
  const { status } = useUpdate();
  return (
    <>
      <Section title="Triumvir">
        <div className="settings-about-row">
          <span className="muted">当前版本</span>
          <span className="settings-about-value">{status?.currentVersion ?? '—'}</span>
        </div>
        <div className="settings-about-row">
          <span className="muted">项目仓库</span>
          <Button variant="link" onClick={() => void window.hub.openUrl(REPO_URL).catch(() => undefined)} title={REPO_URL}>
            在 GitHub 查看 <Icon name="external" size={12} />
          </Button>
        </div>
      </Section>
      <Section title="界面组件">
        <div>
          <Button variant="soft" icon="workflow" onClick={onOpenLibrary}>
            查看组件库
          </Button>
        </div>
      </Section>
    </>
  );
}

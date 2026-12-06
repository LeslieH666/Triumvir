import { useState } from 'react';
import { AGENT_LABELS, type AgentHealth, type CliBinSource } from '@shared/types';
import { Button } from '../ui';
import type { CliAgent } from '../cliApi';
import { CopyButton } from './CopyButton';

/** 来源文字；desktop-app 按 agent 区分 */
export function binSourceLabel(agent: CliAgent, source?: CliBinSource): string {
  switch (source) {
    case 'custom':
      return '自定义路径';
    case 'env':
      return '环境变量';
    case 'path':
      return '系统路径';
    case 'desktop-app':
      return agent === 'claude' ? '来自 Claude 桌面版' : '来自桌面版';
    case 'common':
      return '常见安装位置';
    default:
      return '';
  }
}

/** 当前平台的安装命令（第一条为推荐） */
export function installCommands(agent: CliAgent, platform: string): string[] {
  if (agent === 'claude') {
    return [
      platform === 'win32' ? 'irm https://claude.ai/install.ps1 | iex' : 'curl -fsSL https://claude.ai/install.sh | bash',
      'npm install -g @anthropic-ai/claude-code',
    ];
  }
  return platform === 'darwin' ? ['npm install -g @openai/codex', 'brew install codex'] : ['npm install -g @openai/codex'];
}

const fmtVersion = (v: string): string => (/^\d/.test(v) ? `v${v}` : v);

interface Props {
  health: AgentHealth;
  agent: CliAgent;
  /** 已保存的自定义路径（可能已失效，此时自动检测到的是别的来源） */
  customPath?: string;
  /** 路径改动成功后刷新 Agent 状态 */
  onChanged: () => void;
}

/** Agent 卡片里的 CLI 区块：未安装时给出安装方式与选择路径；已安装时显示版本与来源 */
export function CliSetup({ health, agent, customPath, onChanged }: Props): React.JSX.Element {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const label = AGENT_LABELS[agent];
  const platform = window.hub.platform;

  const apply = async (path: string | null): Promise<void> => {
    setError(null);
    setBusy(true);
    try {
      const res = await window.hub.setCliPath(agent, path);
      if (res.ok) onChanged();
      else setError(res.error || '这个路径用不了，请重新选择。');
    } catch {
      setError('没能保存路径，请重试。');
    } finally {
      setBusy(false);
    }
  };
  const pick = async (): Promise<void> => {
    setError(null);
    try {
      const p = await window.hub.pickCliPath(agent);
      if (p) await apply(p);
    } catch {
      setError('没能打开文件选择窗口，请重试。');
    }
  };

  const reset = customPath ? (
    <Button variant="link" disabled={busy} onClick={() => void apply(null)}>
      恢复自动检测
    </Button>
  ) : null;
  const errorLine = error ? (
    <div className="agent-cli-error small" role="alert">
      {error}
    </div>
  ) : null;

  if (!health.installed) {
    const [main, ...alts] = installCommands(agent, platform);
    const program = agent === 'claude' ? 'Claude Code' : label;
    const runIn = agent === 'claude' && platform === 'win32' ? '在 PowerShell 中运行' : '在终端运行';
    const desktop = agent === 'claude' ? 'Claude 桌面版' : 'ChatGPT 或 Codex 桌面版';
    return (
      <div className="agent-cli is-missing">
        <div className="agent-cli-text small">{runIn}下面任一命令安装 {program}，装好后点「刷新」。</div>
        <InstallCommand cmd={main} />
        {alts.map((c) => (
          <InstallCommand key={c} cmd={c} prefix="或" />
        ))}
        <div className="agent-cli-text small muted">{`通常会自动识别 ${desktop}自带的工具。`}</div>
        <div className="agent-cli-actions">
          <Button size="sm" variant="soft" disabled={busy} onClick={() => void pick()}>
            {busy ? '正在检查…' : '选择已有路径…'}
          </Button>
          {reset}
        </div>
        {health.detail && <div className="agent-cli-text small muted">{health.detail}</div>}
        {errorLine}
      </div>
    );
  }

  const meta = [health.version ? fmtVersion(health.version) : '', binSourceLabel(agent, health.binSource)].filter(Boolean).join(' · ');
  return (
    <div className="agent-cli">
      <div className="agent-cli-meta">
        <span className="agent-cli-info" title={health.binPath}>
          {meta || '已安装'}
        </span>
        <Button variant="link" disabled={busy} onClick={() => void pick()}>
          {busy ? '正在检查…' : '更改路径'}
        </Button>
        {reset}
      </div>
      {errorLine}
    </div>
  );
}

function InstallCommand({ cmd, prefix }: { cmd: string; prefix?: string }): React.JSX.Element {
  return (
    <div className="agent-cli-cmd">
      {prefix && <span className="agent-cli-or small muted">{prefix}</span>}
      <code title={cmd}>{cmd}</code>
      <CopyButton text={cmd} className="agent-cli-copy" />
    </div>
  );
}

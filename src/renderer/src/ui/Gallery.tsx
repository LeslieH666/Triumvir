/**
 * 组件库总览：同一套组件在浅色 / 深色下并排展示。
 * 每一侧用 .theme-light / .theme-dark 固定 color-scheme，令牌随之取值，
 * 因此这里看到的就是界面里真实的样子。
 */
import { useState, type ReactNode } from 'react';
import { AGENT_LABELS, type AgentId } from '@shared/types';
import { AgentAvatar } from '../components/AgentAvatar';
import { ArtifactCard } from '../components/ArtifactCard';
import { PermissionPicker } from '../components/PermissionPicker';
import {
  ActionCard,
  Banner,
  Button,
  Card,
  Chip,
  Field,
  IconButton,
  Menu,
  MenuItem,
  MenuLabel,
  MenuSeparator,
  Pill,
  RoundButton,
  Section,
  Segmented,
  StatusDot,
  type Tone,
} from './components';
import { Icon, type IconName } from './Icon';

const SURFACES = ['--bg-app', '--bg-side', '--bg-sunken', '--bg-card', '--bg-elev'];
const TEXT = ['--text', '--text-2', '--text-3'];
const SIGNALS = ['--accent', '--ok', '--warn', '--danger'];
const AGENTS: AgentId[] = ['claude', 'codex', 'antigravity'];
const TONES: Tone[] = ['neutral', 'accent', 'ok', 'warn', 'danger'];
const TONE_LABEL: Record<Tone, string> = { neutral: '等待', accent: '运行中', ok: '完成', warn: '待确认', danger: '失败' };
const ICONS: IconName[] = [
  'chat', 'workflow', 'sidebar', 'folder', 'monitor', 'plus', 'play', 'stop', 'save', 'check', 'x', 'chevron',
  'pencil', 'trash', 'search', 'shield', 'user', 'wrench', 'alert', 'compose', 'arrowUp', 'hand', 'sun', 'moon', 'auto',
];

export function Gallery({ onClose }: { onClose(): void }): React.JSX.Element {
  return (
    <div className="gallery">
      <header className="gallery-head">
        <div>
          <h1>墨与纸 · 鸢尾紫</h1>
          <p>
            Agent Hub 的设计系统。暖调中性色是纸面，<span className="gallery-iris">鸢尾紫</span>只代表“你”：
            你的消息、你的决定、运行与焦点。三家 Agent 的品牌色只用在头像与节点标记上。
          </p>
        </div>
        <Button icon="x" variant="secondary" onClick={onClose}>
          返回
        </Button>
      </header>
      <div className="gallery-cols">
        <Board theme="light" />
        <Board theme="dark" />
      </div>
    </div>
  );
}

function Board({ theme }: { theme: 'light' | 'dark' }): React.JSX.Element {
  const [seg, setSeg] = useState<'chat' | 'canvas'>('chat');
  const [small, setSmall] = useState<'a' | 'b' | 'c'>('a');
  return (
    <div className={`gallery-board theme-${theme}`}>
      <div className="gallery-board-title">
        <Icon name={theme === 'light' ? 'sun' : 'moon'} />
        {theme === 'light' ? '浅色' : '深色'}
      </div>

      <Group title="色彩">
        <Swatches names={SURFACES} label="表面" />
        <Swatches names={TEXT} label="文字" text />
        <Swatches names={SIGNALS} label="信号" />
        <div className="gallery-row">
          {AGENTS.map((a) => (
            <span key={a} className="gallery-agent">
              <span className="gallery-agent-dot" style={{ background: `var(--${a})` }} />
              {AGENT_LABELS[a]}
            </span>
          ))}
        </div>
      </Group>

      <Group title="按钮">
        <div className="gallery-row">
          <Button variant="primary" icon="play">运行</Button>
          <Button>次要</Button>
          <Button variant="soft">柔和</Button>
          <Button variant="ghost">幽灵</Button>
          <Button variant="danger">删除</Button>
          <Button variant="link">链接</Button>
        </div>
        <div className="gallery-row">
          <Button size="sm" variant="primary">批准</Button>
          <Button size="sm">取消</Button>
          <Button size="sm" variant="soft" pill>
            <AgentAvatar agent="claude" size="sm" /> Claude
          </Button>
          <Button size="sm" disabled>禁用</Button>
        </div>
        <div className="gallery-row">
          <IconButton icon="sidebar" label="侧边栏" />
          <IconButton icon="search" label="搜索" active />
          <IconButton icon="x" label="关闭" size="sm" />
          <RoundButton icon="arrowUp" label="发送" />
          <RoundButton icon="play" label="运行" />
          <RoundButton icon="stop" tone="stop" label="停止" />
          <RoundButton icon="arrowUp" label="不可用" disabled />
        </div>
      </Group>

      <Group title="选择与输入">
        <div className="gallery-row">
          <Segmented<"chat" | "canvas">
            value={seg}
            onChange={setSeg}
            options={[
              { value: 'chat', label: '对话', icon: 'chat' },
              { value: 'canvas', label: '画布', icon: 'workflow' },
            ]}
          />
          <Segmented<"a" | "b" | "c">
            size="sm"
            value={small}
            onChange={setSmall}
            options={[
              { value: 'a', label: '全部' },
              { value: 'b', label: '运行中' },
              { value: 'c', label: '失败' },
            ]}
          />
        </div>
        <div className="gallery-row">
          <Chip icon="monitor" readOnly>此计算机</Chip>
          <Chip icon="folder" caret>agent-hub</Chip>
        </div>
        <Field label="节点标题" hint="显示在画布节点与对话中">
          <input defaultValue="实现登录接口" />
        </Field>
        <Field label="执行 Agent">
          <select defaultValue="codex">
            {AGENTS.map((a) => (
              <option key={a} value={a}>{AGENT_LABELS[a]}</option>
            ))}
          </select>
        </Field>
      </Group>

      <Group title="状态">
        <div className="gallery-row">
          {TONES.map((t) => (
            <Pill key={t} tone={t}>{TONE_LABEL[t]}</Pill>
          ))}
        </div>
        <div className="gallery-row">
          {TONES.map((t) => (
            <span key={t} className="gallery-dot">
              <StatusDot tone={t} pulse={t === 'accent'} /> {TONE_LABEL[t]}
            </span>
          ))}
        </div>
        <Banner onClose={() => undefined}>Codex 未登录：请先在终端运行 codex login</Banner>
        <Banner tone="ok" icon="check">工作流已保存</Banner>
      </Group>

      <Group title="卡片">
        <ActionCard icon="hand" title="等待你确认：审查后端改动">
          <Button size="sm" variant="primary">批准</Button>
          <Button size="sm" variant="danger">驳回</Button>
        </ActionCard>
        <ActionCard tone="warn" icon="shield" title={<>Gemini 请求执行 <code>write_file</code></>} detail="src/pages/Login.tsx">
          <Button size="sm" variant="primary">允许</Button>
          <Button size="sm" variant="danger">拒绝</Button>
        </ActionCard>
        <Card padding="sm" interactive>
          <div className="gallery-row">
            <AgentAvatar agent="codex" />
            <span style={{ flex: 1 }}>Codex · 后端</span>
            <StatusDot tone="ok" />
          </div>
        </Card>
      </Group>

      <Group title="产物汇报">
        <div className="gallery-artifact">
          <ArtifactCard
            workspace="/tmp/agent-hub-demo"
            report={{
              summary: '番茄钟小应用：计时、记录与今日统计',
              run: [{ label: '启动服务', command: 'node server.js', url: 'http://localhost:3000' }],
              packages: [{ path: 'dist/pomodoro-1.0.0.zip', label: 'pomodoro-1.0.0.zip' }],
              files: [
                { path: 'server.js', description: '后端：记录与查询接口' },
                { path: 'public/index.html', description: '前端单页' },
              ],
            }}
            changes={[
              { path: 'public/index.html', status: 'added', lines: 214 },
              { path: 'server.js', status: 'added', lines: 132 },
              { path: 'package.json', status: 'modified', lines: 18 },
            ]}
          />
        </div>
        <div className="gallery-row">
          <PermissionPicker />
        </div>
      </Group>

      <Group title="菜单">
        <div className="gallery-menu">
          <Menu placement="bottom" width={260} className="gallery-menu-static">
            <MenuLabel action={<Button variant="link">管理</Button>}>最近项目</MenuLabel>
            <MenuItem icon="folder" hint="~/code/agent-hub" checked>agent-hub</MenuItem>
            <MenuItem icon="folder" hint="~/code/website">website</MenuItem>
            <MenuSeparator />
            <MenuItem icon="plus">打开文件夹…</MenuItem>
          </Menu>
        </div>
      </Group>

      <Group title="小节与图标">
        <Section title="工作流进度" action={<span className="context-scope">3 / 5</span>}>
          <div className="progress-row">
            <AgentAvatar agent="antigravity" size="sm" />
            <span className="progress-title">登录页文案与界面</span>
            <Pill tone="accent">运行中</Pill>
          </div>
        </Section>
        <div className="gallery-icons">
          {ICONS.map((n) => (
            <span key={n} title={n}>
              <Icon name={n} />
            </span>
          ))}
        </div>
      </Group>
    </div>
  );
}

function Group({ title, children }: { title: string; children: ReactNode }): React.JSX.Element {
  return (
    <section className="gallery-group">
      <h2>{title}</h2>
      <div className="gallery-group-body">{children}</div>
    </section>
  );
}

function Swatches({ names, label, text }: { names: string[]; label: string; text?: boolean }): React.JSX.Element {
  return (
    <div className="gallery-swatches">
      <span className="gallery-swatch-label">{label}</span>
      {names.map((n) => (
        <span key={n} className="gallery-swatch" title={n}>
          <span className="gallery-chip" style={text ? { background: 'var(--bg-card)', color: `var(${n})` } : { background: `var(${n})` }}>
            {text ? 'Aa' : ''}
          </span>
          <code>{n.replace('--', '')}</code>
        </span>
      ))}
    </div>
  );
}

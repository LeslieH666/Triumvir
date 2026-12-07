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
import { QueuedBubble } from '../components/QueuedBubble';
import { AttachmentBar, AttachmentList } from '../components/Attachments';
import { AvailabilityNotice } from '../components/AvailabilityNotice';
import { TaskEnd, UserMessage } from '../components/ChatView';
import { RewindDialogView } from '../components/RewindDialog';
import { BranchSwitcher, CheckoutDialogView, WorkspaceHeadBanner } from '../components/Branches';
import { DeleteRunDialog, TrashDialogView } from '../components/Trash';
import type { RewindPreview, RunSummary } from '@shared/types';
import { ContextConflict } from '../components/ContextPanel';
import { DevicePicker } from '../components/DevicePicker';
import { ConnectWizardView } from '../components/ConnectWizard';
import { AddDeviceDialog, DevicePanel } from '../components/Devices';
import { DeviceManager } from '../components/DeviceManager';
import { RemoteBrowserView } from '../components/RemoteBrowser';
import { RemoteConnBanner } from '../components/RemoteConnBanner';
import type { RemoteHost, RemoteHostUsage, RemoteStatus, UpdatePhase, UpdateStatus } from '@shared/types';
import { UpdateButtonView, UpdateCardView, UpdatePanelView } from '../components/Update';
import { McpAddress } from '../components/AgentPanel';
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
import { Capped } from './Capped';

const SURFACES = ['--bg-app', '--bg-side', '--bg-sunken', '--bg-card', '--bg-elev'];
const TEXT = ['--text', '--text-2', '--text-3'];
const SIGNALS = ['--accent', '--ok', '--warn', '--danger'];
const AGENTS: AgentId[] = ['claude', 'codex', 'antigravity'];
const TONES: Tone[] = ['neutral', 'accent', 'ok', 'warn', 'danger'];
const TONE_LABEL: Record<Tone, string> = { neutral: '等待', accent: '运行中', ok: '完成', warn: '待确认', danger: '失败' };
const DEMO_TS = 1_765_000_000_000;
const demoRun = (id: string, title: string, p: Partial<RunSummary> = {}): RunSummary => ({
  id,
  kind: 'chat',
  title,
  workflowName: '对话',
  status: 'done',
  startedAt: DEMO_TS,
  updatedAt: DEMO_TS,
  agents: ['claude', 'codex'],
  ...p,
});
const DEMO_HOSTS: RemoteHost[] = [
  { id: 'devbox', label: '开发机', target: 'me@devbox', source: 'ssh-config', platform: 'linux' },
  { id: 'win', label: 'Windows 测试机', target: 'win', source: 'manual', platform: 'win32' },
  { id: 'nas', label: 'NAS', target: 'admin@192.168.1.8', port: 2222, source: 'manual' },
  { id: 'mini', label: 'Mac mini', target: 'mini.local', source: 'manual' },
];
/** 设备管理：带已隐藏设备、最近连接时间与指纹 */
const DEMO_MANAGED_HOSTS: RemoteHost[] = [
  { ...DEMO_HOSTS[0], fingerprint: 'SHA256:q3Vh1n8Jm2kYQx7c0Rz5pD9fLw4tB6eA1sG0uH2iK8o', hostVersion: '0.1.0', lastConnectedAt: Date.UTC(2026, 11, 6, 3, 20) },
  { ...DEMO_HOSTS[1], fingerprint: 'SHA256:Zx8c1Qe4mK0pW7vT2nB5yR9hL3sD6fG1jA0uI4oE7kM', lastConnectedAt: Date.UTC(2026, 11, 5, 9, 2) },
  DEMO_HOSTS[2],
  { id: 'old-build', label: '旧构建机', target: 'build-01', source: 'ssh-config', hidden: true },
];
const DEMO_USAGE: Record<string, RemoteHostUsage> = {
  devbox: { hostId: 'devbox', runs: 6, activeRuns: 1, workspaces: ['/home/me/app', '/home/me/notes', '/home/me/proj/very/long/path/to/a/nested/workspace'] },
  win: { hostId: 'win', runs: 0, activeRuns: 0, workspaces: [] },
  nas: { hostId: 'nas', runs: 2, activeRuns: 0, workspaces: ['/volume1/scripts'] },
  'old-build': { hostId: 'old-build', runs: 1, activeRuns: 0, workspaces: ['/srv/build'] },
};
const DEMO_STATUSES: Record<string, RemoteStatus> = {
  devbox: { hostId: 'devbox', state: 'connected', platform: 'linux', hostVersion: '0.1.0' },
  win: { hostId: 'win', state: 'reconnecting', platform: 'win32' },
  nas: { hostId: 'nas', state: 'error', detail: 'Permission denied (publickey)' },
};
const DEMO_HOST = { label: '开发机', target: 'me@devbox' };
const DEMO_DIRS = ['apps', 'notes', 'proj', 'scratch'].map((n) => ({ name: n, path: `/home/me/${n}`, isDir: true }));

const DEMO_FAMILY = [
  demoRun('a', '做一个待办应用'),
  demoRun('b', '做一个待办应用（SQLite）', { parentRunId: 'a', branchLabel: '分支 2', forkedAtTurn: 1 }),
  demoRun('c', '做一个待办应用（重试）', { parentRunId: 'a', branchLabel: '分支 3', forkedAtTurn: 2 }),
];
const DEMO_PREVIEW: RewindPreview = {
  droppedTurns: 2,
  droppedMessages: 14,
  contextChanges: [
    { key: 'api-contract', change: 'revert' },
    { key: 'review-notes', change: 'remove' },
  ],
  files: [
    { path: 'src/server/db.ts', status: 'modified' },
    { path: 'src/server/migrations/001.sql', status: 'added' },
    { path: 'README.md', status: 'modified' },
  ],
  filesRestorable: true,
  conflicts: ['README.md'],
  irreversible: ['git push origin main'],
};
const noop = (): void => undefined;
const DEMO_NOTES = '### 新功能\n- 侧栏左下角的更新按钮，支持**增量更新**\n- 正式版 / 测试版通道\n\n### 修复\n- 左侧栏不再出现横向滚动\n- 运行日志填满右栏';
const demoUpdate = (phase: UpdatePhase, p: Partial<UpdateStatus> = {}): UpdateStatus => ({
  phase,
  currentVersion: '0.1.0',
  channel: 'stable',
  checkedAt: DEMO_TS,
  ...(phase === 'available' || phase === 'downloading' || phase === 'ready'
    ? { version: '0.1.1', notes: DEMO_NOTES, downloadBytes: 12_400_000, fullBytes: 431_000_000, releasedAt: DEMO_TS }
    : {}),
  ...p,
});
const UPDATE_PHASES: UpdateStatus[] = [
  demoUpdate('up-to-date'),
  demoUpdate('checking'),
  demoUpdate('available'),
  demoUpdate('downloading', { progress: 0.42 }),
  demoUpdate('ready'),
  demoUpdate('installing', { version: '0.1.1' }),
  demoUpdate('error', { error: '无法连接更新来源 http://192.168.5.20:47900' }),
  demoUpdate('unsupported'),
];
const ICONS: IconName[] = [
  'branch', 'chevronLeft', 'chevronRight', 'archive', 'more',
  'paperclip', 'image', 'rotate', 'arrowRight',
  'chat', 'workflow', 'sidebar', 'folder', 'monitor', 'plus', 'play', 'stop', 'save', 'check', 'x', 'chevron',
  'pencil', 'trash', 'search', 'shield', 'user', 'wrench', 'alert', 'compose', 'arrowUp', 'hand', 'sun', 'moon', 'auto', 'settings', 'info',
];

export function Gallery({ onClose }: { onClose(): void }): React.JSX.Element {
  return (
    <div className="gallery">
      <header className="gallery-head">
        <div>
          <h1>墨与纸 · 鸢尾紫</h1>
          <p>
            Triumvir 的设计系统。暖调中性色是纸面，<span className="gallery-iris">鸢尾紫</span>只代表“你”：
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

      <Group title="对话：排队与附件">
        <div className="gallery-chat">
          <QueuedBubble
            item={{ id: 'q1', text: '顺便把 README 也更新一下', intent: 'supplement', ts: DEMO_TS }}
            onEdit={() => undefined}
            onWithdraw={() => undefined}
          />
          <QueuedBubble
            item={{
              id: 'q2',
              text: '接口不要用 REST，改成 GraphQL',
              intent: 'correction',
              ts: DEMO_TS,
              attachments: [{ name: 'schema.graphql', path: '.triumvir/attachments/r1/1-schema.graphql', mime: 'text/plain', size: 2310 }],
            }}
            onEdit={() => undefined}
            onWithdraw={() => undefined}
          />
        </div>
        <div className="composer-card">
          <div className="composer-body">
            <AttachmentBar
              items={[
                { id: 'a', draft: { name: '粘贴的图片-142310.png', mime: 'image/png', size: 482_000, dataBase64: '' } },
                { id: 'b', draft: { name: '需求说明.pdf', mime: 'application/pdf', size: 1_620_000, sourcePath: '/Users/me/需求说明.pdf' } },
              ]}
              onRemove={() => undefined}
            />
            <div className="gallery-composer-pad muted small">附件条：按钮选择、拖拽或粘贴，可逐个移除</div>
          </div>
        </div>
        <AttachmentList
          items={[
            { name: 'design.png', path: '.triumvir/attachments/r1/1-design.png', mime: 'image/png', size: 1_200_000 },
            { name: 'error.log', path: '.triumvir/attachments/r1/2-error.log', mime: 'text/plain', size: 8_400 },
          ]}
        />
      </Group>

      <Group title="对话：可用性与成员任务">
        <AvailabilityNotice
          actions={
            <>
              <Button size="sm" variant="primary">启动 Gemini</Button>
              <Button size="sm">本轮临时换成 Codex</Button>
              <Button size="sm" variant="ghost">仍然发送</Button>
            </>
          }
        >
          你指定的审查与文案负责人 Gemini 未运行
        </AvailabilityNotice>
        <AvailabilityNotice tone="danger">当前没有可用的成员，暂时无法发送（Claude 未登录；Codex 未登录；Gemini 未安装）</AvailabilityNotice>
        <AvailabilityNotice tone="neutral" icon="rotate">排队的消息已放回输入框：本轮被取消</AvailabilityNotice>
        <div className="gallery-chat">
          <TaskEnd
            state="failed"
            agent="antigravity"
            title="登录页文案"
            result={{ ok: false, reason: 'unavailable' }}
            candidates={['claude', 'codex']}
            onReassign={() => undefined}
          />
          <TaskEnd
            state="failed"
            agent="codex"
            title="实现登录接口"
            result={{ ok: false, reason: 'quota', resetsAt: DEMO_TS }}
            candidates={['claude']}
            onReassign={() => undefined}
          />
          <TaskEnd state="failed" agent="codex" title="数据库迁移" result={{ ok: false, reason: 'cancelled' }} candidates={[]} />
          <TaskEnd state="failed" agent="claude" title="首页改版" result={{ ok: false, reason: 'rework-limit' }} candidates={[]} />
          <TaskEnd state="done" agent="claude" title="前端实现" candidates={[]} />
        </div>
        <ActionCard tone="warn" icon="shield" title={<>Codex 请求执行 <code>npm install</code></>}>
          <span className="muted">已失效</span>
        </ActionCard>
      </Group>

      <Group title="对话：分支与编辑重来">
        <div className="gallery-row">
          <BranchSwitcher family={DEMO_FAMILY} currentId="b" onSelect={noop} />
        </div>
        <WorkspaceHeadBanner headTitle="做一个待办应用" onCheckout={noop} onClose={noop} />
        <div className="gallery-chat">
          <UserMessage
            item={{ kind: 'user', nodeId: 'lead', text: '做一个待办应用，数据存在本地', turn: 1 }}
            editing={null}
            menu
            blocked={null}
            onEditStart={noop}
            onEditChange={noop}
            onEditCancel={noop}
            onEditSubmit={noop}
            onBranch={noop}
            onRetry={noop}
          />
          <UserMessage
            item={{ kind: 'user', nodeId: 'lead', text: '运行中：菜单禁用并说明原因', turn: 2 }}
            editing={null}
            menu
            blocked="运行中不能分支或重来，请先停止或等本轮结束"
            onEditStart={noop}
            onEditChange={noop}
            onEditCancel={noop}
            onEditSubmit={noop}
            onBranch={noop}
            onRetry={noop}
          />
          <UserMessage
            item={{ kind: 'user', nodeId: 'lead', text: '', turn: 3 }}
            editing="改用 SQLite 存储，并加上导出功能"
            menu
            blocked={null}
            onEditStart={noop}
            onEditChange={noop}
            onEditCancel={noop}
            onEditSubmit={noop}
            onBranch={noop}
            onRetry={noop}
          />
          <div className="chat-branch">
            <Icon name="branch" size={13} />
            <span>此分支保留了「做一个待办应用」的前 1 轮，创建时已尝试恢复工作区文件</span>
            <Button variant="link">查看原对话</Button>
          </div>
          <div className="chat-notice chat-notice-warn">Codex 的原会话无法继续，系统已发起摘要接续（thread 不存在）</div>
        </div>
        <RewindDialogView
          inline
          request={{ mode: 'edit', turn: 2, keepTurns: 1, text: '改用 SQLite 存储' }}
          preview={DEMO_PREVIEW}
          restoreFiles
          onRestoreFiles={noop}
          onCancel={noop}
          onConfirm={noop}
        />
        <RewindDialogView
          inline
          request={{ mode: 'branch', turn: 3, keepTurns: 3 }}
          preview={{ ...DEMO_PREVIEW, files: [], conflicts: [], irreversible: [], contextChanges: [], filesRestorable: false, filesReason: '工作区超过 1GB，这一轮没有保存文件快照' }}
          restoreFiles={false}
          onRestoreFiles={noop}
          onCancel={noop}
          onConfirm={noop}
        />
        <CheckoutDialogView
          inline
          title="分支 2"
          preview={{ files: DEMO_PREVIEW.files, conflicts: ['README.md'] }}
          result={null}
          onClose={noop}
          onConfirm={noop}
        />
        <CheckoutDialogView inline title="分支 2" preview={null} result={{ restored: ['src/server/db.ts', 'src/server/migrations/001.sql'], skipped: ['README.md'] }} onClose={noop} onConfirm={noop} />
      </Group>

      <Group title="远程工作区">
        <div className="gallery-row">
          <DevicePicker value="local" hosts={DEMO_HOSTS} statuses={DEMO_STATUSES} />
          <DevicePicker value="devbox" hosts={DEMO_HOSTS} statuses={DEMO_STATUSES} />
          <DevicePicker value="win" hosts={DEMO_HOSTS} statuses={DEMO_STATUSES} />
          <DevicePicker value="devbox" locked hosts={DEMO_HOSTS} statuses={DEMO_STATUSES} />
          <Chip icon="folder" caret className="is-placeholder">选择文件夹…</Chip>
        </div>
        <div className="gallery-row" style={{ paddingTop: 290 }}>
          <DevicePicker value="local" defaultOpen hosts={DEMO_HOSTS} statuses={DEMO_STATUSES} />
        </div>
        <div className="gallery-row" style={{ paddingTop: 130 }}>
          <DevicePicker value="local" defaultOpen localOnlyReason="工作流画布暂只支持在此计算机运行。要让 Agent 在远程设备上工作，请切换到对话。" />
        </div>
        <div className="gallery-chat">
          <RemoteConnBanner label="开发机" state="reconnecting" running onReconnect={noop} />
          <RemoteConnBanner label="开发机" state="error" detail="超过 10 分钟未连上" onReconnect={noop} />
          <div className="chat-status">Agent 将在 开发机 上直接执行命令，无需确认。</div>
        </div>
        <ConnectWizardView inline host={DEMO_HOST} status={{ hostId: 'devbox', state: 'connecting', detail: '正在检查主机指纹与 SSH 连通性' }} onTrust={noop} onRetry={noop} onOpenTerminal={noop} onCancel={noop} onDone={noop} />
        <ConnectWizardView
          inline
          host={DEMO_HOST}
          reached={1}
          status={{ hostId: 'devbox', state: 'needs-trust', fingerprint: 'SHA256:q3Vh1n8Jm2kYQx7c0Rz5pD9fLw4tB6eA1sG0uH2iK8o' }}
          onTrust={noop}
          onRetry={noop}
          onOpenTerminal={noop}
          onCancel={noop}
          onDone={noop}
        />
        <ConnectWizardView inline host={DEMO_HOST} reached={2} status={{ hostId: 'devbox', state: 'deploying', detail: '正在安装依赖（npm install）' }} onTrust={noop} onRetry={noop} onOpenTerminal={noop} onCancel={noop} onDone={noop} />
        <ConnectWizardView
          inline
          host={DEMO_HOST}
          reached={2}
          status={{ hostId: 'devbox', state: 'error', detail: '部署失败' }}
          checks={[
            { id: 'ssh', ok: true, detail: '已连接 me@devbox' },
            { id: 'platform', ok: true, detail: 'Linux x86_64' },
            { id: 'node', ok: false, detail: '未找到 Node.js，请安装 Node 20 或更高版本' },
            { id: 'disk', ok: false, detail: '可用空间 120MB，至少需要 500MB' },
          ]}
          onTrust={noop}
          onRetry={noop}
          onOpenTerminal={noop}
          onCancel={noop}
          onDone={noop}
        />
        <ConnectWizardView
          inline
          host={DEMO_HOST}
          reached={3}
          status={{
            hostId: 'devbox',
            state: 'connected',
            platform: 'linux',
            hostVersion: '0.1.0',
            availability: {
              claude: { agent: 'claude', state: 'not-logged-in' },
              codex: { agent: 'codex', state: 'ready' },
              antigravity: { agent: 'antigravity', state: 'not-installed' },
            },
          }}
          onTrust={noop}
          onRetry={noop}
          onOpenTerminal={noop}
          onCancel={noop}
          onDone={noop}
        />
        <AddDeviceDialog inline onClose={noop} />
        <RemoteBrowserView inline hostLabel="开发机" path="/home/me" entries={DEMO_DIRS} onNavigate={noop} onCancel={noop} onPick={noop} />
        <RemoteBrowserView inline hostLabel="Windows 测试机" path="D:/proj" entries={[]} onNavigate={noop} onCancel={noop} onPick={noop} />
        <RemoteBrowserView inline hostLabel="开发机" path="/root" entries={[]} error="EACCES: permission denied" onNavigate={noop} onCancel={noop} onPick={noop} />
        <div className="gallery-chat" style={{ maxWidth: 300 }}>
          <DevicePanel hosts={DEMO_MANAGED_HOSTS} statuses={DEMO_STATUSES} onAdd={noop} onConnect={noop} onManage={noop} />
        </div>
        <DeviceManager inline hosts={DEMO_MANAGED_HOSTS} statuses={DEMO_STATUSES} usage={DEMO_USAGE} onClose={noop} onAdd={noop} onConnect={noop} />
        <DeviceManager inline initialHost="win" hosts={DEMO_MANAGED_HOSTS} statuses={DEMO_STATUSES} usage={DEMO_USAGE} onClose={noop} onAdd={noop} onConnect={noop} />
        <ArtifactCard
          workspace="ssh://devbox/home/me/app"
          report={{ summary: '远程设备上的待办应用', run: [{ label: '开发服务器', command: 'npm run dev', url: 'http://localhost:5173' }], packages: [{ path: 'dist/app.tar.gz' }], files: [{ path: 'src/main.ts', description: '入口' }] }}
          changes={[{ path: 'src/main.ts', status: 'modified', lines: 42 }]}
        />
        <RewindDialogView
          inline
          remote
          request={{ mode: 'branch', turn: 2, keepTurns: 2 }}
          preview={{ ...DEMO_PREVIEW, files: [], conflicts: [], irreversible: [], filesRestorable: false, filesReason: '远程工作区暂不支持恢复文件' }}
          restoreFiles={false}
          onRestoreFiles={noop}
          onCancel={noop}
          onConfirm={noop}
        />
      </Group>

      <Group title="应用更新">
        <div className="gallery-update-btns">
          {UPDATE_PHASES.map((st) => (
            <div key={st.phase} className="gallery-update-btn">
              <UpdateButtonView status={st} onClick={noop} />
              <code>{st.phase}</code>
            </div>
          ))}
        </div>
        <div className="gallery-update-cards">
          {[UPDATE_PHASES[2], UPDATE_PHASES[3], UPDATE_PHASES[4], UPDATE_PHASES[0], UPDATE_PHASES[6], UPDATE_PHASES[7]].map((st) => (
            <UpdateCardView key={st.phase} inline status={st} onCheck={noop} onDownload={noop} onInstall={noop} onLater={noop} />
          ))}
          <UpdateCardView inline status={demoUpdate('error', { error: 'GitHub 接口访问受限，请稍后再试' })} onCheck={noop} onDownload={noop} onInstall={noop} onLater={noop} />
        </div>
        <div className="gallery-sidebar-col">
          <UpdatePanelView
            status={demoUpdate('up-to-date', { lanUrl: 'http://192.168.5.20:47900' })}
            settings={{ channel: 'beta', source: '', checkIntervalHours: 4, autoDownload: true, serveOnLan: true }}
            onSave={noop}
            onCheck={noop}
            onPick={async () => null}
          />
          <UpdatePanelView
            status={demoUpdate('available', { version: '0.1.1', sourceLabel: 'GitHub · LeslieH666/Triumvir' })}
            settings={{ channel: 'stable', source: 'https://github.com/LeslieH666/Triumvir.git', checkIntervalHours: 24, autoDownload: false, serveOnLan: false }}
            onSave={noop}
            onCheck={noop}
            onPick={async () => null}
          />
          <UpdatePanelView
            status={demoUpdate('up-to-date', { sourceLabel: '局域网 http://192.168.5.20:47900' })}
            settings={{ channel: 'beta', source: 'http://192.168.5.20:47900', checkIntervalHours: 4, autoDownload: true, serveOnLan: false }}
            onSave={noop}
            onCheck={noop}
            onPick={async () => null}
          />
          <McpAddress url="http://127.0.0.1:47821/mcp/3f9c2a7be1d04c55a8e0b6f1d2c3a4b5" />
        </div>
      </Group>

      <Group title="历史：删除与回收站">
        <DeleteRunDialog inline run={DEMO_FAMILY[0]} branches={DEMO_FAMILY.slice(1)} onCancel={noop} onConfirm={noop} />
        <TrashDialogView
          inline
          now={DEMO_TS}
          items={[
            { id: 't1', kind: 'run', title: '做一个记账应用', deletedAt: DEMO_TS, expiresAt: DEMO_TS + 5 * 86_400_000 },
            { id: 't2', kind: 'context', title: 'project-website 的上下文', deletedAt: DEMO_TS, expiresAt: DEMO_TS + 3_600_000 },
          ]}
          onClose={noop}
          onRestore={noop}
          onPurge={noop}
          onPurgeAll={noop}
        />
        <TrashDialogView inline items={[]} onClose={noop} onRestore={noop} onPurge={noop} onPurgeAll={noop} />
        <div className="gallery-chat">
          <AvailabilityNotice tone="neutral" icon="archive" actions={<Button size="sm" variant="primary">恢复对话</Button>}>
            此对话已归档，只能查看。恢复后才能继续发送消息。
          </AvailabilityNotice>
          <AvailabilityNotice tone="danger" icon="folder" actions={<Button size="sm" variant="primary">重新定位文件夹</Button>}>
            项目文件夹已移动或删除，无法继续此对话。
          </AvailabilityNotice>
        </div>
      </Group>

      <Group title="共享上下文：写入冲突">
        <div className="context-item">
          <div className="context-edit">
            <ContextConflict
              mine={'POST /api/login\n返回 { token }'}
              current={{ key: 'api-contract', value: 'POST /api/session\n返回 { token, expiresAt }', author: 'codex', updatedAt: DEMO_TS, version: 4, taskId: 'task-2' }}
              onOverwrite={() => undefined}
              onDiscard={() => undefined}
            />
          </div>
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

      <Group title="高度上限区块（右栏）">
        <div className="gallery-capped">
          <Capped id={`gallery-short-${theme}`} cap={120}>
            <Section title="未超过上限">
              <div className="muted small">内容不高时与普通容器相同，不显示按钮。</div>
            </Section>
          </Capped>
          <Capped id={`gallery-long-${theme}`} cap={120}>
            <Section title="超过上限">
              {['登录页文案与界面', '登录接口与会话', '审查登录流程', '补充单元测试', '更新 README'].map((t, i) => (
                <div key={t} className="progress-row">
                  <AgentAvatar agent={AGENTS[i % 3]} size="sm" />
                  <span className="progress-title">{t}</span>
                  <Pill tone={i === 0 ? 'accent' : i < 3 ? 'ok' : 'neutral'}>{i === 0 ? '进行中' : i < 3 ? '已完成' : '等待中'}</Pill>
                </div>
              ))}
            </Section>
          </Capped>
          <Capped id={`gallery-log-${theme}`} cap={90} align="end">
            <Section title="日志（折叠时停在末尾）">
              <div className="runlog-body">
                {['› Read src/App.tsx', '› Edit styles.css', '› Bash npm test', '✓ 测试通过', '› Write README.md', '✔ 节点完成'].map((l) => (
                  <div key={l} className="log log-tool">
                    {l}
                  </div>
                ))}
              </div>
            </Section>
          </Capped>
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

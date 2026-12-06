import { useState } from 'react';
import type { ArtifactReport, FileChange } from '@shared/types';
import { Button, Icon, IconButton, Pill } from '../ui';
import { baseName } from '../platform';
import { isRemote, parseWorkspace } from '../workspaceUri';

/** 指向本机回环地址的 URL：远程运行时这是远程设备上的端口，需要转发 */
const LOOPBACK = /^https?:\/\/(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(:\d+)?(\/|$)/i;

const STATUS: Record<FileChange['status'], { label: string; tone: 'ok' | 'accent' | 'danger' }> = {
  added: { label: '新增', tone: 'ok' },
  modified: { label: '修改', tone: 'accent' },
  deleted: { label: '删除', tone: 'danger' },
};

/**
 * 对话末尾的产物汇报：
 * - 启动方式（命令可复制、地址可直接打开）
 * - 软件包 / 构建产物（在访达中显示）
 * - 关键文件（点击打开）
 * - 平台检测到的本轮文件变更（折叠）
 */
export function ArtifactCard({
  workspace,
  report,
  changes,
}: {
  workspace: string;
  report?: ArtifactReport;
  changes: FileChange[];
}): React.JSX.Element {
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const act = (p: Promise<unknown>): void => void p.then(() => setError(null), (e: unknown) => setError(String(e instanceof Error ? e.message : e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '')));
  const copy = (text: string): void => {
    void navigator.clipboard.writeText(text);
    setCopied(text);
    setTimeout(() => setCopied((c) => (c === text ? null : c)), 1500);
  };

  // 远程运行（§9）：地址指向远程设备上的端口，先建立本地转发再打开；文件先下载到本机再打开
  const remote = isRemote(workspace);
  const openUrl = (url: string): Promise<unknown> =>
    remote && LOOPBACK.test(url) ? window.hub.remoteForward(parseWorkspace(workspace).host, url).then((local) => window.hub.openUrl(local)) : window.hub.openUrl(url);
  const openLabel = remote ? '下载到此计算机并打开' : '打开';

  const added = changes.filter((c) => c.status === 'added').length;
  const lines = changes.reduce((n, c) => n + (c.status !== 'deleted' ? (c.lines ?? 0) : 0), 0);
  const run = report?.run ?? [];
  const packages = report?.packages ?? [];
  const files = report?.files ?? [];

  return (
    <div className="artifact-card">
      <div className="artifact-head">
        <Icon name="box" size={15} className="artifact-head-icon" />
        <span className="artifact-title">产物</span>
        {report?.summary && <span className="artifact-summary">{report.summary}</span>}
      </div>

      {run.length > 0 && (
        <div className="artifact-section">
          <div className="artifact-label">启动与访问</div>
          {run.map((r, i) => (
            <div key={i} className="artifact-run">
              <Icon name="terminal" size={14} className="artifact-icon" />
              <span className="artifact-run-label">{r.label}</span>
              {r.command && (
                <code className="artifact-cmd" title={remote ? '请在远程设备的项目目录中运行此命令' : r.cwd ? `在 ${r.cwd} 中执行` : '在工作区根目录执行'}>
                  {r.cwd && r.cwd !== '.' ? `cd ${r.cwd} && ` : ''}
                  {r.command}
                </code>
              )}
              <span className="artifact-actions">
                {r.command && (
                  <IconButton
                    size="sm"
                    icon={copied === r.command ? 'check' : 'copy'}
                    label="复制命令"
                    onClick={() => copy(r.cwd && r.cwd !== '.' ? `cd ${r.cwd} && ${r.command}` : r.command!)}
                  />
                )}
                {r.url && (
                  <Button size="sm" variant="soft" icon="external" onClick={() => act(openUrl(r.url!))} title={remote && LOOPBACK.test(r.url) ? `${r.url}（将通过 SSH 转发到此计算机）` : r.url}>
                    {r.url.replace(/^https?:\/\//, '')}
                  </Button>
                )}
              </span>
            </div>
          ))}
        </div>
      )}

      {packages.length > 0 && (
        <div className="artifact-section">
          <div className="artifact-label">软件包与构建产物</div>
          {packages.map((p, i) => (
            <div key={i} className="artifact-file">
              <Icon name="box" size={14} className="artifact-icon" />
              <span className="artifact-file-name">{p.label ?? baseName(p.path)}</span>
              <span className="artifact-file-path">{p.path}</span>
              <Button size="sm" variant="ghost" icon={remote ? 'external' : 'folder'} onClick={() => act(window.hub.revealPath(workspace, p.path))}>
                {remote ? '在 VS Code 中打开' : '在文件夹中显示'}
              </Button>
            </div>
          ))}
        </div>
      )}

      {files.length > 0 && (
        <div className="artifact-section">
          <div className="artifact-label">关键文件</div>
          {files.map((f, i) => (
            <button key={i} type="button" className="artifact-file is-link" onClick={() => act(window.hub.openPath(workspace, f.path))} title={`${openLabel} ${f.path}`}>
              <Icon name="file" size={14} className="artifact-icon" />
              <span className="artifact-file-name">{f.path}</span>
              {f.description && <span className="artifact-file-desc">{f.description}</span>}
              {remote && <span className="artifact-file-hint">下载到此计算机并打开</span>}
            </button>
          ))}
        </div>
      )}

      {changes.length > 0 && (
        <div className="artifact-changes">
          <button type="button" className="artifact-changes-head" onClick={() => setOpen(!open)}>
            <span>
              {changes.length} 个文件变更
              {added > 0 && <span className="muted"> · 新增 {added}</span>}
            </span>
            {lines > 0 && <span className="artifact-lines">{lines.toLocaleString()} 行</span>}
            <span className="composer-spacer" />
            <Button
              size="sm"
              variant="ghost"
              icon={remote ? 'external' : 'folder'}
              onClick={(e) => (e.stopPropagation(), act(window.hub.revealPath(workspace, '.')))}
            >
              {remote ? '在 VS Code 中打开' : '打开工作区'}
            </Button>
            <Icon name="chevron" size={13} className={`artifact-caret ${open ? 'is-open' : ''}`} />
          </button>
          {open && (
            <div className="artifact-change-list">
              {changes.slice(0, 200).map((c) => (
                <button
                  key={c.path}
                  type="button"
                  className="artifact-change"
                  disabled={c.status === 'deleted'}
                  title={c.status === 'deleted' ? undefined : `${openLabel} ${c.path}`}
                  onClick={() => act(window.hub.openPath(workspace, c.path))}
                >
                  <Pill tone={STATUS[c.status].tone}>{STATUS[c.status].label}</Pill>
                  <span className="artifact-change-path">{c.path}</span>
                  {c.lines !== undefined && c.status !== 'deleted' && <span className="artifact-lines">{c.lines} 行</span>}
                </button>
              ))}
              {changes.length > 200 && <div className="muted small">还有 {changes.length - 200} 个文件…</div>}
            </div>
          )}
        </div>
      )}
      {error && <div className="artifact-error">{error}</div>}
    </div>
  );
}

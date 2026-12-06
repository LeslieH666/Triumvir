import { ATTACHMENT_LIMITS, type Attachment, type AttachmentDraft } from '@shared/types';
import { Icon, IconButton } from '../ui';
import { baseName } from '../platform';

/** 输入框里的一个附件草稿；preview 为图片缩略图（object URL / data URL） */
export interface DraftItem {
  id: string;
  draft: AttachmentDraft;
  preview?: string;
}

let seq = 0;
export const draftId = (): string => `att-${Date.now().toString(36)}-${++seq}`;

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10 * 1024 ? 1 : 0)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

const isImage = (mime: string): boolean => mime.startsWith('image/');
const SENSITIVE = /(^\.env(\..*)?$)|(\.(pem|key|p12|pfx)$)|(^id_(rsa|ed25519|ecdsa)$)|(^credentials(\.json)?$)/i;

/**
 * 把新附件加入列表并按 ATTACHMENT_LIMITS 校验（纯函数）。
 * errors：未加入的原因；warnings：已加入但需要提醒（疑似密钥文件）。
 */
export function addDrafts(
  existing: DraftItem[],
  incoming: DraftItem[],
): { list: DraftItem[]; errors: string[]; warnings: string[] } {
  const errors: string[] = [];
  const warnings: string[] = [];
  const list = [...existing];
  let overflow = 0;
  for (const it of incoming) {
    const { name, size, sourcePath } = it.draft;
    if (sourcePath && list.some((x) => x.draft.sourcePath === sourcePath)) continue;
    if (size > ATTACHMENT_LIMITS.maxFileBytes) {
      errors.push(`「${name}」超过 ${formatBytes(ATTACHMENT_LIMITS.maxFileBytes)}，请选择较小的文件`);
      continue;
    }
    if (list.length >= ATTACHMENT_LIMITS.maxFiles) {
      overflow++;
      continue;
    }
    if (SENSITIVE.test(name)) warnings.push(`「${name}」可能含有密钥，请检查后再发送`);
    list.push(it);
  }
  if (overflow) errors.push(`每条消息最多 ${ATTACHMENT_LIMITS.maxFiles} 个附件，已忽略 ${overflow} 个`);
  return { list, errors, warnings };
}

function readBase64(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).replace(/^data:[^,]*,/, ''));
    r.onerror = () => reject(r.error ?? new Error('无法读取文件，请重新添加'));
    r.readAsDataURL(file);
  });
}

function pad(n: number): string {
  return String(n).padStart(2, '0');
}

/**
 * 选择 / 拖拽的文件用本地路径（不读内容）；没有本地路径的（粘贴的截图）读成 base64。
 * 超过大小上限的文件不读内容，交给 addDrafts 报错。
 */
export async function fileToDraft(file: File): Promise<DraftItem> {
  let sourcePath = '';
  try {
    sourcePath = window.hub.pathForFile(file);
  } catch {
    sourcePath = '';
  }
  const mime = file.type || 'application/octet-stream';
  let name = file.name;
  if (!sourcePath) {
    // 剪贴板里的截图通常叫 image.png，换成带时间的名字，便于区分多张
    const d = new Date();
    const ext = mime.split('/')[1]?.replace('jpeg', 'jpg') || 'png';
    if (!name || /^image\.\w+$/.test(name)) name = `粘贴的图片-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}.${ext}`;
  }
  const draft: AttachmentDraft = { name, mime, size: file.size };
  if (sourcePath) draft.sourcePath = sourcePath;
  else if (file.size <= ATTACHMENT_LIMITS.maxFileBytes) draft.dataBase64 = await readBase64(file);
  const preview = isImage(mime) && file.size <= ATTACHMENT_LIMITS.maxFileBytes ? URL.createObjectURL(file) : undefined;
  return { id: draftId(), draft, preview };
}

export function revokePreview(it: DraftItem): void {
  if (it.preview?.startsWith('blob:')) URL.revokeObjectURL(it.preview);
}

/** 工作区内相对路径 → 绝对路径（按工作区路径的分隔符拼接，兼容 Windows） */
export function joinWorkspace(workspace: string, rel: string): string {
  const sep = workspace.includes('\\') && !workspace.includes('/') ? '\\' : '/';
  return `${workspace.replace(/[\\/]+$/, '')}${sep}${rel.split(/[\\/]+/).join(sep)}`;
}

/** 已保存的附件重新作为草稿（排队消息被退回输入框时） */
export function attachmentToDraft(workspace: string, a: Attachment): DraftItem {
  return { id: draftId(), draft: { name: a.name, mime: a.mime, size: a.size, sourcePath: joinWorkspace(workspace, a.path) } };
}

/** 输入框上方的附件条：逐个删除 */
export function AttachmentBar({ items, onRemove }: { items: DraftItem[]; onRemove?(id: string): void }): React.JSX.Element | null {
  if (!items.length) return null;
  return (
    <div className="attach-bar">
      {items.map((it) => (
        <div key={it.id} className="attach-chip" title={it.draft.sourcePath ?? it.draft.name}>
          {it.preview ? (
            <img className="attach-thumb" src={it.preview} alt="" />
          ) : (
            <span className="attach-icon">
              <Icon name={isImage(it.draft.mime) ? 'image' : 'file'} size={14} />
            </span>
          )}
          <span className="attach-text">
            <span className="attach-name">{it.draft.name}</span>
            <span className="attach-size">{formatBytes(it.draft.size)}</span>
          </span>
          {onRemove && <IconButton size="sm" icon="x" label={`移除 ${it.draft.name}`} onClick={() => onRemove(it.id)} />}
        </div>
      ))}
    </div>
  );
}

/** 消息里的附件卡片：点击用系统默认程序打开 */
export function AttachmentList({ items, workspace }: { items: Attachment[]; workspace?: string }): React.JSX.Element {
  return (
    <div className="attach-list">
      {items.map((a) => (
        <button
          key={a.path}
          type="button"
          className="attach-card"
          title={`${a.path} · 打开附件`}
          disabled={!workspace}
          onClick={() => workspace && void window.hub.openPath(workspace, a.path).catch(() => undefined)}
        >
          <span className="attach-icon">
            <Icon name={isImage(a.mime) ? 'image' : 'file'} size={14} />
          </span>
          <span className="attach-text">
            <span className="attach-name">{a.name || baseName(a.path)}</span>
            <span className="attach-size">{formatBytes(a.size)}</span>
          </span>
        </button>
      ))}
    </div>
  );
}

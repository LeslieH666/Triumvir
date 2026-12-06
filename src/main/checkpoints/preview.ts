import type { ContextEntry, RunEvent } from '@shared/types';

/**
 * 无法通过回滚本地文件撤销的外部副作用命令正则（docs/edge-cases.md §2.3 & contract-w2 #2）：
 * - git push
 * - npm / pnpm / yarn / bun publish
 * - curl / wget 写操作（-X POST|PUT|DELETE|PATCH / --request / -d / --data / -F / --upload-file）
 * - scp
 * - rsync 到远程（host:path 或 rsync://）
 * - docker push
 * - 其他常见远程发布/变更（gh pr/release/issue create|merge|close|delete, kubectl apply/delete, terraform apply/destroy, twine/cargo publish）
 */
const IRREVERSIBLE_PATTERNS: RegExp[] = [
  /\bgit\s+push\b/i,
  /\b(?:npm|pnpm|yarn|bun)\s+publish\b/i,
  /\b(?:curl|wget)\b[^\n]*(?:(?:-X|--request)\s*=?\s*(?:POST|PUT|DELETE|PATCH)\b|(?:^|\s)(?:-d|--data(?:-[a-z]+)?|-F|--form|--upload-file|-T)(?:=|\s))/i,
  /\bscp\s+/i,
  /\brsync\b[^\n]*(?:\brsync:\/\/|(?:\s|^)[^\s:/-]+:[^\s]+)/i,
  /\bdocker\s+push\b/i,
  /\bgh\s+(?:pr|issue|release)\s+(?:create|merge|close|delete)\b/i,
  /\bkubectl\s+(?:apply|delete)\b/i,
  /\bterraform\s+(?:apply|destroy)\b/i,
  /\b(?:twine\s+upload|cargo\s+publish)\b/i,
];

/** 从 tool 事件的 detail 中提取可读命令文本（Claude 为 JSON 字符串，Codex/Antigravity 多为命令原文） */
function extractToolText(detail: string): string {
  const trimmed = detail.trim();
  if (trimmed.startsWith('{')) {
    try {
      const obj = JSON.parse(trimmed) as Record<string, unknown>;
      for (const k of ['command', 'cmd', 'commandLine', 'CommandLine', 'url']) {
        if (typeof obj[k] === 'string' && obj[k].trim()) {
          return obj[k].trim();
        }
      }
    } catch {
      // detail 可能因超过 160 字被截断而不再是合法 JSON，直接正则提取或退回原文
      const m = /"command"\s*:\s*"([^"]+)/.exec(trimmed);
      if (m?.[1]) return m[1];
    }
  }
  return trimmed;
}

/** 扫描被丢弃轮的事件流，识别无法通过回滚本地文件撤销的操作 */
export function detectIrreversible(events: RunEvent[]): string[] {
  const found: string[] = [];
  const seen = new Set<string>();

  for (const ev of events) {
    if (ev.type !== 'node-event' || ev.event.kind !== 'tool') continue;
    const rawDetail = ev.event.detail;
    if (!rawDetail) continue;
    const text = extractToolText(rawDetail);
    if (!text) continue;
    if (IRREVERSIBLE_PATTERNS.some((re) => re.test(text))) {
      const label = text.length > 160 ? `${text.slice(0, 160)}…` : text;
      if (!seen.has(label)) {
        seen.add(label);
        found.push(label);
      }
    }
  }
  return found;
}

/** 比较当前对话层上下文与检查点记录的 contextVersions，得出回滚时将被还原或删除的 key */
export function computeContextChanges(
  currentEntries: ContextEntry[],
  targetVersions: Record<string, number>,
): { key: string; change: 'revert' | 'remove' }[] {
  const changes: { key: string; change: 'revert' | 'remove' }[] = [];
  const currentKeys = new Set<string>();
  for (const entry of currentEntries) {
    currentKeys.add(entry.key);
    const targetVer = targetVersions[entry.key];
    if (targetVer === undefined) {
      changes.push({ key: entry.key, change: 'remove' });
    } else if (entry.version !== targetVer) {
      changes.push({ key: entry.key, change: 'revert' });
    }
  }
  // 检查点里存在但当前已被删除或压缩掉的 key -> 标为 revert
  for (const key of Object.keys(targetVersions)) {
    if (!currentKeys.has(key)) {
      changes.push({ key, change: 'revert' });
    }
  }
  return changes.sort((a, b) => a.key.localeCompare(b.key));
}

/** 比较当前对话层上下文与检查点保存的完整上下文快照（准确识别已删除、同名重建、内容变更或已压缩的条目） */
export function computeContextChangesFromSnapshot(
  currentEntries: ContextEntry[],
  snapshotEntries: ContextEntry[],
): { key: string; change: 'revert' | 'remove' }[] {
  const snapMap = new Map(snapshotEntries.map((e) => [e.key, e]));
  const curMap = new Map(currentEntries.map((e) => [e.key, e]));
  const changes: { key: string; change: 'revert' | 'remove' }[] = [];

  for (const cur of currentEntries) {
    const snap = snapMap.get(cur.key);
    if (!snap) {
      changes.push({ key: cur.key, change: 'remove' });
    } else if (cur.version !== snap.version || cur.value !== snap.value) {
      changes.push({ key: cur.key, change: 'revert' });
    }
  }
  for (const snap of snapshotEntries) {
    if (!curMap.has(snap.key)) {
      changes.push({ key: snap.key, change: 'revert' });
    }
  }
  return changes.sort((a, b) => a.key.localeCompare(b.key));
}

/**
 * 按检查点的 contextVersions 生成分支回退后的对话层上下文条目：
 * - 检查点中不存在的 key 丢弃；
 * - 版本号一致的 key 原样保留；
 * - 版本号更晚的 key 从 history 中找回对应版本；若 history 不够（超过 5 个旧版本），保留当前值（contract-w2 #3）。
 */
export function rollbackContextEntries(
  currentEntries: ContextEntry[],
  targetVersions: Record<string, number>,
): ContextEntry[] {
  const result: ContextEntry[] = [];
  for (const entry of currentEntries) {
    const targetVer = targetVersions[entry.key];
    if (targetVer === undefined) continue;
    if (entry.version === targetVer) {
      result.push({ ...entry, ...(entry.history ? { history: entry.history.map((h) => ({ ...h })) } : {}) });
      continue;
    }
    const idx = entry.history?.findIndex((h) => h.version === targetVer) ?? -1;
    if (idx >= 0 && entry.history) {
      const target = entry.history[idx];
      const olderHistory = entry.history.slice(idx + 1).map((h) => ({ ...h }));
      result.push({
        key: entry.key,
        value: target.value,
        author: target.author,
        updatedAt: target.updatedAt,
        version: target.version,
        ...(olderHistory.length ? { history: olderHistory } : {}),
      });
    } else {
      // history 不够时保留当前值
      result.push({ ...entry, ...(entry.history ? { history: entry.history.map((h) => ({ ...h })) } : {}) });
    }
  }
  return result;
}

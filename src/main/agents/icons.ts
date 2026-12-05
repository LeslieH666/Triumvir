import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { app, nativeImage } from 'electron';
import type { AgentId } from '@shared/types';

/** 头像取自本机已安装应用的图标（不随项目分发任何品牌素材）；按顺序取第一个存在的应用 */
const CANDIDATES: Record<AgentId, { bundleId?: string; paths: string[] }> = {
  claude: { bundleId: 'com.anthropic.claudefordesktop', paths: ['/Applications/Claude.app'] },
  codex: { bundleId: 'com.openai.codex', paths: ['/Applications/Codex.app', '/Applications/ChatGPT.app'] },
  antigravity: { bundleId: 'com.google.antigravity', paths: ['/Applications/Antigravity.app', '/Applications/Gemini.app'] },
};

let cache: Promise<Partial<Record<AgentId, string>>> | null = null;

export function agentIcons(): Promise<Partial<Record<AgentId, string>>> {
  cache ??= (async () => {
    const out: Partial<Record<AgentId, string>> = {};
    for (const [id, c] of Object.entries(CANDIDATES) as [AgentId, (typeof CANDIDATES)[AgentId]][]) {
      const path = [...(c.bundleId ? findByBundleId(c.bundleId) : []), ...c.paths].find((p) => existsSync(p));
      if (!path) continue;
      const url = await iconOf(path);
      if (url) out[id] = url;
    }
    return out;
  })();
  return cache;
}

async function iconOf(path: string): Promise<string | null> {
  try {
    // QuickLook 缩略图分辨率更高；失败时退回系统文件图标
    const thumb = await nativeImage.createThumbnailFromPath(path, { width: 128, height: 128 });
    if (!thumb.isEmpty()) return thumb.toDataURL();
  } catch {
    // ignore
  }
  try {
    const icon = await app.getFileIcon(path, { size: 'large' });
    return icon.isEmpty() ? null : icon.toDataURL();
  } catch {
    return null;
  }
}

function findByBundleId(id: string): string[] {
  try {
    return execFileSync('mdfind', [`kMDItemCFBundleIdentifier == '${id}'`], { encoding: 'utf8', timeout: 3000 })
      .split('\n')
      .filter((p) => p.endsWith('.app'));
  } catch {
    return [];
  }
}

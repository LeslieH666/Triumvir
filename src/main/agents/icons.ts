import { execFile, execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { app, nativeImage } from 'electron';
import type { AgentId } from '@shared/types';

/** 头像取自本机已安装应用的图标（不随项目分发任何品牌素材）；按顺序取第一个存在的应用 */
const CANDIDATES: Record<AgentId, { bundleId?: string; paths: string[] }> = {
  claude: { bundleId: 'com.anthropic.claudefordesktop', paths: ['/Applications/Claude.app'] },
  codex: { bundleId: 'com.openai.codex', paths: ['/Applications/Codex.app', '/Applications/ChatGPT.app'] },
  antigravity: { bundleId: 'com.google.antigravity', paths: ['/Applications/Antigravity.app', '/Applications/Gemini.app'] },
};

const WINDOWS_APPS: Record<AgentId, string[][]> = {
  claude: [['AnthropicClaude', 'Claude.exe'], ['Claude', 'Claude.exe']],
  codex: [['Codex', 'Codex.exe'], ['Codex', 'ChatGPT.exe'], ['ChatGPT', 'ChatGPT.exe']],
  antigravity: [['antigravity', 'Antigravity.exe']],
};
const execFileP = promisify(execFile);

let cache: Promise<Partial<Record<AgentId, string>>> | null = null;

export function agentIcons(): Promise<Partial<Record<AgentId, string>>> {
  cache ??= (async () => {
    const out: Partial<Record<AgentId, string>> = {};
    const store = process.platform === 'win32' ? await windowsStoreIcons() : {};
    for (const [id, c] of Object.entries(CANDIDATES) as [AgentId, (typeof CANDIDATES)[AgentId]][]) {
      const paths = process.platform === 'win32'
        ? [...windowsPaths(id), ...(store?.[id] ?? [])]
        : [...(process.platform === 'darwin' && c.bundleId ? findByBundleId(c.bundleId) : []), ...c.paths];
      for (const path of paths) {
        if (!existsSync(path)) continue;
        const url = await iconOf(path);
        if (!url) continue;
        out[id] = url;
        break;
      }
    }
    if (store === null) cache = null;
    return out;
  })();
  return cache;
}

async function iconOf(path: string): Promise<string | null> {
  if (process.platform === 'win32') {
    const embedded = await windowsExecutableIcon(path);
    if (embedded) return embedded;
  }
  if (process.platform === 'darwin') {
    try {
      // QuickLook 缩略图分辨率更高；失败时退回系统文件图标
      const thumb = await nativeImage.createThumbnailFromPath(path, { width: 128, height: 128 });
      if (!thumb.isEmpty()) return thumb.toDataURL();
    } catch {
      // ignore
    }
  }
  const icon = await app.getFileIcon(path, { size: 'large' }).catch(() => null);
  return icon && !icon.isEmpty() ? icon.toDataURL() : null;
}

function windowsPaths(id: AgentId): string[] {
  const local = process.env.LOCALAPPDATA;
  const roots = [local && join(local, 'Programs'), local, process.env.ProgramFiles, process.env['ProgramFiles(x86)']];
  return roots.flatMap((root) => root ? WINDOWS_APPS[id].map((parts) => join(root, ...parts)) : []);
}

function windowsPowerShell() {
  return join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

async function windowsExecutableIcon(path: string): Promise<string | null> {
  try {
    // Windows 的文件图标缓存有时会返回通用 exe 图标。优先显示 exe 自带的图标资源。
    const { stdout } = await execFileP(windowsPowerShell(), ['-NoProfile', '-NonInteractive', '-Command', [
      'Add-Type -AssemblyName System.Drawing;',
      '$icon = [Drawing.Icon]::ExtractAssociatedIcon($env:TRIUMVIR_ICON_EXE);',
      'if ($icon) {',
      '  $bitmap = $icon.ToBitmap(); $stream = New-Object IO.MemoryStream;',
      '  try {',
      '    $bitmap.Save($stream, [Drawing.Imaging.ImageFormat]::Png);',
      '    [Console]::Write([Convert]::ToBase64String($stream.ToArray()));',
      '  } finally { $stream.Dispose(); $bitmap.Dispose(); $icon.Dispose() }',
      '}',
    ].join('\n')], { env: { ...process.env, TRIUMVIR_ICON_EXE: path }, windowsHide: true, timeout: 5000 });
    return stdout ? 'data:image/png;base64,' + stdout.trim() : null;
  } catch {
    return null;
  }
}

async function windowsStoreIcons(): Promise<Partial<Record<AgentId, string[]>> | null> {
  try {
    // WindowsApps 通常无法枚举。由当前用户的已注册包和 manifest 取得实际 exe。
    const { stdout } = await execFileP(windowsPowerShell(), ['-NoProfile', '-NonInteractive', '-Command', [
      '$ErrorActionPreference = "Stop"; [Console]::OutputEncoding = [Text.Encoding]::UTF8;',
      '$apps = Get-AppxPackage | Where-Object { $_.Name -in "Claude", "OpenAI.Codex", "OpenAI.ChatGPT", "ChatGPT-Desktop" } | ForEach-Object {',
      '  $pkg = $_; $manifest = Get-AppxPackageManifest -Package $pkg;',
      '  $manifest.Package.Applications.Application | Where-Object { $_.Executable -match "(^|[/\\\\])(Claude|Codex|ChatGPT)\\.exe$" } | ForEach-Object {',
      '    [pscustomobject]@{ name = $pkg.Name; path = Join-Path $pkg.InstallLocation $_.Executable }',
      '  }',
      '}; ConvertTo-Json -InputObject @($apps) -Compress',
    ].join('\n')], { windowsHide: true, timeout: 10000 });
    const entries = (JSON.parse(stdout) as ({ name: string; path: string } | null)[]).filter((entry) => entry !== null);
    return {
      claude: entries.filter((entry) => entry.name === 'Claude').map((entry) => entry.path),
      codex: entries.filter((entry) => entry.name !== 'Claude').map((entry) => entry.path),
    };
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

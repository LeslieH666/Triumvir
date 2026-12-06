import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  formatRemoteUri,
  hostOfWorkspace,
  isPathInsideRoot,
  isRemoteWorkspaceUri,
  LocalWorkspace,
  parseWorkspaceUri,
  pathApiFor,
  RemoteWorkspace,
  toNativePath,
  toUriPath,
} from '../workspace';
import type { RemoteWorkspaceTransport } from '../workspace/types';

describe('Workspace URI 解析与跨平台 pathApi（contract-w3 #1）', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const d of tempDirs.splice(0)) {
      rmSync(d, { recursive: true, force: true });
    }
  });

  it('正确解析本机路径、file:// 与远程 POSIX / Windows URI', () => {
    expect(isRemoteWorkspaceUri('/Users/me/proj')).toBe(false);
    expect(hostOfWorkspace('/Users/me/proj')).toBe('local');
    expect(parseWorkspaceUri('/Users/me/proj')).toMatchObject({
      isRemote: false,
      host: 'local',
      nativePath: '/Users/me/proj',
    });

    const posixRemote = parseWorkspaceUri('ssh://devbox/home/me/proj', 'linux');
    expect(posixRemote).toMatchObject({
      isRemote: true,
      host: 'devbox',
      uri: 'ssh://devbox/home/me/proj',
      uriPath: '/home/me/proj',
      nativePath: '/home/me/proj',
      looksWin32: false,
    });

    const winRemote = parseWorkspaceUri('ssh://win/D:/proj', 'win32');
    expect(winRemote).toMatchObject({
      isRemote: true,
      host: 'win',
      uri: 'ssh://win/D:/proj',
      uriPath: '/D:/proj',
      nativePath: 'D:\\proj',
      looksWin32: true,
    });

    // 无尾斜杠根路径与盘符大小写规范化
    expect(parseWorkspaceUri('ssh://devbox')).toMatchObject({ host: 'devbox', uriPath: '/', nativePath: '/' });
    expect(formatRemoteUri('win', 'd:\\work\\demo\\')).toBe('ssh://win/D:/work/demo');
    expect(formatRemoteUri('devbox', '/home/me/proj/')).toBe('ssh://devbox/home/me/proj');
    expect(toUriPath('D:\\')).toBe('/D:/');
    expect(toNativePath('/D:/', 'win32')).toBe('D:\\');
  });

  it('本机 win32 → 远程 posix 使用 path.posix；本机 darwin → 远程 win32 使用 path.win32', () => {
    // 模拟本机 win32 连接远程 linux
    expect(pathApiFor('linux')).toBe(path.posix);
    expect(pathApiFor('darwin')).toBe(path.posix);
    const linuxTransport: RemoteWorkspaceTransport = {
      hostId: 'devbox',
      platform: 'linux',
      rpc: async <T>() => ({}) as T,
    };
    const linuxWs = new RemoteWorkspace('ssh://devbox/home/me/proj', linuxTransport);
    expect(linuxWs.pathApi).toBe(path.posix);
    expect(linuxWs.pathApi.join(linuxWs.rootPath, 'src', 'index.ts')).toBe('/home/me/proj/src/index.ts');
    expect(isPathInsideRoot('/home/me/proj', '/home/me/proj/src/a.ts', 'linux')).toBe(true);
    expect(isPathInsideRoot('/home/me/proj', '/etc/passwd', 'linux')).toBe(false);

    // 模拟本机 darwin 连接远程 win32
    expect(pathApiFor('win32')).toBe(path.win32);
    const winTransport: RemoteWorkspaceTransport = {
      hostId: 'win',
      platform: 'win32',
      rpc: async <T>() => ({}) as T,
    };
    const winWs = new RemoteWorkspace('ssh://win/D:/proj', winTransport);
    expect(winWs.pathApi).toBe(path.win32);
    expect(winWs.rootPath).toBe('D:\\proj');
    expect(winWs.pathApi.join(winWs.rootPath, 'src', 'index.ts')).toBe('D:\\proj\\src\\index.ts');
    expect(isPathInsideRoot('D:\\proj', 'd:\\proj\\src\\a.ts', 'win32')).toBe(true);
    expect(isPathInsideRoot('D:\\proj', 'C:\\Windows\\System32\\cmd.exe', 'win32')).toBe(false);
    expect(isPathInsideRoot('D:\\proj', 'D:\\other\\secret.txt', 'win32')).toBe(false);
  });

  it('LocalWorkspace 完整支持读写、快照、列目录与防符号链接逃逸', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'triumvir-ws-'));
    const outsideDir = mkdtempSync(path.join(tmpdir(), 'triumvir-ws-out-'));
    tempDirs.push(dir, outsideDir);

    const ws = new LocalWorkspace(dir);
    expect(await ws.exists()).toBe(true);
    await ws.writeFile('sub/hello.txt', Buffer.from('hello world', 'utf8'));
    expect((await ws.readFile('sub/hello.txt')).toString('utf8')).toBe('hello world');

    const snap = await ws.snapshot();
    expect(snap.size).toBe(1);

    const listed = await ws.list();
    expect(listed.some((e) => e.name === 'sub' && e.isDir)).toBe(true);

    // 拒绝 .. 逃逸和符号链接逃逸
    await expect(ws.readFile('../outside.txt')).rejects.toThrow(/超出工作区/);
    writeFileSync(path.join(outsideDir, 'secret.txt'), 'secret');
    symlinkSync(path.join(outsideDir, 'secret.txt'), path.join(dir, 'link.txt'));
    await expect(ws.readFile('link.txt')).rejects.toThrow(/工作区内/);
  });
});

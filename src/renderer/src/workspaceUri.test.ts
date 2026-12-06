import { describe, expect, it } from 'vitest';
import { displayName, formatWorkspace, hostOf, isRemote, normalizeRemotePath, parseWorkspace, remoteCrumbs, remoteParent } from './workspaceUri';

describe('workspaceUri', () => {
  it('本机路径原样保留（兼容旧记录）', () => {
    expect(isRemote('/Users/me/proj')).toBe(false);
    expect(parseWorkspace('/Users/me/proj')).toEqual({ host: 'local', path: '/Users/me/proj' });
    expect(parseWorkspace('C:\\Users\\me\\proj')).toEqual({ host: 'local', path: 'C:\\Users\\me\\proj' });
    expect(formatWorkspace('local', '/Users/me/proj')).toBe('/Users/me/proj');
    expect(hostOf(undefined)).toBe('local');
  });

  it('解析与生成 ssh:// URI（Linux / Windows 远程）', () => {
    expect(parseWorkspace('ssh://devbox/home/me/proj')).toEqual({ host: 'devbox', path: '/home/me/proj' });
    expect(parseWorkspace('ssh://win/D:/proj')).toEqual({ host: 'win', path: 'D:/proj' });
    expect(parseWorkspace('ssh://devbox')).toEqual({ host: 'devbox', path: '/' });
    expect(formatWorkspace('devbox', '/home/me/proj/')).toBe('ssh://devbox/home/me/proj');
    expect(formatWorkspace('win', 'D:/proj')).toBe('ssh://win/D:/proj');
    expect(formatWorkspace('win', '/D:/proj')).toBe('ssh://win/D:/proj');
    expect(formatWorkspace('win', 'd:\\work\\proj')).toBe('ssh://win/D:/work/proj');
    expect(hostOf('ssh://win/D:/proj')).toBe('win');
    // 往返一致
    for (const u of ['ssh://devbox/home/me/proj', 'ssh://win/D:/proj', 'ssh://win/D:/']) {
      const p = parseWorkspace(u);
      expect(formatWorkspace(p.host, p.path)).toBe(u);
    }
  });

  it('显示名取最后一段，根目录显示 / 或盘符', () => {
    expect(displayName('ssh://devbox/home/me/proj')).toBe('proj');
    expect(displayName('ssh://win/D:/proj')).toBe('proj');
    expect(displayName('ssh://win/D:/')).toBe('D:');
    expect(displayName('ssh://devbox/')).toBe('/');
    expect(displayName('C:\\Users\\me\\proj')).toBe('proj');
    expect(displayName('/Users/me/proj/')).toBe('proj');
  });

  it('远程路径规范化、上一级与面包屑', () => {
    expect(normalizeRemotePath('/home//me/')).toBe('/home/me');
    expect(normalizeRemotePath('/c:')).toBe('C:/');
    expect(remoteParent('/home/me')).toBe('/home');
    expect(remoteParent('/home')).toBe('/');
    expect(remoteParent('/')).toBeNull();
    expect(remoteParent('D:/proj')).toBe('D:/');
    expect(remoteParent('D:/')).toBeNull();
    expect(remoteCrumbs('/home/me')).toEqual([
      { label: '/', path: '/' },
      { label: 'home', path: '/home' },
      { label: 'me', path: '/home/me' },
    ]);
    expect(remoteCrumbs('D:/proj/a')).toEqual([
      { label: 'D:', path: 'D:/' },
      { label: 'proj', path: 'D:/proj' },
      { label: 'a', path: 'D:/proj/a' },
    ]);
  });
});

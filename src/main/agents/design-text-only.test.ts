import { spawn, type ChildProcess } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentEvent } from '@shared/types';
import { antigravityTextModel } from './antigravity';
import { CodexAdapter } from './codex';
import { omitEnvironmentKeys } from './types';

const processMock = vi.hoisted(() => ({ spawn: vi.fn<typeof import('node:child_process').spawn>() }));
vi.mock('node:child_process', async (load) => ({
  ...await load<typeof import('node:child_process')>(),
  spawn: processMock.spawn,
}));

afterEach(() => {
  vi.restoreAllMocks();
  processMock.spawn.mockReset();
});

describe('Antigravity 的 Windows 文本模式', () => {
  it('超长含引号的提示词省略 model 以使用 RPC，短提示词和其他系统保留 model', () => {
    const long = '"'.repeat(12_001);
    expect(long.length).toBeLessThan(24_000);
    expect(antigravityTextModel('pro', long, 'win32')).toBeUndefined();
    expect(antigravityTextModel('pro', long, 'darwin')).toBe('pro');
    expect(antigravityTextModel('pro', '短提示词', 'win32')).toBe('pro');
  });
});

it('按不区分大小写的键过滤凭证环境变量', () => {
  expect(omitEnvironmentKeys({
    OpenAI_Api_Key: 'fake', anthropic_api_key: 'fake', CODEX_API_KEY: 'fake', Path: '/tools',
  }, ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'codex_api_key'])).toEqual({ Path: '/tools' });
});

describe('Codex 文本模式的子进程', () => {
  const adapter = new CodexAdapter(async () => ({
    found: { path: process.execPath, source: 'custom' },
    searchedSummary: '',
    checkedPaths: [],
  }));
  const task = { cwd: process.cwd(), prompt: '测试' };

  async function simulatedCli(code: string): Promise<() => boolean> {
    const realSpawn = (await vi.importActual<typeof import('node:child_process')>('node:child_process')).spawn;
    let closed = false;
    processMock.spawn.mockImplementation(((_bin: string, _args: string[], options: object): ChildProcess => {
      const child = realSpawn(process.execPath, ['-e', code], { ...options, windowsHide: true });
      child.once('close', () => { closed = true; });
      return child;
    }) as typeof spawn);
    return () => closed;
  }

  it('跳过非 JSON 行并保留有效事件', async () => {
    await simulatedCli(`console.log('CLI diagnostic');
      console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: '完成' } }));`);
    const events: AgentEvent[] = [];
    for await (const event of adapter.run(task, { textOnly: true, mcpUrl: '', signal: new AbortController().signal })) {
      events.push(event);
    }
    expect(events.at(-1)).toMatchObject({ kind: 'done', output: '完成' });
  });

  it('即使先输出非 JSON 或失败事件，错误也包含进程退出码和 stderr', async () => {
    await simulatedCli(`console.log('CLI diagnostic'); console.log(JSON.stringify({ type: 'error', message: 'turn detail' }));
      process.stderr.write('stderr detail', () => process.exit(23));`);
    const run = adapter.run(task, { textOnly: true, mcpUrl: '', signal: new AbortController().signal });
    await expect(run[Symbol.asyncIterator]().next()).rejects.toThrow(/23[\s\S]*turn detail[\s\S]*stderr detail/);
  });

  it.each(['取消', '提前退出'] as const)('%s后等待子进程和标准流关闭', async (method) => {
    const closed = await simulatedCli(`
      process.on('SIGTERM', () => setTimeout(() => process.exit(0), 100));
      setInterval(() => {}, 1000);
      console.log(JSON.stringify({ type: 'thread.started', thread_id: 'ready' }));`);
    const abort = new AbortController();
    const iterator = adapter.run(task, { textOnly: true, mcpUrl: '', signal: abort.signal })[Symbol.asyncIterator]();
    expect((await iterator.next()).value).toMatchObject({ kind: 'session' });
    try {
      if (method === '取消') {
        abort.abort();
        await expect(iterator.next()).rejects.toMatchObject({ name: 'AbortError' });
      } else {
        await iterator.return?.();
      }
      expect(closed()).toBe(true);
    } finally {
      await iterator.return?.();
    }
  });
});

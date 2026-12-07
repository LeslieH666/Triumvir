import { describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import type { ContextEntry } from '@shared/types';
import { installHubMock } from '../test/hubMock';
import { ContextPanel } from './ContextPanel';

const entry = (key: string, version = 1): ContextEntry => ({ key, value: 'v', author: 'claude', updatedAt: 1, version });
type Push = (e: { scope: string; list: ContextEntry[] }) => void;

/** onContextChanged 可能被多个组件订阅：广播给全部监听者 */
function setup(over: Record<string, unknown> = {}) {
  const subs = new Set<Push>();
  const hub = installHubMock({
    contextList: vi.fn(async () => []),
    projectScope: vi.fn(async () => 'proj-1'),
    onContextChanged: vi.fn((cb: Push) => (subs.add(cb), () => subs.delete(cb))),
    ...over,
  } as never);
  const push = (scope: string, list: ContextEntry[]): void => act(() => [...subs].forEach((cb) => cb({ scope, list })));
  return { hub, push };
}

describe('共享上下文 · 新写入提示', () => {
  it('当前层有写入时标题旁亮点；seen 变化（在区块内点击 / 展开）后清除', async () => {
    const { push } = setup();
    const { rerender } = render(<ContextPanel runId="r1" workspace="/w" seen={0} />);
    await screen.findByText(/暂无条目/);
    expect(screen.queryByLabelText('共享上下文有更新')).toBeNull();

    push('other', [entry('x')]);
    expect(screen.queryByLabelText('共享上下文有更新')).toBeNull();
    push('r1', [entry('api-contract')]);
    expect(screen.getByLabelText('共享上下文有更新')).toBeTruthy();
    expect(screen.getByText('api-contract')).toBeTruthy();

    rerender(<ContextPanel runId="r1" workspace="/w" seen={1} />);
    expect(screen.queryByLabelText('共享上下文有更新')).toBeNull();
  });

  it('停在对话层时项目层的写入在「项目层」切换项上标点，切过去后清除', async () => {
    const { push } = setup();
    render(<ContextPanel runId="r1" workspace="/w" />);
    await screen.findByText(/暂无条目/);
    await act(async () => undefined); // 等项目层 scope 解析完
    push('proj-1', [entry('style-guide')]);
    expect(screen.getByLabelText('项目层有更新')).toBeTruthy();
    expect(screen.queryByLabelText('共享上下文有更新')).toBeNull();

    fireEvent.click(screen.getByRole('tab', { name: /项目层/ }));
    expect(screen.queryByLabelText('项目层有更新')).toBeNull();
    expect(screen.queryByLabelText('共享上下文有更新')).toBeNull();

    // 停在项目层时，对话层的写入标在「对话层」上
    push('r1', [entry('todo')]);
    expect(screen.getByLabelText('对话层有更新')).toBeTruthy();
  });

  it('只忽略用户自己刚执行的那一次写入，紧接着的成员写入照常提示', async () => {
    let resolveSet: (v: { ok: true }) => void = () => undefined;
    const contextSet = vi.fn(() => new Promise<{ ok: true }>((r) => (resolveSet = r)));
    const { push } = setup({ contextSet });
    render(<ContextPanel runId="r1" workspace="/w" />);
    await screen.findByText(/暂无条目/);
    fireEvent.click(screen.getByRole('button', { name: '新增' }));
    fireEvent.change(screen.getByLabelText('条目名'), { target: { value: 'mine' } });
    fireEvent.change(screen.getByLabelText('内容'), { target: { value: 'hello' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    expect(contextSet).toHaveBeenCalled();

    // 主进程先广播自己的写入，再返回结果
    push('r1', [entry('mine')]);
    expect(screen.queryByLabelText('共享上下文有更新')).toBeNull();
    await act(async () => resolveSet({ ok: true }));
    // 不按时间窗口屏蔽：成员马上写入也会提示
    push('r1', [entry('mine'), entry('codex-note')]);
    expect(screen.getByLabelText('共享上下文有更新')).toBeTruthy();
  });

  it('自己的写入失败（名称冲突）时撤销登记，不会吞掉之后的成员写入', async () => {
    const contextSet = vi.fn(async () => ({ ok: false, conflict: entry('dup', 2) }));
    const { push } = setup({ contextSet });
    render(<ContextPanel runId="r1" workspace="/w" />);
    await screen.findByText(/暂无条目/);
    fireEvent.click(screen.getByRole('button', { name: '新增' }));
    fireEvent.change(screen.getByLabelText('条目名'), { target: { value: 'dup' } });
    fireEvent.change(screen.getByLabelText('内容'), { target: { value: 'x' } });
    await act(async () => fireEvent.click(screen.getByRole('button', { name: '保存' })));
    push('r1', [entry('dup', 2)]);
    expect(screen.getByLabelText('共享上下文有更新')).toBeTruthy();
  });

  it('换了对话后旧的提示清空', async () => {
    const { push } = setup();
    const { rerender } = render(<ContextPanel runId="r1" workspace="/w" />);
    await screen.findByText(/暂无条目/);
    push('r1', [entry('a')]);
    expect(screen.getByLabelText('共享上下文有更新')).toBeTruthy();
    rerender(<ContextPanel runId="r2" workspace="/w" />);
    expect(screen.queryByLabelText('共享上下文有更新')).toBeNull();
  });
});

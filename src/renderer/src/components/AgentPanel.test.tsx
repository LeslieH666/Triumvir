import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { McpAddress } from './AgentPanel';
import { maskMcpUrl } from './CopyButton';

const URL_ = 'http://127.0.0.1:47821/mcp/3f9c2a7be1d04c55a8e0b6f1d2c3a4b5';

describe('共享上下文 MCP 地址', () => {
  it('打码：只显示主机:端口，token 替换为圆点', () => {
    expect(maskMcpUrl(URL_)).toBe('127.0.0.1:47821/mcp/••••');
    expect(maskMcpUrl('http://127.0.0.1:47821/mcp/tok/run-1/task-2')).toBe('127.0.0.1:47821/mcp/••••');
    expect(maskMcpUrl('http://127.0.0.1:47821/')).toBe('127.0.0.1:47821');
    expect(maskMcpUrl('')).toBe('');
  });

  it('界面不出现完整 token，复制按钮复制完整地址', async () => {
    const writeText = vi.fn(async () => undefined);
    Object.assign(navigator, { clipboard: { writeText } });
    const { container } = render(<McpAddress url={URL_} />);
    expect(container.textContent).not.toContain('3f9c2a7b');
    expect(container.innerHTML).not.toContain('3f9c2a7b');
    expect(screen.getByText('127.0.0.1:47821/mcp/••••')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '复制完整地址' }));
    expect(writeText).toHaveBeenCalledWith(URL_);
    expect(await screen.findByText('已复制')).toBeTruthy();
  });

  it('未启动时没有复制按钮', () => {
    render(<McpAddress url="" />);
    expect(screen.getByText('未启动')).toBeTruthy();
    expect(screen.queryByRole('button')).toBeNull();
  });
});

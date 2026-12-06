import { useEffect, useRef, useState } from 'react';
import { Button } from '../ui';

/** 复制到剪贴板的小按钮：复制后短暂显示“已复制” */
export function CopyButton({ text, label = '复制', className }: { text: string; label?: string; className?: string }): React.JSX.Element {
  const [state, setState] = useState<'idle' | 'ok' | 'fail'>('idle');
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const copy = (): void => {
    const done = (s: 'ok' | 'fail'): void => {
      setState(s);
      clearTimeout(timer.current);
      timer.current = setTimeout(() => setState('idle'), 1500);
    };
    try {
      void navigator.clipboard.writeText(text).then(
        () => done('ok'),
        () => done('fail'),
      );
    } catch {
      done('fail');
    }
  };
  return (
    <Button size="sm" variant="ghost" icon={state === 'ok' ? 'check' : 'copy'} className={className} disabled={!text} onClick={copy}>
      {state === 'ok' ? '已复制' : state === 'fail' ? '复制失败' : label}
    </Button>
  );
}

/**
 * MCP 地址打码：只显示主机:端口与路径类型，token 段替换为圆点。
 * http://127.0.0.1:47821/mcp/<token>[/...] → 127.0.0.1:47821/mcp/••••
 */
export function maskMcpUrl(url: string): string {
  if (!url) return '';
  try {
    const u = new URL(url);
    const segs = u.pathname.split('/').filter(Boolean);
    const head = segs[0] === 'mcp' ? '/mcp' : segs[0] ? `/${segs[0]}` : '';
    const masked = segs.length > (segs[0] === 'mcp' ? 1 : 0) ? '/••••' : '';
    return `${u.host}${head}${masked}`;
  } catch {
    return url.length > 24 ? `${url.slice(0, 20)}••••` : url;
  }
}

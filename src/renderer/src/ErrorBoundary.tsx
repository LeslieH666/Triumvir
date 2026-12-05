import { Component, type ReactNode } from 'react';
import { Button } from './ui';

/** 渲染出错时显示错误信息，而不是整个窗口白屏 */
export class ErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  state = { error: null as Error | null };

  static getDerivedStateFromError(error: Error): { error: Error } {
    return { error };
  }

  render(): ReactNode {
    const { error } = this.state;
    if (!error) return this.props.children;
    return (
      <div className="crash">
        <h2>界面出错了</h2>
        <pre>{`${error.message}\n\n${error.stack ?? ''}`}</pre>
        <Button variant="primary" onClick={() => this.setState({ error: null })}>
            重试
          </Button>
      </div>
    );
  }
}

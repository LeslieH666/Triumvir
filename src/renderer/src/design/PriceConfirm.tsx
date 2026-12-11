/**
 * 按量付费的价格确认：任何路线走 API 通道时，先重新报价，弹窗列出每条路线的通道、模型和预估美元，
 * 用户确认后才把报价凭据（confirmation.token）作为 generate 的第四个参数提交。
 * 主进程校验凭据（绑定项目、rev、操作、配置），变更 / 过期 / 重复时返回 PRICE_CONFIRMATION_REQUIRED，这里自动重新报价。
 * 只走订阅通道时不弹窗，直接发起（预估里只显示额度提示）。
 */
import { useCallback, useState } from 'react';
import { createPortal } from 'react-dom';
import { AGENT_LABELS } from '@shared/types';
import type { DesignEstimate, DesignOperation, DesignRoute } from '@shared/design/types';
import { Button, Dialog, Pill } from '../ui';
import { designApi } from './api';
import { CHANNEL_LABELS } from './context';
import { PRICE_CONFIRMATION_REQUIRED, flush, generate, getDesignState, setDesignError } from './designStore';

const PROVIDER_LABELS: Record<DesignRoute['provider'], string> = { anthropic: 'Anthropic', openai: 'OpenAI', google: 'Google' };

/** 操作涉及的路线 */
export function opRoutes(op: DesignOperation): DesignRoute[] {
  switch (op.kind) {
    case 'brief':
    case 'video-compose':
      return [];
    case 'diverge':
    case 'refine':
    case 'video-diverge':
    case 'slides-diverge':
    case 'slides-refine':
    case 'brand-diverge':
    case 'cross-review':
      return op.routes;
    case 'image-diverge':
      return op.directions.map((d) => d.route);
    case 'video-render-shot':
      return op.route ? [op.route] : [];
    default:
      return [op.route];
  }
}

export const isPaid = (list: DesignEstimate[]): boolean => list.some((e) => e.route.channel === 'api');

export const totalUsd = (list: DesignEstimate[]): number =>
  list.reduce((s, e) => s + (e.route.channel === 'api' && typeof e.costUsd === 'number' ? e.costUsd : 0), 0);

/** API 路线必须都有 costUsd，且共用同一份报价凭据；否则返回原因 */
export function quoteProblem(list: DesignEstimate[]): string | null {
  const api = list.filter((e) => e.route.channel === 'api');
  if (!api.length) return null;
  if (api.some((e) => typeof e.costUsd !== 'number' || !Number.isFinite(e.costUsd))) return '报价缺少费用，无法确认';
  const tokens = new Set(api.map((e) => e.confirmation?.token));
  if (tokens.size !== 1 || !api[0].confirmation?.token) return '报价缺少确认凭据，无法确认';
  return null;
}

export const usd = (v: number): string => `$${v < 0.01 && v > 0 ? v.toFixed(4) : v.toFixed(v < 1 ? 3 : 2)}`;

interface Pending {
  op: DesignOperation;
  projectId: string;
  list: DesignEstimate[];
  notice?: string;
}

/**
 * 生成入口：start(op) 按需报价并弹窗；dialog 由调用方渲染。
 * 返回的 busy 表示正在报价或提交。
 */
export function useGenerateWithPrice(): { start(op: DesignOperation, expectedRev?: number): Promise<void>; dialog: React.JSX.Element | null; busy: boolean } {
  const [pending, setPending] = useState<Pending | null>(null);
  const [busy, setBusy] = useState(false);

  const quote = useCallback(async (op: DesignOperation, projectId = getDesignState().project?.id, notice?: string): Promise<void> => {
    await flush();
    const p = getDesignState().project;
    if (!p || p.id !== projectId || getDesignState().opening) return setPending(null);
    const r = await designApi().estimate(p.id, op);
    if (getDesignState().project?.id !== projectId || getDesignState().opening) return setPending(null);
    if (!r.ok) {
      setPending(null);
      return setDesignError(`报价失败：${r.error.message}`);
    }
    const problem = quoteProblem(r.value);
    if (problem) {
      setPending(null);
      return setDesignError(problem);
    }
    if (!isPaid(r.value)) {
      // 后端认定全部走订阅：直接发起
      setPending(null);
      await generate(op, undefined, projectId);
      return;
    }
    setPending({ op, projectId: p.id, list: r.value, notice });
  }, []);

  const start = useCallback(
    async (op: DesignOperation, expectedRev?: number): Promise<void> => {
      if (busy) return;
      setBusy(true);
      try {
        if (opRoutes(op).some((r) => r.channel === 'api')) await quote(op);
        else await generate(op, undefined, undefined, expectedRev);
      } catch (err) {
        setDesignError(err instanceof Error ? err.message : String(err));
      } finally {
        setBusy(false);
      }
    },
    [busy, quote],
  );

  const confirm = async (): Promise<void> => {
    if (!pending) return;
    const c = pending.list.find((e) => e.route.channel === 'api')?.confirmation;
    setBusy(true);
    try {
      if (!c || Date.now() >= c.expiresAt) return await quote(pending.op, pending.projectId, '报价已过期，已重新报价，请再次确认');
      const r = await generate(pending.op, c.token, pending.projectId);
      if (!r.ok && r.error.code === PRICE_CONFIRMATION_REQUIRED) return await quote(pending.op, pending.projectId, r.error.message || '报价已失效，已重新报价，请再次确认');
      setPending(null);
    } catch (err) {
      setPending(null);
      setDesignError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  // 挂到 body：操作坞 .dz-gen-wrap 带 transform，会让 position: fixed 的遮罩相对它定位，弹窗底部被裁掉
  const dialog = pending ? createPortal(
    <PriceConfirmDialog list={pending.list} notice={pending.notice} busy={busy} onCancel={() => setPending(null)} onConfirm={() => void confirm()} />,
    document.body,
  ) : null;
  return { start, dialog, busy };
}

export function PriceConfirmDialog({
  list,
  notice,
  busy,
  onCancel,
  onConfirm,
}: {
  list: DesignEstimate[];
  notice?: string;
  busy?: boolean;
  onCancel(): void;
  onConfirm(): void;
}): React.JSX.Element {
  const total = totalUsd(list);
  const expires = list.find((e) => e.confirmation)?.confirmation?.expiresAt;
  return (
    <Dialog
      title="确认按量付费"
      width={500}
      onClose={onCancel}
      footer={
        <>
          {expires && <span className="muted small">当前报价 {new Date(expires).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })} 前有效</span>}
          <span className="dz-spacer" />
          <Button variant="ghost" onClick={onCancel}>
            取消
          </Button>
          <Button variant="primary" disabled={busy} onClick={onConfirm}>
            确认付费并发起（约 {usd(total)}）
          </Button>
        </>
      }
    >
      {notice && <div className="dz-price-notice small">{notice}</div>}
      <p className="muted small dz-price-intro">本次生成将按量计费，费用按实际用量向对应厂商结算（下方金额为估算）。点击确认后才会发起付费调用，每次生成均需单独确认。</p>
      <table className="dz-price-table">
        <thead>
          <tr>
            <th>成员</th>
            <th>服务商与通道</th>
            <th>模型</th>
            <th className="num">预估费用</th>
          </tr>
        </thead>
        <tbody>
          {list.map((e, i) => (
            <tr key={i} className={e.route.channel === 'api' ? 'is-paid' : ''}>
              <td>{AGENT_LABELS[e.route.agent]}</td>
              <td>
                <Pill tone={e.route.channel === 'api' ? 'warn' : 'neutral'}>
                  {PROVIDER_LABELS[e.route.provider]} · {CHANNEL_LABELS[e.route.channel]}
                </Pill>
              </td>
              <td className="dz-price-model">{e.route.model || '默认模型'}</td>
              <td className="num">{e.route.channel === 'api' ? usd(e.costUsd ?? 0) : (e.quotaHint ?? '订阅额度')}</td>
            </tr>
          ))}
        </tbody>
        <tfoot>
          <tr>
            <td colSpan={3}>本次预计花费（API 合计）</td>
            <td className="num">{usd(total)}</td>
          </tr>
        </tfoot>
      </table>
    </Dialog>
  );
}

/**
 * 设置 → 图片 API：OpenAI 图像 API 与 Gemini API 的模型和 API Key。
 * 主进程用 safeStorage 加密保存；读接口只返回 model 和 hasApiKey，这里从不回显密钥明文，
 * 输入框只用于填写新密钥，保存后立即清空。
 */
import { useEffect, useState } from 'react';
import type { ImageApiConfig, ImageApiProvider } from '@shared/design/types';
import { Banner, Button, Pill, Section } from '../ui';
import { designApi, IMAGE_API_CONFIG_CHANGED } from './api';

const PROVIDERS: { id: ImageApiProvider; label: string; hint: string; placeholder: string }[] = [
  { id: 'openai', label: 'OpenAI 图像 API', hint: '用于图片生成与局部重绘（支持原生 mask）；支持模型：gpt-image-2.6-flare、gpt-image-2.6-sunburst', placeholder: '如 gpt-image-2.6-flare' },
  { id: 'google', label: 'Gemini API', hint: '用于图片生成与局部重绘（支持模型：gemini-nano-banana-2.1），同时用于 AI 视频镜头生成（AI 视频只能走 API 按量付费，模型 gemini-omni-1.2-flash，每次渲染前均需确认报价）', placeholder: '如 gemini-nano-banana-2.1' },
];

function ProviderRow({
  meta,
  config,
  onSaved,
}: {
  meta: (typeof PROVIDERS)[number];
  config?: ImageApiConfig;
  onSaved(c: ImageApiConfig): void;
}): React.JSX.Element {
  const [model, setModel] = useState(config?.model ?? '');
  const [key, setKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => setModel(config?.model ?? ''), [config?.model]);

  const save = async (apiKey: string | null | undefined): Promise<void> => {
    if (!model.trim()) return setError('请填写模型名称');
    setBusy(true);
    setError(null);
    try {
      const input = { provider: meta.id, model: model.trim(), ...(apiKey !== undefined ? { apiKey } : {}) };
      const r = await designApi().setImageApiConfig(input);
      if (!r.ok) return setError(r.error.message);
      setKey('');
      onSaved(r.value);
      window.dispatchEvent(new Event(IMAGE_API_CONFIG_CHANGED));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const configured = !!config?.hasApiKey;
  return (
    <Section
      title={
        <span className="dz-api-title">
          {meta.label}
          <Pill tone={configured ? 'ok' : 'neutral'}>{configured ? '已配置密钥' : '未配置'}</Pill>
        </span>
      }
    >
      <div className="muted small">{meta.hint}</div>
      <label className="ui-field">
        <span className="ui-field-label">模型</span>
        <input aria-label={`${meta.label} 模型`} value={model} placeholder={meta.placeholder} onChange={(e) => setModel(e.target.value)} />
      </label>
      <label className="ui-field">
        <span className="ui-field-label">API Key</span>
        <input
          type="password"
          autoComplete="off"
          spellCheck={false}
          aria-label={`${meta.label} API Key`}
          value={key}
          placeholder={configured ? '已保存（不显示）；填写新密钥可替换' : '粘贴 API Key'}
          onChange={(e) => setKey(e.target.value)}
        />
        <span className="ui-field-hint">密钥由系统密钥库加密保存在本机，仅在调用对应 API 时使用，不会回显。</span>
      </label>
      {error && <div className="dz-gen-error small">{error}</div>}
      <div className="dz-api-actions">
        <Button size="sm" variant="primary" disabled={busy} onClick={() => void save(key.trim() ? key.trim() : undefined)}>
          保存
        </Button>
        {configured && (
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => void save(null)}>
            清除密钥
          </Button>
        )}
      </div>
    </Section>
  );
}

export function ImageApiPanel(): React.JSX.Element {
  const [configs, setConfigs] = useState<ImageApiConfig[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    void designApi()
      .listImageApiConfigs()
      .then((r) => {
        if (!alive) return;
        if (r.ok) setConfigs(r.value);
        else {
          setError(r.error.message);
          setConfigs([]);
        }
      })
      .catch((e: unknown) => {
        if (!alive) return;
        setError(e instanceof Error ? e.message : String(e));
        setConfigs([]);
      });
    return () => {
      alive = false;
    };
  }, []);

  if (configs === null) return <div className="muted small">加载中…</div>;
  return (
    <>
      <p className="muted small dz-api-intro">
        设计中的图片默认走各家订阅通道（Codex、Antigravity），也可配置下方 API 按量付费；AI 视频只能走 Gemini API 按量付费。所有 API 调用前都会弹窗确认服务商、模型与预估费用，经你确认后才会扣费发起。
      </p>
      {error && <Banner tone="warn">{error}</Banner>}
      {PROVIDERS.map((p) => (
        <ProviderRow
          key={p.id}
          meta={p}
          config={configs.find((c) => c.provider === p.id)}
          onSaved={(c) => setConfigs((cur) => [...(cur ?? []).filter((x) => x.provider !== c.provider), c])}
        />
      ))}
    </>
  );
}

import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentEvent } from '@shared/types';
import { AntigravityAdapter, clearDiscoveryCache } from './antigravity';

vi.mock('node:fs', async (load) => ({
  ...await load<typeof import('node:fs')>(),
  readdirSync: () => ['hub_12345.json'],
  statSync: () => ({ mtimeMs: 1 }),
  readFileSync: () => JSON.stringify({ httpPort: 12345, csrfToken: 'test' }),
}));

vi.mock('node:timers/promises', () => ({ setTimeout: async () => undefined }));

const parentId = 'parent';
const childId = 'child';
const done = 'CORTEX_STEP_STATUS_DONE';
const step = (type: string, fields: Record<string, unknown> = {}) => ({
  type: `CORTEX_STEP_TYPE_${type}`, status: done, ...fields,
});
const invoke = (typeName: string) => step('INVOKE_SUBAGENT', {
  invokeSubagent: { subagents: [{ typeName }], results: [{ conversationId: childId }] },
});
const reply = (response: string) => step('PLANNER_RESPONSE', { plannerResponse: { response } });
const imagePath = resolve('images', 'blue circle.jpg');
const artifact = { uri: pathToFileURL(imagePath).href, mimeType: 'image/jpeg' };

function mockConversation(typeName: string | undefined, imageStep: ReturnType<typeof step> | undefined, options?: {
  child?: 'missing' | 'empty' | 'error' | 'running';
  wakeAt?: number;
  tick?: () => void;
}) {
  let parentPolls = 0;
  let childPolls = 0;
  const fetch = vi.fn(async (url: string, request: RequestInit) => {
    const { conversationId, cascadeId } = JSON.parse(String(request.body));
    const method = url.split('/').at(-1);
    if (method === 'GetCascadeModelConfigData') return Response.json({});
    if (method === 'CreateConversation') return Response.json({ conversation: { id: parentId } });
    if (method === 'GetConversation') {
      if (conversationId === parentId) options?.tick?.();
      const running = conversationId === parentId ? [1, options?.wakeAt].includes(++parentPolls)
        : ++childPolls === 1 || options?.child === 'running';
      if (parentPolls > 16) throw new Error('轮询超出预期');
      if (conversationId === childId && options?.child === 'missing') return new Response('', { status: 404 });
      if (conversationId === childId && options?.child === 'error') return new Response('', { status: 500 });
      return Response.json({ state: { runState: running ? 'RUN_STATE_RUNNING' : 'RUN_STATE_IDLE' } });
    }
    if (method === 'GetCascadeTrajectorySteps') {
      if (cascadeId === childId) return Response.json({
        steps: options?.child === 'empty' ? [] : [step('SYSTEM_MESSAGE'), ...(imageStep ? [imageStep] : [])],
      });
      const steps = [step('USER_INPUT')];
      if (typeName) {
        // 派发步骤只在父会话变空闲后的最后一次补读可见。
        if (parentPolls >= 2) steps.push(invoke(typeName), reply('等待子会话'));
        if (childPolls >= 2 && (!options?.wakeAt || parentPolls > options.wakeAt)) steps.push(reply('已处理生图任务'));
      } else {
        steps.push(reply('普通回复'));
      }
      return Response.json({ steps });
    }
    if (method === 'CancelCascadeInvocation') return Response.json({});
    throw new Error(`意外的 RPC ${method}`);
  });
  vi.stubGlobal('fetch', fetch);
  return { fetch, count: () => ({ parentPolls, childPolls }) };
}

async function collect(designImage?: { referencePaths: string[] }): Promise<AgentEvent[]> {
  const events: AgentEvent[] = [];
  for await (const event of new AntigravityAdapter().run(
    { prompt: '测试', cwd: process.cwd() },
    { mcpUrl: '', signal: new AbortController().signal, designImage },
  )) events.push(event);
  return events;
}

beforeEach(() => clearDiscoveryCache());
afterEach(() => vi.unstubAllGlobals());

describe('Antigravity 生图子会话', () => {
  it('父会话短暂空闲时继续等待，并在最终事件中返回子会话图片路径', async () => {
    const { count } = mockConversation('image-generator', step('GENERATE_IMAGE', {
      generateImage: { modelName: 'gemini-3.1-flash-image', generatedMedia: artifact },
    }));
    const events = await collect();
    expect(count()).toEqual({ parentPolls: 5, childPolls: 2 });
    expect(events.filter((event) => event.kind === 'text').map((event) => event.text))
      .toEqual(['等待子会话', '已处理生图任务']);
    expect(events.at(-1)).toEqual({
      kind: 'done', output: '已处理生图任务', sessionId: parentId,
      media: [{ kind: 'image', path: imagePath, model: 'gemini-3.1-flash-image', ...artifact }],
    });
  });

  it('子会话生图失败时保留父会话最终回复', async () => {
    mockConversation('image-generator', step('GENERATE_IMAGE', { status: 'CORTEX_STEP_STATUS_ERROR' }));
    expect((await collect()).at(-1)).toEqual({ kind: 'done', output: '已处理生图任务', sessionId: parentId });
  });

  it('仅设计生图会话把真实子会话格式的 HTTP 503 传给调用方', async () => {
    mockConversation('image-generator', step('GENERATE_IMAGE', {
      status: 'CORTEX_STEP_STATUS_ERROR',
      error: { shortError: 'image failed to generate: transport error (Unavailable, HTTP 503): No capacity available' },
    }));
    await expect(collect({ referencePaths: [] })).rejects.toThrow('Antigravity 生图服务返回 503');
  });

  it('子会话完成后等待慢唤醒，父会话再次运行再空闲时返回最终回复', async () => {
    const { count } = mockConversation('image-generator', step('GENERATE_IMAGE', {
      generateImage: { generatedMedia: artifact },
    }), { wakeAt: 5 });
    const events = await collect();
    expect(events.at(-1)).toMatchObject({ kind: 'done', output: '已处理生图任务', media: [{ path: imagePath }] });
    expect(count()).toEqual({ parentPolls: 6, childPolls: 2 });
  });

  it.each(['missing', 'empty', 'error'] as const)('子会话 %s 时普通对话有界回退，仍返回父会话回复', async (child) => {
    const { count } = mockConversation('image-generator', undefined, { child });
    const events = await collect();
    expect(events.at(-1)).toMatchObject({ kind: 'done', sessionId: parentId });
    expect(events.at(-1)).not.toHaveProperty('media');
    expect(count().childPolls).toBe(child === 'missing' ? 1 : child === 'empty' ? 6 : 5);
  });

  it('子会话一直运行时普通对话只附加 30 秒等待', async () => {
    let now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const { count } = mockConversation('image-generator', undefined, { child: 'running', tick: () => { now += 3000; } });
      expect((await collect()).at(-1)).toMatchObject({ kind: 'done', sessionId: parentId });
      expect(count()).toEqual({ parentPolls: 12, childPolls: 10 });
    } finally {
      clock.mockRestore();
    }
  });

  it('专用生图遇到失效的子会话时立即报错', async () => {
    const { count } = mockConversation('image-generator', undefined, { child: 'missing' });
    await expect(collect({ referencePaths: [] })).rejects.toThrow('生图子会话不可用');
    expect(count().childPolls).toBe(1);
  });

  it.each([undefined, 'explorer'])('对 %s 的对话保持原有完成条件', async (typeName) => {
    const { count } = mockConversation(typeName, undefined);
    const events = await collect();
    expect(count()).toEqual({ parentPolls: 2, childPolls: 0 });
    expect(events.at(-1)).toEqual({ kind: 'done', output: typeName ? '等待子会话' : '普通回复', sessionId: parentId });
  });
});

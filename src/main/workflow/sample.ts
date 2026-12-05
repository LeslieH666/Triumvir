import type { Workflow } from '@shared/types';

/** 首次启动时展示的示例流程：Claude 规划 → 人工确认 → Codex/Antigravity 并行实现 → Claude 评审 */
export function sampleWorkflow(workspace: string): Workflow {
  return {
    id: 'sample',
    name: '示例：规划 → 并行实现 → 评审',
    workspace,
    nodes: [
      {
        id: 'plan',
        type: 'agent',
        position: { x: 0, y: 160 },
        data: {
          title: '方案规划',
          agent: 'claude',
          prompt: [
            '需求（共享上下文 key "requirement"）：',
            '{{context.requirement}}',
            '',
            '请产出实现方案：模块划分、接口约定、前后端分工。',
            '把接口约定用 context_write 写入共享上下文 key "api-contract"。不要写代码。',
          ].join('\n'),
        },
      },
      { id: 'review-plan', type: 'human', position: { x: 300, y: 160 }, data: { title: '确认方案' } },
      {
        id: 'backend',
        type: 'agent',
        position: { x: 600, y: 40 },
        data: { title: '后端实现', agent: 'codex', prompt: '用 context_read 读取共享上下文 key "api-contract"，按约定实现后端部分，并补充测试。' },
      },
      {
        id: 'frontend',
        type: 'agent',
        position: { x: 600, y: 280 },
        data: { title: '前端实现', agent: 'antigravity', prompt: '用 context_read 读取共享上下文 key "api-contract"，按约定实现前端部分。' },
      },
      {
        id: 'review',
        type: 'agent',
        position: { x: 900, y: 160 },
        data: { title: '代码评审', agent: 'claude', prompt: '用 context_read 读取共享上下文 key "api-contract"，评审前后端实现是否符合约定，列出问题并直接修复小问题。' },
      },
    ],
    edges: [
      { id: 'e1', source: 'plan', target: 'review-plan' },
      { id: 'e2', source: 'review-plan', target: 'backend' },
      { id: 'e3', source: 'review-plan', target: 'frontend' },
      { id: 'e4', source: 'backend', target: 'review' },
      { id: 'e5', source: 'frontend', target: 'review' },
    ],
  };
}

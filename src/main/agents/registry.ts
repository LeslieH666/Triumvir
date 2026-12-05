import type { AgentId } from '@shared/types';
import { AntigravityAdapter } from './antigravity';
import { ClaudeAdapter } from './claude';
import { CodexAdapter } from './codex';
import type { AgentAdapter } from './types';

export const adapters: Record<AgentId, AgentAdapter> = {
  claude: new ClaudeAdapter(),
  codex: new CodexAdapter(),
  antigravity: new AntigravityAdapter(),
};

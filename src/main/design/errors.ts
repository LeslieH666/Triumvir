import type { DesignError, DesignResult } from '@shared/design/types';
import { DesignPatchError } from '@shared/design/patch';

import { CodexDesignError } from '../agents/codex-diagnostic';

export class DesignFailure extends Error implements DesignError {
  constructor(readonly code: string, message: string, readonly retryable = false) {
    super(message);
  }
}

export function designError(error: unknown): DesignError {
  if (error instanceof DesignFailure) {
    return { code: error.code, message: error.message, retryable: error.retryable };
  }
  if (error instanceof DesignPatchError) {
    return { code: 'INVALID_PATCH', message: error.message, retryable: false };
  }
  return { code: 'IO_ERROR', message: '设计文件读取或写入失败，请检查存储目录和权限', retryable: true };
}

export async function designResult<T>(run: () => T | Promise<T>): Promise<DesignResult<T>> {
  try {
    return { ok: true, value: await run() };
  } catch (error) {
    return { ok: false, error: designError(error) };
  }
}

export function designAgentFailure(error: unknown, fallback: string): DesignFailure {
  if (error instanceof DesignFailure) return error;
  return new DesignFailure('AGENT_FAILED', error instanceof CodexDesignError ? error.message : fallback, true);
}

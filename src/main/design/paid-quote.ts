import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { DesignEstimate, DesignProject } from '@shared/design/types';
import { DesignFailure } from './errors';

type Price = { estimate: DesignEstimate; credentialVersion?: string };
type Quote = Pick<DesignProject, 'id' | 'rev'> & { operationHash: string; prices: Price[]; expiresAt: number };

export function sourceHash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export class PaidQuotes {
  private readonly quotes = new Map<string, Quote>();

  constructor(private readonly medium: '图片' | '视频') {}

  required(): DesignFailure {
    return new DesignFailure('PRICE_CONFIRMATION_REQUIRED', `请重新估算并确认本次${this.medium}生成费用`, true);
  }

  issue(project: DesignProject, operation: unknown, prices: Price[]): { token: string; expiresAt: number } {
    const now = Date.now();
    for (const [token, quote] of this.quotes) if (quote.expiresAt <= now) this.quotes.delete(token);
    if (this.quotes.size >= 256) this.quotes.delete(this.quotes.keys().next().value!);
    const token = randomUUID();
    const expiresAt = now + 5 * 60_000;
    this.quotes.set(token, { id: project.id, rev: project.rev, operationHash: sourceHash(operation), prices, expiresAt });
    return { token, expiresAt };
  }

  consume<T>(project: DesignProject, operation: unknown, baseRev: number, token: unknown,
    prepare: () => { work: T; prices: Price[] },
  ): { work: T; expiresAt: number } {
    const quote = typeof token === 'string' ? this.quotes.get(token) : undefined;
    if (!quote || quote.id !== project.id || quote.rev !== baseRev || quote.rev !== project.rev ||
        Date.now() >= quote.expiresAt || quote.operationHash !== sourceHash(operation)) throw this.required();
    let prepared: ReturnType<typeof prepare>;
    try {
      prepared = prepare();
    } catch (error) {
      if (error instanceof DesignFailure && ['API_KEY_REQUIRED', 'UNSUPPORTED_MODEL', 'KEY_STORAGE_UNAVAILABLE'].includes(error.code)) {
        throw this.required();
      }
      throw error;
    }
    if (!isDeepStrictEqual(quote.prices, prepared.prices)) throw this.required();
    this.quotes.delete(token as string);
    return { work: prepared.work, expiresAt: quote.expiresAt };
  }
}

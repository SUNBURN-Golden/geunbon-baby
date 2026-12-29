import { CODEX_MODEL } from '../../../shared/deal-price-evidence';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { DeepSeekClient, DeepSeekUsage } from './types';
// Retain typed failures for pending backoff recovery and injected clients.
export class DeepSeekHttpError extends Error {
  readonly reason: string;
  constructor(readonly status: number) {
    const reason = status === 402 ? 'deepseek_insufficient_balance' : status === 429 ? 'deepseek_rate_limited' : 'deepseek_http_failed';
    super(reason);
    this.reason = reason;
  }
}
export function usageFrom(data: { usage?: Partial<DeepSeekUsage> }): DeepSeekUsage {
  const valid = (n: unknown): number | null => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 ? n : null;
  const u = data.usage ?? {};
  const prompt = valid(u.prompt_tokens), completion = valid(u.completion_tokens), reported = valid(u.total_tokens);
  const derived = prompt !== null && completion !== null ? valid(prompt + completion) : null;
  let hit = valid(u.prompt_cache_hit_tokens), miss = valid(u.prompt_cache_miss_tokens);
  if (prompt === null || hit === null || miss === null || hit + miss !== prompt) hit = miss = null;
  return { prompt_cache_hit_tokens: hit, prompt_cache_miss_tokens: miss, prompt_tokens: prompt, completion_tokens: completion, total_tokens: reported ?? derived, total_source: reported !== null ? u.total_source === 'derived' && derived === reported ? 'derived' : 'reported' : derived !== null ? 'derived' : 'unknown' };
}
export function fixtureClient(path = join(process.cwd(), 'tests/fixtures/deepseek-web/mock-completion.json')): DeepSeekClient {
  return {
    async complete() {
      const body = JSON.parse(await readFile(path, 'utf8')) as { content: string; usage?: DeepSeekUsage; model?: string };
      return { content: body.content, usage: usageFrom(body), model: body.model ?? CODEX_MODEL };
    },
  };
}

export async function readCompletion(response: Response, model: string) {
  const raw: unknown = await response.json().catch(() => null);
  const data = raw && typeof raw === 'object' ? raw as {
    choices?: { message?: { content?: string }; finish_reason?: string }[];
    usage?: DeepSeekUsage; model?: string;
  } : {};
  const choice = data.choices?.[0];
  return {
    content: typeof choice?.message?.content === 'string' ? choice.message.content : '',
    usage: usageFrom(data), model: typeof data.model === 'string' ? data.model : model,
    finish_reason: choice?.finish_reason ?? null,
  };
}

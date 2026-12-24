import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { appendFile } from 'node:fs/promises';
import { verdictStatus } from './stages';
import type { Command, Result } from './types';

export const DEEPSEEK_BYTES = 180_000;
const model = 'deepseek-flash';
const expected = 'DeepSeek-V4.1-Flash-1214';
const reserve = 0.33;
// Anchor the email local part to avoid quadratic scans of long unbroken lines.
const sensitive = /bearer\s+\S+|(?:api[_-]?key|password|secret|access[_-]?token)\s*[:=]|-----BEGIN [A-Z ]*PRIVATE KEY|\b(?:ghp_|github_pat_|sk-)[\w-]{12,}|\b\d{6}-?[1-4]\d{6}\b|\b01[016789][- ]?\d{3,4}[- ]?\d{4}\b|(?<![\w.+-])[\w.+-]+@[\w.-]+\.[a-z]{2,}/i;

interface Budget {
  month: string;
  spent_usd: number;
  reserved: Record<string, number>;
  blocked_402: boolean;
  unverified_calls: number;
}

const usd = (value: number) => Number.isFinite(value) && value >= 0;

// The daemon holds the queue flock. Keep each file transaction synchronous so
// concurrent calls in this process cannot lose reservations across an await.
function budget(path: string, update: (state: Budget) => void) {
  const month = new Date(Date.now() + 9 * 3600000).toISOString().slice(0, 7); // KST
  let state: Budget;
  try {
    state = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    state = { month, spent_usd: 0, reserved: {}, blocked_402: false, unverified_calls: 0 };
  }
  if (typeof state.month !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(state.month) || state.month > month ||
      !usd(state.spent_usd) || typeof state.blocked_402 !== 'boolean' ||
      !Number.isSafeInteger(state.unverified_calls) || state.unverified_calls < 0 ||
      !state.reserved || typeof state.reserved !== 'object' || Array.isArray(state.reserved) ||
      Object.values(state.reserved).some(value => value !== reserve)) throw new Error('Invalid budget');
  if (state.month !== month) {
    state.month = month;
    state.spent_usd = 0;
    state.unverified_calls = 0;
    // Carry outstanding reservations and the persistent balance block forward.
  }
  update(state);
  const temp = path + '.' + randomUUID();
  try {
    writeFileSync(temp, JSON.stringify(state) + '\n', { flag: 'wx', mode: 0o600 });
    renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
}

function charge(usage?: Record<string, number>): number | undefined {
  if (!usage) return;
  const { prompt_tokens: pi, completion_tokens: co, total_tokens: total } = usage;
  if (!Number.isInteger(pi) || pi < 1 || pi > 1048576 ||
      !Number.isInteger(co) || co < 1 || co > 8192 || total !== pi + co) return;
  if ('prompt_cache_hit_tokens' in usage || 'prompt_cache_miss_tokens' in usage) {
    const { prompt_cache_hit_tokens: hit, prompt_cache_miss_tokens: miss } = usage;
    if (!Number.isInteger(hit) || !Number.isInteger(miss) || hit < 0 || miss < 0 || hit + miss !== pi) return;
  }
  if ('cost_usd' in usage && !usd(usage.cost_usd)) return;
  // Peak prices on 2026-12-17, treating the entire prompt as uncached.
  return Math.max(usage.cost_usd ?? 0, Math.ceil((3 * pi + 12 * co) / 10) / 1e6);
}

async function readResponse(response: Response) {
  const reader = response.body?.getReader();
  if (!reader) throw new Error('Missing body');
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let body = '';
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > 2 * 1024 * 1024) {
      void reader.cancel().catch(() => {});
      throw new Error('Oversized body');
    }
    body += decoder.decode(value, { stream: true });
  }
  return JSON.parse(body + decoder.decode());
}

export async function runDeepSeek({ prompt, readOnly, phase = 'original' }: NonNullable<Command['deepseekReview']>,
  log: string, scrub: (text: string) => string, shutdown: AbortSignal): Promise<Result> {
  const bytes = Buffer.byteLength(prompt);
  let version = 'unchecked', termination = 'unchecked', answerBytes = 0;
  // Only fixed diagnostics go to the log. Never include response bodies or fetch errors.
  async function finish(status: string, answer = ''): Promise<Result> {
    const output = scrub(`DeepSeek review: ${status} phase=${phase} input_bytes=${bytes} output_bytes=${answerBytes} model=${version} finish=${termination} verdict=${answer ? verdictStatus(answer) : 'unchecked'}\n`);
    await appendFile(log, output, { mode: 0o600 });
    // Only a rate limit contributes to an all-providers quota pause.
    return { code: answer ? 0 : 1, output, answer, stderr: status === 'HTTP 429' ? status : '' };
  }
  if (!readOnly) return finish('not_read_only');
  if (bytes > DEEPSEEK_BYTES) return finish('prompt_too_large');
  if (sensitive.test(prompt)) return finish('sensitive_input');
  const key = process.env.DEEPSEEK_API_KEY;
  if (!key || !/^[A-Za-z0-9._~-]{1,512}$/.test(key)) return finish('invalid credentials');
  if (prompt.includes(key)) return finish('sensitive_input');
  const path = process.env.DEV_DAEMON_DEEPSEEK_BUDGET ?? join(process.env.DEV_DAEMON_QUEUE ?? '/workspace/agamajung/dev-queue', 'deepseek_budget.json');
  const id = randomUUID();
  try {
    budget(path, state => {
      const pending = Object.keys(state.reserved).length;
      if (state.blocked_402 || state.spent_usd + (pending + 1) * reserve > 20) throw new Error('Budget blocked');
      state.reserved[id] = reserve;
    });
  } catch {
    return finish('budget unavailable or blocked');
  }

  let cost: number | undefined;
  let status = 'request failed', answer = '', blocked = false;
  try {
    const response = await fetch('https://api.deepseek.com/chat/completions', {
      method: 'POST', redirect: 'error', signal: AbortSignal.any([shutdown, AbortSignal.timeout(120000)]),
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, messages: [{ role: 'user', content: prompt }], max_tokens: 8192,
        reasoning_effort: 'high', thinking: { type: 'enabled' }, stream: false }),
    });
    if (response.status !== 200) {
      blocked = response.status === 402;
      status = `HTTP ${response.status}`;
      void response.body?.cancel().catch(() => {});
    } else {
      const data = await readResponse(response);
      cost = charge(data.usage);
      const choice = Array.isArray(data.choices) && data.choices.length === 1 && data.choices[0];
      const message = choice?.message;
      answerBytes = typeof message?.content === 'string' ? Buffer.byteLength(message.content) : 0;
      termination = choice?.finish_reason === 'stop' ? 'stop' : choice?.finish_reason === 'length' ? 'length' : 'invalid_answer';
      version = data.model === model && !('model_version' in data) ? 'alias_only' : 'version_verified';
      if (![expected, model].includes(data.model) || ('model_version' in data && data.model_version !== expected)) {
        version = status = 'version_mismatch';
      } else if (choice?.finish_reason !== 'stop' || message?.role !== 'assistant' ||
          message.function_call != null || message.tool_calls != null || typeof message.content !== 'string' || !message.content.trim()) {
        status = 'invalid_answer';
      } else {
        answer = scrub(message.content.split(key).join('[REDACTED]'));
        status = 'ok';
      }
    }
  } catch {
    status = 'request or response failed';
  }
  try {
    budget(path, state => {
      if (state.reserved[id] !== reserve) throw new Error('Missing reservation');
      delete state.reserved[id];
      state.blocked_402 ||= blocked;
      state.spent_usd += cost ?? reserve;
      if (cost === undefined) state.unverified_calls++;
    });
  } catch {
    return finish('settlement failed');
  }
  return finish(status, answer);
}

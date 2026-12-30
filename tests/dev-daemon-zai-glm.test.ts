import { scope, approve } from './helpers/daemon-review';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { fallback } from '../tools/dev-daemon/fallback';
import config from '../tools/dev-daemon/models.json';
import { modelCommand, ProcessRunner } from '../tools/dev-daemon/runner';
import { verdict } from '../tools/dev-daemon/stages';
import type { Command, ModelsConfig, ReviewProgress } from '../tools/dev-daemon/types';

const models = config as ModelsConfig;
const key = 'fake-zai-key.123';
const message = {
  role: 'assistant',
  reasoning_content: 'Private reasoning\nVERDICT: CHANGES',
  content: approve,
};
const choice = { finish_reason: 'stop', message };
const data = { model: 'glm-5.3', choices: [choice] };
const request = vi.fn<typeof fetch>();
let dir: string, log: string;
const run = (prompt = 'Review this patch', readOnly = true) => new ProcessRunner().execute(
  modelCommand(models, { model: 'glm-review' }, prompt, dir, log, readOnly));

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'dev-daemon-zai-'));
  log = join(dir, 'command.log');
  vi.stubEnv('ZAI_CODING_PLAN_API_KEY', key);
  vi.stubGlobal('fetch', request.mockReset().mockImplementation(async () => Response.json(data)));
});

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await rm(dir, { recursive: true, force: true });
});

it('posts to the Coding Plan endpoint and takes the verdict only from assistant content', async () => {
  const result = await run();
  expect(result).toMatchObject({ code: 0, answer: message.content, stderr: '' });
  expect(verdict(result.answer)).toBe('APPROVE');
  expect(request).toHaveBeenCalledTimes(1);
  expect(request).toHaveBeenCalledWith('https://api.z.ai/api/coding/paas/v4/chat/completions', {
    method: 'POST', redirect: 'error', signal: expect.any(AbortSignal),
    headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
    body: expect.any(String),
  });
  expect(JSON.parse(String(request.mock.calls[0][1]?.body))).toEqual({
    model: 'glm-5.3', messages: [{ role: 'user', content: 'Review this patch' }],
    max_tokens: 8192, stream: false,
  });
  const diagnostics = await readFile(log, 'utf8');
  expect(diagnostics).toBe(result.output);
  expect(diagnostics).toContain('model=glm-5.3 finish=stop verdict=valid');
  expect(diagnostics).not.toMatch(/Review this patch|Private reasoning|VERDICT:|Review complete|Bearer|fake-zai-key/);
});

it('accepts exactly 180,000 UTF-8 bytes', async () => {
  expect(await run('한'.repeat(60_000))).toMatchObject({ code: 0, output: expect.stringContaining('input_bytes=180000 ') });
});

it.each([
  { reason: 'not_read_only', prompt: 'build', readOnly: false },
  { reason: 'prompt_too_large', prompt: '한'.repeat(60_000) + 'x' },
  { reason: 'sensitive_input', prompt: 'Bearer unrelated-token' },
  { reason: 'sensitive_input', prompt: 'Review ' + key },
])('blocks $reason before sending a request ($#)', async ({ reason, prompt, readOnly }) => {
  expect(await run(prompt, readOnly)).toMatchObject({ code: 1, answer: '', output: expect.stringContaining(reason) });
  expect(request).not.toHaveBeenCalled();
  expect(await readFile(log, 'utf8')).not.toContain(key);
});

it.each([undefined, '', 'bad key', 'bad\nkey', 'x'.repeat(513)])('rejects missing or invalid credentials (%#)', async value => {
  vi.stubEnv('ZAI_CODING_PLAN_API_KEY', value);
  expect(await run()).toMatchObject({ code: 1, answer: '', output: expect.stringContaining('invalid credentials') });
  expect(request).not.toHaveBeenCalled();
});

it.each([[429, 'HTTP 429'], [500, '']] as const)('reports HTTP %i and flags only rate limits on stderr', async (status, stderr) => {
  request.mockResolvedValueOnce(new Response('private error body', { status }));
  expect(await run()).toMatchObject({ code: 1, answer: '', stderr, output: expect.stringContaining('HTTP ' + status) });
  expect(request).toHaveBeenCalledTimes(1);
  expect(await readFile(log, 'utf8')).not.toContain('private error body');
});

it.each([
  { ...choice, message: { ...message, content: ' ' } },
  { ...choice, message: { ...message, content: null } },
  { ...choice, message: { ...message, role: 'user' } },
  { ...choice, message: { ...message, tool_calls: [{}] } },
  { ...choice, message: { ...message, function_call: {} } },
  { ...choice, finish_reason: 'length' },
  { ...choice, finish_reason: 'content_filter' },
])('rejects invalid or unfinished answers ($#)', async invalid => {
  request.mockResolvedValueOnce(Response.json({ ...data, choices: [invalid] }));
  expect(await run()).toMatchObject({ code: 1, answer: '', output: expect.stringContaining('invalid_answer') });
});

it('uses the evidence for GLM after Codex fails and records approval without calling DeepSeek', async () => {
  const evidence = { prompt: 'Complete review evidence', complete: true };
  const progress: ReviewProgress = { key: 'test', cycle: 0, attempts: [] };
  const execute = vi.fn(async (cmd: Command) => {
    if (cmd.zaiReview) return new ProcessRunner().execute(cmd);
    return { code: 1, answer: '', output: '', stderr: 'permission denied' };
  });
  const result = await fallback({
    config: models, choices: [{ model: 'astra63', effort: 'medium' }, { model: 'glm-review' }], prompt: 'Generic prompt', cwd: dir,
    logPath: () => log, readOnly: true, execute, review: { scope, evidence, progress, save: async () => {} },
  });
  expect(execute.mock.calls.map(([cmd]) => cmd.bin)).toEqual(['codex', 'zai-api']);
  expect(execute.mock.calls[0][0].input).toEqual({ transport: 'stdin', text: 'Generic prompt' });
  expect(JSON.parse(String(request.mock.calls[0][1]?.body)).messages).toEqual([{ role: 'user', content: evidence.prompt }]);
  expect(result).toEqual({ kind: 'success', decision: 'APPROVE', answer: message.content, answerSource: 'api-message' });
  expect(progress.attempts[1].original).toMatchObject({
    status: 'completed', answerSource: 'api-message', outcome: 'APPROVE', result: { answer: message.content },
  });
});

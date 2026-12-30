import { scope, approve, changes } from './helpers/daemon-review';
import { tmpdir } from 'node:os';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import config from '../tools/dev-daemon/models.json';
import { fallback } from '../tools/dev-daemon/fallback';
import { modelCommand, ProcessRunner } from '../tools/dev-daemon/runner';
import { verdict } from '../tools/dev-daemon/stages';
import type { Command, ModelsConfig } from '../tools/dev-daemon/types';

const models = config as ModelsConfig;
const key = 'fake-test-key';
const version = 'DeepSeek-V4.1-Flash-1214';
const message = { role: 'assistant', content: approve };
const choice = { finish_reason: 'stop', message };
const usage = { prompt_tokens: 11, completion_tokens: 2, total_tokens: 13 };
const data = { model: 'deepseek-flash', choices: [choice], usage };
const request = vi.fn<typeof fetch>();
let dir: string, path: string, log: string;
const budget = async () => JSON.parse(await readFile(path, 'utf8'));
const run = (prompt = 'review', readOnly = true) => new ProcessRunner().execute(
  modelCommand(models, { model: 'deepseek-flash' }, prompt, dir, log, readOnly));

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'dev-daemon-deepseek-'));
  path = join(dir, 'budget.json');
  log = join(dir, 'command.log');
  vi.stubEnv('DEV_DAEMON_DEEPSEEK_BUDGET', path);
  vi.stubEnv('DEEPSEEK_API_KEY', key);
  vi.stubGlobal('fetch', request.mockReset().mockImplementation(async () => Response.json(data)));
});
afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await rm(dir, { recursive: true, force: true });
});

it('reserves before POST, accepts alias_only, and settles at the rounded peak bound', async () => {
  let pending: { reserved: Record<string, number> } | undefined;
  request.mockImplementationOnce(async () => {
    pending = await budget();
    return Response.json(data);
  });
  const result = await run();
  expect(result.code).toBe(0);
  expect(verdict(result.answer)).toBe('APPROVE');
  expect(request).toHaveBeenCalledTimes(1);
  expect(request).toHaveBeenCalledWith('https://api.deepseek.com/chat/completions', {
    method: 'POST', redirect: 'error', signal: expect.any(AbortSignal),
    headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
    body: expect.any(String),
  });
  expect(JSON.parse(String(request.mock.calls[0][1]?.body))).toEqual({
    model: 'deepseek-flash', messages: [{ role: 'user', content: 'review' }],
    max_tokens: 8192, reasoning_effort: 'high', thinking: { type: 'enabled' }, stream: false,
  });
  expect(Object.values(pending!.reserved)).toEqual([0.33]);
  expect(await budget()).toMatchObject({ spent_usd: 0.000006, reserved: {}, unverified_calls: 0 });
  expect((await stat(path)).mode & 0o777).toBe(0o600);
  expect(await readFile(log, 'utf8')).toContain('alias_only');
});

it('uses the higher provider cost, accepts a pinned version and protects logs', async () => {
  request.mockResolvedValueOnce(Response.json({ ...data, model: version, model_version: version,
    usage: { ...usage, cost_usd: 0.01 },
    choices: [{ ...choice, message: { ...message, content: 'Authorization: Bearer ' + key } }] }));
  const result = await run('한'.repeat(60000));
  expect(result.code).toBe(0);
  expect(result.answer).not.toContain(key);
  expect(await readFile(log, 'utf8')).not.toMatch(/fake-test-key|Authorization|Bearer/i);
  expect((await budget()).spent_usd).toBe(0.01);
});

it('refuses writes, oversized UTF-8 prompts, sensitive input and invalid credentials before reserving', async () => {
  expect((await run('build', false)).code).toBe(1);
  for (const text of [key, '한'.repeat(60001), 'Bearer ' + key, 'API_KEY:', 'secret =', '-----BEGIN RSA PRIVATE KEY',
    'ghp_' + 'a'.repeat(12), '123456-1234567', '010 1234 5678', 'abc@example.org']) {
    expect((await run(text)).code).toBe(1);
  }
  for (const value of [undefined, '', 'bad key', 'bad\nkey', 'x'.repeat(513)]) {
    vi.stubEnv('DEEPSEEK_API_KEY', value);
    expect((await run()).code).toBe(1);
  }
  expect(request).not.toHaveBeenCalled();
  await expect(stat(path)).rejects.toMatchObject({ code: 'ENOENT' });
});

it('counts outstanding reservations, rolls over spending and preserves corrupt files', async () => {
  await run();
  const state = { ...await budget(), spent_usd: 19.5, reserved: { pending: 0.33 } };
  await writeFile(path, JSON.stringify(state));
  expect((await run()).code).toBe(1);
  await writeFile(path, JSON.stringify({ ...state, month: '2020-01', spent_usd: 20, reserved: {} }));
  expect((await run()).code).toBe(0);
  expect((await budget()).spent_usd).toBe(0.000006);
  for (const invalid of ['{', '{}', JSON.stringify({ ...state, spent_usd: -1 })]) {
    await writeFile(path, invalid);
    expect((await run()).code).toBe(1);
    expect(await readFile(path, 'utf8')).toBe(invalid);
  }
  expect(request).toHaveBeenCalledTimes(2);
});

it.each([undefined, { ...usage, total_tokens: 14 }, { ...usage, cost_usd: null },
  { prompt_tokens: 1, completion_tokens: 8193, total_tokens: 8194 }])('charges unverifiable usage in full (%j)', async usage => {
  request.mockResolvedValueOnce(Response.json({ ...data, usage }));
  await run();
  expect(await budget()).toMatchObject({ spent_usd: 0.33, unverified_calls: 1, reserved: {} });
});

it.each([{ model: 'other' }, { model_version: null }, { model_version: 'other' },
  { choices: [{ ...choice, finish_reason: 'length' }] },
  ...[{ role: 'user' }, { tool_calls: [{}] }, { content: 123 }, { content: ' ' }].map(change =>
    ({ choices: [{ ...choice, message: { ...message, ...change } }] })),
])('rejects unexpected models and malformed answers (%j)', async change => {
  request.mockResolvedValueOnce(Response.json({ ...data, ...change }));
  expect(await run()).toMatchObject({ code: 1, answer: '' });
});

it('fails without retries on oversized responses, transport errors and non-200 status', async () => {
  request.mockResolvedValueOnce(Response.json({ ...data, padding: 'x'.repeat(2 ** 21) }))
    .mockRejectedValueOnce(new Error(key)).mockResolvedValueOnce(new Response(null, { status: 429 }));
  for (let i = 0; i < 3; i++) expect((await run()).code).toBe(1);
  expect(request).toHaveBeenCalledTimes(3);
  expect((await budget()).unverified_calls).toBe(3);
  expect(await readFile(log, 'utf8')).not.toContain(key);
});

function review(first: string, prompt = 'review') {
  const execute = vi.fn(async (cmd: Command) => {
    if (cmd.deepseekReview) return new ProcessRunner().execute(cmd);
    return { code: 1, answer: '', output: '', stderr: first };
  });
  return { execute, result: fallback({ config: models, choices: [{ model: 'astra63', effort: 'medium' }, { model: 'glm-review' }, { model: 'deepseek-flash', effort: 'high' }], prompt,
    review: { scope, progress: { key: 'test', cycle: 0, attempts: [] }, save: async () => {} },
    cwd: dir, logPath: () => log, readOnly: true, execute }) };
}

it('pauses only when all original calls are rate limited', async () => {
  request.mockImplementation(async () => new Response(null, { status: 429 }));
  expect((await review('quota').result).kind).toBe('pause');
  expect((await review('permission denied').result).kind).toBe('failed');
  expect(request).toHaveBeenCalledTimes(2);
});

it('treats 402 as failure and persists the block even across months', async () => {
  request.mockResolvedValueOnce(new Response(null, { status: 402 }));
  expect((await review('quota').result).kind).toBe('failed');
  const state = await budget();
  expect(state.blocked_402).toBe(true);
  await writeFile(path, JSON.stringify({ ...state, month: '2020-01' }));
  expect((await run()).code).toBe(1);
  expect(request).toHaveBeenCalledTimes(1);
});

const reply = (content: string) => Response.json({ ...data, choices: [{ ...choice, message: { ...message, content } }] });
it.each(['APPROVE', 'CHANGES'])('accepts alias_only with a final %s after permission denial', async decision => {
  request.mockResolvedValueOnce(reply(decision === 'APPROVE' ? approve : changes));
  const attempt = review('permission_denied_command');
  expect(await attempt.result).toMatchObject({ kind: 'success', decision, answerSource: 'api-message' });
  expect(attempt.execute.mock.calls.map(([cmd]) => cmd.bin)).toEqual(['codex', 'zai-api', 'deepseek-api']);
  expect(await readFile(log, 'utf8')).toContain('model=alias_only finish=stop verdict=valid');
});

it.each([
  ['missing', 'No issues found.'], ['conflicting', 'VERDICT: CHANGES\nVERDICT: APPROVE'],
  ['malformed', 'VERDICT: PASS'], ['not_final', 'VERDICT: APPROVE\nmore'],
])('diagnoses %s and asks once with the full response as untrusted JSON', async (status, original) => {
  request.mockResolvedValueOnce(reply(original));
  expect(await review('denied').result).toMatchObject(status === 'conflicting' ? { kind: 'failed' } :
    { kind: 'success', decision: 'APPROVE', answer: approve });
  expect(request).toHaveBeenCalledTimes(2);
  const prompt = JSON.parse(String(request.mock.calls[1][1]?.body)).messages[0].content;
  expect(prompt).toContain(JSON.stringify(original));
  const diagnostic = await readFile(log, 'utf8');
  expect(diagnostic).toContain('verdict=' + status);
  expect(diagnostic).toContain('phase=clarification');
  expect(diagnostic).not.toContain(original);
});

it.each([179999, 180000, 180001])('checks final UTF-8 byte count %i', async bytes => {
  const result = await run('한😀' + 'a'.repeat(bytes - 7));
  expect(result.code).toBe(Number(bytes > 180000));
  expect(request).toHaveBeenCalledTimes(Number(bytes <= 180000));
  expect(result.output).toContain(bytes > 180000 ? 'prompt_too_large' : 'verdict=valid');
});

it('includes JSON escaping in the clarification cap and never sends a partial prompt', async () => {
  request.mockResolvedValueOnce(reply('"'.repeat(1200)));
  expect((await review('denied', 'a'.repeat(178000)).result).kind).toBe('failed');
  expect(request).toHaveBeenCalledTimes(1);
  expect(await readFile(log, 'utf8')).toContain('prompt_too_large phase=clarification');
});

it('never clarifies a truncated approval or accepts repeated ambiguous answers', async () => {
  request.mockResolvedValueOnce(Response.json({ ...data, choices: [{ ...choice, finish_reason: 'length' }] }));
  expect((await review('denied').result).kind).toBe('failed');
  expect(request).toHaveBeenCalledTimes(1);
  expect(await readFile(log, 'utf8')).toContain('finish=length');
  request.mockImplementation(async () => reply('> VERDICT: APPROVE'));
  expect((await review('denied').result).kind).toBe('failed');
  expect(request).toHaveBeenCalledTimes(3);
});

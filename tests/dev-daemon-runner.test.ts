import { scope, approve, changes } from './helpers/daemon-review';
import { EventEmitter, once } from 'node:events';
import { PassThrough } from 'node:stream';
import { mkdtemp, readFile, writeFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { spawn } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fallback, reviewAnswer, providerDiagnostics } from '../tools/dev-daemon/fallback';
import config from '../tools/dev-daemon/models.json';
import denials from './fixtures/dev-daemon/reviews/neon-synthetic.json';
import { promptFor, reviewPrompt } from '../tools/dev-daemon/prompts';
import { isLimited, parseReset } from '../tools/dev-daemon/limits';
import { verdict } from '../tools/dev-daemon/stages';
import type { ModelsConfig, ReviewProgress, Task } from '../tools/dev-daemon/types';
import { modelCommand, ProcessRunner, redactor } from '../tools/dev-daemon/runner';

vi.mock('node:child_process', () => ({ spawn: vi.fn() }));
const temps: string[] = [];
afterEach(async () => { await Promise.all(temps.splice(0).map(path => rm(path, { recursive: true, force: true }))); });
function mockProcess(action: (child: EventEmitter & { stdout: PassThrough; stderr: PassThrough; stdin: PassThrough }) => Promise<void>) {
  vi.mocked(spawn).mockImplementation(() => {
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough() });
    queueMicrotask(() => { void action(child).then(() => child.emit('close', 0)); });
    return child as unknown as ReturnType<typeof spawn>;
  });
}
async function logPath() {
  const path = await mkdtemp(join(tmpdir(), 'dev-daemon-runner-test-')); temps.push(path);
  return join(path, 'stage.log');
}
describe('process runner with mocked subprocesses', () => {
  it('opens stdin on /dev/null and redacts secrets split across chunks in logs and captured output', async () => {
    const log = await logPath();
    mockProcess(async child => {
      child.stdout.write('test-sup');
      child.stdout.write('ersecret-value\n');
      child.stderr.write('Bearer xyz123\n');
    });
    const runner = new ProcessRunner(1000, redactor({ API_KEY: 'test-supersecret-value' }));
    const result = await runner.execute({ bin: 'codex', args: ['exec', 'prompt'], cwd: '/tmp', log });
    expect(vi.mocked(spawn).mock.calls.at(-1)?.[2]).toMatchObject({ stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    expect(result.output).not.toContain('test-supersecret-value');
    expect(result.stdout).toBe('[REDACTED]\n');
    expect(result.stderr).toBe('[REDACTED AUTH]\n');
    expect(await readFile(log, 'utf8')).toBe('[REDACTED]\n[REDACTED AUTH]\n');
  });
  it('pipes the complete prompt with backpressure and EOF without logging input', async () => {
    const log = await logPath();
    const prompt = '한글\n"quoted" '.repeat(40000);
    let received = '';
    mockProcess(async child => {
      child.stdin.setEncoding('utf8').on('data', text => { received += text; });
      await once(child.stdin, 'end');
      child.stdout.write('complete\n');
    });
    const result = await new ProcessRunner(1000).execute({ bin: 'stub', args: [], cwd: '/tmp', log,
      input: { transport: 'stdin', text: prompt } });
    expect(received).toBe(prompt); expect(result.code).toBe(0);
    expect(vi.mocked(spawn).mock.calls.at(-1)?.[2]).toMatchObject({ stdio: ['pipe', 'pipe', 'pipe'] });
    expect(await readFile(log, 'utf8')).toBe('complete\n');
  });
  it('rejects a zero exit after a stdin write error and preserves stderr diagnostics', async () => {
    const log = await logPath();
    mockProcess(async child => {
      child.stdin.emit('error', Object.assign(new Error('broken pipe'), { code: 'EPIPE' }));
      child.stderr.write('quota resets in 1 hour\n');
      child.stdout.write('partial answer\n');
    });
    const result = await new ProcessRunner(1000).execute({ bin: 'stub', args: [], cwd: '/tmp', log,
      input: { transport: 'stdin', text: 'x'.repeat(400 * 1024) } });
    expect(result.code).toBe(1); expect(result.stderr).toContain('quota');
  });
  it('cleans private prompt files after synchronous spawn failure', async () => {
    const log = await logPath();
    let file = '';
    vi.mocked(spawn).mockImplementation((_bin, args) => {
      file = (args as string[]).at(-1)!;
      throw new Error('spawn EACCES');
    });
    const result = await new ProcessRunner().execute({ bin: 'stub', args: ['-p'], cwd: '/tmp', log,
      input: { transport: 'file', text: 'private body' } });
    expect(result.code).toBe(1); expect(file).not.toBe('');
    await expect(stat(dirname(file))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readFile(log, 'utf8')).not.toContain('private body');
  });
  it('uses the Codex final-answer file rather than echoed prompt/transcript verdicts', async () => {
    const log = await logPath();
    const answerFile = `${log}.answer`;
    mockProcess(async child => {
      child.stdout.write('Prompt asks VERDICT: CHANGES\n');
      await writeFile(answerFile, 'Reviewed code.\nVERDICT: APPROVE');
    });
    const result = await new ProcessRunner().execute({ bin: 'codex', args: [], cwd: '/tmp', log, answerFile });
    expect(result.answer).toBe('Reviewed code.\nVERDICT: APPROVE');
    expect(result.output).toContain('CHANGES');
    expect(result.stdout).toBe('Prompt asks VERDICT: CHANGES\n');
    expect(result.stderr).toBe('');
    await expect(readFile(answerFile)).rejects.toMatchObject({ code: 'ENOENT' });
  });
  it('returns an empty final answer when Codex produced no final-answer file', async () => {
    const log = await logPath();
    mockProcess(async child => { child.stdout.write('VERDICT: APPROVE\n'); });
    const result = await new ProcessRunner().execute({ bin: 'codex', args: [], cwd: '/tmp', log, answerFile: `${log}.answer` });
    expect(result.answer).toBe('');
  });
  it('keeps stdout and stderr separate when chunks and trailing lines are interleaved', async () => {
    const log = await logPath();
    mockProcess(async child => {
      child.stdout.write('user\nQuota task');
      child.stderr.write('Usage li');
      child.stdout.write(' prompt\ntranscript');
      child.stderr.write('mit; resets in 1 hour');
    });
    const result = await new ProcessRunner().execute({ bin: 'codex', args: [], cwd: '/tmp', log, answerFile: `${log}.answer` });
    expect(result.stdout).toBe('user\nQuota task prompt\ntranscript');
    expect(result.stderr).toBe('Usage limit; resets in 1 hour');
    expect(result.answer).toBe('');
  });
});

describe('review answer streams (synthetic placement)', () => {
  it.each([
    { name: 'stdout approval', stdout: 'Completed inspection.\nVERDICT: APPROVE\n', stderr: 'provider diagnostic\n', source: 'stdout', decision: 'APPROVE' },
    { name: 'stderr-only Devin answer', stdout: '', stderr: 'Inspected quota handling.\nVERDICT: APPROVE\n', source: 'combined', decision: 'APPROVE' },
    { name: 'conflicting stderr changes', stdout: 'VERDICT: APPROVE\n', stderr: 'VERDICT: CHANGES\n', source: 'combined', decision: undefined },
    { name: 'malformed stderr declaration', stdout: 'VERDICT: APPROVE\n', stderr: 'VERDICT: CHANGES or APPROVE\n', source: 'combined', decision: undefined },
    { name: 'stdout narration with stderr verdict', stdout: 'I checked the files.\n', stderr: 'VERDICT: CHANGES\n', source: 'combined', decision: 'CHANGES' },
    { name: 'quoted stderr example', stdout: 'VERDICT: APPROVE\n', stderr: '> VERDICT: CHANGES\n', source: 'stdout', decision: 'APPROVE' },
    { name: 'unknown prompt framing', stdout: 'user\nVERDICT: APPROVE\n', stderr: '', source: 'combined', decision: undefined },
  ])('selects $name and retains separate redacted streams', async ({ stdout, stderr, source, decision }) => {
    const log = await logPath();
    mockProcess(async child => { child.stdout.write(stdout); child.stderr.write(stderr); });
    const result = await new ProcessRunner().execute({ bin: 'stub', args: [], cwd: '/tmp', log });
    expect(result.stdout).toBe(stdout); expect(result.stderr).toBe(stderr);
    expect(reviewAnswer(result, 'task', false)).toMatchObject({ source, decision });
    expect(providerDiagnostics(result, 'task')).toBe('');
  });
  it('strips identifiable prompt echoes and provider diagnostics while preserving restrictions independently', () => {
    const prompt = 'Review task\nVERDICT: CHANGES';
    const result = { code: 0, answer: '', output: '',
      stdout: `user\n${prompt}\nFinished inspection.\nVERDICT: APPROVE`, stderr: 'Usage limit; resets in 1 hour' };
    expect(reviewAnswer(result, prompt, false)).toMatchObject({ decision: 'APPROVE', source: 'stdout' });
    expect(providerDiagnostics(result, prompt)).toBe('Usage limit; resets in 1 hour');
  });
  it('never uses Codex echoed verdicts when its final answer is empty or missing', async () => {
    for (const final of [undefined, '']) {
      const log = await logPath(), answerFile = `${log}.answer`;
      mockProcess(async child => {
        child.stdout.write('VERDICT: APPROVE\n'); child.stderr.write('VERDICT: APPROVE\n');
        if (final !== undefined) await writeFile(answerFile, final);
      });
      const result = await new ProcessRunner().execute({ bin: 'codex', args: [], cwd: '/tmp', log, answerFile });
      expect(reviewAnswer(result, 'task', true)).toEqual({ source: 'final-answer-file', answer: '', decision: undefined });
    }
  });
});

describe('print-mode stream artifacts', () => {
  it('persists private separate redacted stdout and stderr alongside merged model logs', async () => {
    const log = await logPath();
    mockProcess(async child => { child.stdout.write('VERDICT: APPROVE\n'); child.stderr.write('Bearer private-token\n'); });
    const result = await new ProcessRunner().execute({ bin: 'stub', args: [], cwd: '/tmp', log, captureStreams: true });
    expect(await readFile(`${log}.stdout`, 'utf8')).toBe(result.stdout);
    expect(await readFile(`${log}.stderr`, 'utf8')).toBe('[REDACTED AUTH]\n');
    expect((await stat(`${log}.stdout`)).mode & 0o777).toBe(0o600);
    expect((await stat(`${log}.stderr`)).mode & 0o777).toBe(0o600);
    expect(await readFile(log, 'utf8')).toContain('VERDICT: APPROVE\n');
  });
});

describe('uncertain answer framing fails closed', () => {
  it.each(['Error: unresolved blocking defect', 'HTTP client still loses user data', 'Prompt: echoed request'])('does not discard answer commentary %s to manufacture approval', trailing => {
    const result = { code: 0, output: '', answer: '', stdout: `VERDICT: APPROVE\n${trailing}`, stderr: '' };
    expect(reviewAnswer(result, 'task', false).decision).toBeUndefined();
  });
  it('requires clarification for a partially echoed prompt frame', () => {
    expect(reviewAnswer({ code: 0, output: '', answer: '', stdout: 'prompt: request follows\nVERDICT: APPROVE', stderr: '' }, 'task', false).decision).toBeUndefined();
  });
});

describe('Neon headless contract (synthetic events)', () => {
  const event = (response: string, status = 'SUCCESS') => JSON.stringify({ event: 'result', result: { status, response } });
  const runNeon = async (stdout: string, stderr = '') => {
    mockProcess(async child => {
      child.stdin.resume();
      await once(child.stdin, 'end');
      child.stdout.write(stdout);
      child.stderr.write(stderr);
    });
    return new ProcessRunner().execute(modelCommand(config as ModelsConfig,
      { model: 'neon' }, 'task', '/repo', await logPath(), true));
  };

  it.each(['stderr', 'error', 'failed result'])('retains scrubbed Neon quota diagnostics from %s', async source => {
    const message = 'HTTP 429 quota exceeded, retry-after: 60 Bearer dummy';
    const result = await (source === 'stderr' ? runNeon('', message) :
      source === 'error' ? runNeon(JSON.stringify({ event: 'error', error: { message } })) :
        runNeon(event(message, 'FAILED')));
    const diagnostics = providerDiagnostics(result, 'task');
    expect(isLimited(diagnostics)).toBe(true);
    expect(parseReset(diagnostics, 'agy', 0)).toBe(60000);
    expect(diagnostics).toContain('[REDACTED AUTH]');
    expect(result.answer).toBe('');
    expect(result.output).not.toContain('dummy');
  });

  it.each(['APPROVE', 'CHANGES'])('preserves Neon SUCCESS %s across restart with non-limiting stderr', async decision => {
    const answer = decision === 'APPROVE' ? approve : changes;
    const warning = 'Error: optional telemetry unavailable';
    const execute = vi.fn(() => runNeon(event(answer), warning));
    let checkpoint = '';
    const review = (progress: ReviewProgress) => fallback({
      config: config as ModelsConfig, choices: [{ model: 'neon' }], prompt: 'task',
      cwd: '/repo', readOnly: true, logPath: () => 'review.log', execute,
      review: { scope, progress, save: async () => { checkpoint = JSON.stringify(progress); } },
    });
    const expected = { kind: 'success', answer, decision, answerSource: 'agy-result' };
    expect(await review({ key: 'test', cycle: 0, attempts: [] })).toEqual(expected);
    const restored: ReviewProgress = JSON.parse(checkpoint);
    expect(restored.attempts[0].original).toMatchObject({
      status: 'completed', outcome: decision, answerSource: 'agy-result',
      result: { code: 0, answer, stderr: warning },
    });
    expect(await review(restored)).toEqual(expected);
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it.each(denials)('rejects a SUCCESS wrapping a jetski $tool denial', async ({ tool, diagnostic }) => {
    expect(await runNeon(event(diagnostic))).toMatchObject({ code: 1, answer: '', output: expect.stringContaining('permission_denied_' + tool) });
  });

  it.each(['The review quotes "no output produced" and "auto-denied".', denials[0].diagnostic])(
    'keeps a valid review discussing headless denial (%s)', async finding => {
      const answer = finding + '\nHTTP 429 handling needs tests.\nVERDICT: CHANGES';
      const result = await runNeon(event(answer));
      expect(result).toMatchObject({ code: 0, answer });
      expect(providerDiagnostics(result, 'task')).toBe('');
    });

  it.each(denials)('reproduces $tool denial and reviews supplied evidence without permissions', async ({ tool, diagnostic, decision }) => {
    const task = { stage: 'build-review', title: 'Fix', body: 'Requirements', outputs: {
      design: 'Design details', build: 'Tests passed',
    } } as Task;
    const log = await logPath();
    const run = (prompt: string) => new ProcessRunner().execute(modelCommand(config as ModelsConfig,
      { model: 'neon', effort: 'medium' }, prompt, '/repo', log, true));
    mockProcess(async child => {
      const input = JSON.parse(child.stdin.read().toString());
      await once(child.stdin, 'end');
      const text = input.message.content;
      child.stdout.write(JSON.stringify(input) + '\n');
      child.stderr.write('VERDICT: APPROVE\n');
      if (/Read the repository instructions|Inspect actual changes/.test(text)) {
        child.stderr.write(diagnostic);
      } else if (text.includes('Do not invoke tools') && text.includes('Design details') &&
          text.includes('+fixed') && text.includes('Tests passed')) {
        const final = event('검토 완료\nVERDICT: ' + decision);
        child.stdout.write(event('VERDICT: CHANGES') + '\n' + final.slice(0, 15));
        child.stdout.write(final.slice(15));
      }
    });
    expect(await run(promptFor(task, 'Blueprint'))).toMatchObject({ code: 1, answer: '',
      output: expect.stringContaining('permission_denied_' + tool) });
    const evidence = reviewPrompt(task, 'Blueprint', { text: '+fixed', bytes: 6, complete: true, omissions: [] });
    expect(verdict((await run(evidence.prompt)).answer)).toBe(decision);
    expect(await readFile(log, 'utf8')).not.toContain('Design details');
  });
  it('rejects tool results, stderr and stale successes when the last result failed', async () => {
    mockProcess(async child => {
      child.stdout.write(event('VERDICT: APPROVE') + '\n' + JSON.stringify({ event: 'tool', response: 'VERDICT: APPROVE' }) + '\n');
      child.stderr.write('VERDICT: APPROVE');
      child.stdout.write(event('VERDICT: APPROVE', 'FAILED'));
    });
    expect(await new ProcessRunner().execute(modelCommand(config as ModelsConfig, { model: 'neon' },
      'task', '/repo', await logPath(), true))).toMatchObject({ code: 1, answer: '' });
  });
});

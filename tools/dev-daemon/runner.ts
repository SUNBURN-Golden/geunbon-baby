import { runZaiReview } from './zai';
import { runDeepSeek } from './deepseek';
import { isDiagnosticLine } from './limits';
import { verdictStatus } from './stages';
import { spawn } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import type { Choice, Command, Execute, ModelsConfig, Result } from './types';

export function redactor(env: Record<string, string | undefined> = process.env): (text: string) => string {
  const secrets = Object.entries(env).filter(([key, value]) => /token|secret|password|credential|api[_-]?key|authorization/i.test(key) && value && value.length >= 4)
    .map(([, value]) => value!).sort((a, b) => b.length - a.length);
  return text => {
    for (const secret of secrets) text = text.split(secret).join('[REDACTED]');
    return text.replace(/\b(?:Bearer|Basic)\s+[\w.+/=-]+/gi, '[REDACTED AUTH]')
      .replace(/\b(?:gh[pousr]_[\w]+|github_pat_[\w]+|sk-[\w-]{12,})\b/g, '[REDACTED TOKEN]')
      .replace(/((?:password|api[_-]?key|access[_-]?token|auth[_-]?token|secret)\s*["']?\s*[:=]\s*["']?)[^\s"',}]+/gi, '$1[REDACTED]')
      .replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/gi, '$1[REDACTED]@');
  };
}

// Apply the policy to the resolved ID too, including aliases in DEV_DAEMON_MODELS.
export function effectiveChoice(config: ModelsConfig, choice: Choice): Choice {
  const { id, provider } = config.models[choice.model];
  if (id === 'gpt-6.3-astra' || id === 'gpt-6-astra') return { ...choice, effort: 'medium' };
  if (provider === 'codex' && !choice.effort) return { ...choice, effort: 'high' };
  return choice;
}

export function modelCommand(config: ModelsConfig, requested: Choice, prompt: string, cwd: string,
  log: string, readOnly: boolean, protectedRoots: string[] = []): Command {
  const choice = effectiveChoice(config, requested);
  const model = config.models[choice.model];
  if (model.provider === 'zai-api') {
    return { bin: 'zai-api', args: [], cwd, log, zaiReview: { prompt, readOnly, model: model.id } };
  }
  if (model.provider === 'deepseek-api') {
    return { bin: 'deepseek-api', args: [], cwd, log, deepseekReview: { prompt, readOnly } };
  }
  const env = { ...process.env };
  if (model.provider === 'agy') {
    if (!readOnly) throw new Error('Neon is review-only');
    const effort = choice.effort ?? 'medium';
    return {
      bin: '/home/box/.local/bin/agy', cwd, env, log, answerFormat: 'agy-stream-json',
      input: { transport: 'stdin', text: JSON.stringify({ event: 'user', message: { content: prompt } }) + '\n' },
      args: ['--model', `${model.id}-${effort}`, '--effort', effort, '--mode', 'plan', '--print-timeout', '40m',
        '--input-format', 'stream-json', '--output-format', 'stream-json'],
    };
  }
  if (model.provider === 'codex') return {
    bin: 'codex', cwd, log, env, input: { text: prompt, transport: 'stdin' }, answerFile: `${log}.answer`,
    args: ['exec', '-m', model.id, '-c', `model_reasoning_effort=${choice.effort}`,
      ...(readOnly ? ['-s', 'read-only', '-c', 'approval_policy="never"'] : ['--dangerously-bypass-approvals-and-sandbox']),
      '--ephemeral', '--output-last-message', `${log}.answer`, '-'],
  };
  if (model.provider === 'devin') {
    const args = ['--respect-workspace-trust', 'false', '--model', model.id,
      '--permission-mode', readOnly ? 'auto' : 'dangerous', '-p'];
    // Devin's auto mode only approves read tools. Mounts also prevent any review
    // tool from changing the worktree, shared Git metadata, or queue state.
    return readOnly ? {
      bin: 'bwrap', captureStreams: true, args: ['--die-with-parent', '--bind', '/', '/',
        ...[...new Set([...protectedRoots, cwd])].flatMap(root => ['--ro-bind', root, root]),
        '--dev', '/dev', '--proc', '/proc', '--', '/home/box/.local/bin/devin', ...args], cwd, env, log, input: { text: prompt, transport: 'file' },
    } : { bin: '/home/box/.local/bin/devin', captureStreams: true, args, cwd, env, log, input: { text: prompt, transport: 'file' } };
  }
  if (model.provider === 'glm') delete env.CLAUDE_CONFIG_DIR;
  else env.CLAUDE_CONFIG_DIR = '/home/box/.claude-fable';
  return {
    bin: 'claude', captureStreams: true, cwd, env, log, input: { text: prompt, transport: 'stdin' },
    args: ['-p', ...(model.provider === 'glm' && model.id === 'default' ? [] : ['--model', model.id]),
      ...(choice.effort ? ['--effort', choice.effort] : []), '--no-session-persistence',
      ...(readOnly ? ['--permission-mode', 'dontAsk', '--permission-prompts', 'none',
        '--tools', 'Read', 'Grep', 'Glob', '--allowedTools', 'Read', 'Grep', 'Glob'] : ['--dangerously-skip-permissions'])],
  };
}

export class ProcessRunner {
  private child?: ReturnType<typeof spawn>;
  private readonly shutdown = new AbortController();
  private stopped = false;
  constructor(private readonly timeoutMs = 45 * 60000, private readonly scrub = redactor()) {}

  stop(): void {
    this.stopped = true;
    this.shutdown.abort();
    const pid = this.child?.pid;
    this.kill('SIGTERM', pid);
    const timer = setTimeout(() => this.kill('SIGKILL', pid), 5000);
    timer.unref();
  }
  private kill(signal: NodeJS.Signals, pid = this.child?.pid): void {
    if (pid) {
      try { process.kill(-pid, signal); } catch { /* Already exited. */ }
    }
  }
  execute: Execute = async command => {
    if (this.stopped) throw new Error('Daemon stopping');
    await mkdir(dirname(command.log), { recursive: true, mode: 0o700 });
    if (command.answerFile) await rm(command.answerFile, { force: true });
    if (this.stopped) throw new Error('Daemon stopping');
    if (command.zaiReview || command.deepseekReview) {
      const signal = AbortSignal.any([this.shutdown.signal, AbortSignal.timeout(Math.min(this.timeoutMs, command.timeoutMs ?? Infinity))]);
      const result = command.zaiReview ? await runZaiReview(command.zaiReview, command.log, this.scrub, signal)
        : await runDeepSeek(command.deepseekReview!, command.log, this.scrub, signal);
      if (this.stopped) throw new Error('Daemon stopping');
      return result;
    }
    let inputDir: string | undefined;
    try {
      const args = [...command.args];
      if (command.input?.transport === 'file') {
        // /tmp is visible inside Devin's existing root bind mount. Never use
        // the worktree/queue (which can be read-only in the review sandbox).
        inputDir = await mkdtemp(join(tmpdir(), 'dev-daemon-prompt-'));
        await chmod(inputDir, 0o700);
        const path = join(inputDir, 'prompt.txt');
        await writeFile(path, command.input.text, { mode: 0o600, flag: 'wx' });
        args.push('--prompt-file', path);
      }
      if (this.stopped) throw new Error('Daemon stopping');
      return await this.run(command, args);
    } finally {
      if (inputDir) await rm(inputDir, { recursive: true, force: true });
      if (command.answerFile) await rm(command.answerFile, { force: true });
    }
  };

  private async run(command: Command, args: string[]): Promise<Result> {
    const log = createWriteStream(command.log, { flags: 'a', mode: 0o600 });
    let logError: Error | undefined;
    log.on('error', error => { logError = error; this.kill('SIGTERM'); });
    let output = '', stdout = '', stderr = '', bytes = 0, exceeded = false;
    let stdoutBytes = 0, stdoutTruncated = false;
    const pending = ['', ''];
    const neon = command.answerFormat === 'agy-stream-json';
    let finalResponse = '', denied = '', invalidStream = false;
    const diagnostic = (line: string) => {
      if (/auto[- ]denied|permission denied/i.test(line)) {
        denied = /read_file/i.test(line) ? 'read_file' : /command/i.test(line) ? 'command' : 'tool';
      } else if (isDiagnosticLine(line)) stderr += this.scrub(line) + '\n';
    };
    // JSON envelopes hide the line prefixes used by providerDiagnostics.
    const eventDiagnostic = (message: unknown) => {
      if (typeof message === 'string') message.split(/\r?\n/).forEach(diagnostic);
    };
    const record = (text: string, stream?: number) => {
      if (neon) {
        // Consume complete JSONL records before scrubbing. Never persist tool
        // events, prompt echoes or stderr as review text.
        bytes += Buffer.byteLength(text);
        if (bytes > 16 * 1024 * 1024) { exceeded = true; this.kill('SIGTERM'); return; }
        for (const line of text.split('\n')) {
          if (!line.trim()) continue;
          if (stream !== 0) { diagnostic(line); continue; }
          try {
            const event = JSON.parse(line);
            if (event?.event === 'result') {
              const result = event.result;
              finalResponse = result?.status === 'SUCCESS' && typeof result.response === 'string' ? result.response : '';
              if (!finalResponse) {
                eventDiagnostic(result?.response);
                eventDiagnostic(result?.error?.message ?? result?.error ?? result?.message);
              } else if (/^\s*jetski:\s*no output produced\b/i.test(finalResponse) && verdictStatus(finalResponse) !== 'valid') {
                diagnostic(finalResponse);
              }
            } else if (event?.event === 'error') {
              eventDiagnostic(event.error?.message ?? event.error ?? event.message);
            }
          } catch { diagnostic(line); invalidStream = true; }
        }
        return;
      }
      const safe = this.scrub(text);
      log.write(safe);
      if (bytes < 16 * 1024 * 1024) {
        output += safe;
        if (stream === 0) stdout += safe;
        if (stream === 1) stderr += safe;
      }
      bytes += Buffer.byteLength(safe);
      if (bytes > 16 * 1024 * 1024 && !exceeded) { exceeded = true; this.kill('SIGTERM'); }
    };
    // Buffer by line so a token split across process chunks is still redacted.
    const consume = (chunk: string, stream: number) => {
      if (stream === 0 && command.stdoutLimitBytes !== undefined) {
        const remaining = Math.max(0, command.stdoutLimitBytes - stdoutBytes);
        const size = Buffer.byteLength(chunk);
        if (size > remaining) { chunk = utf8Prefix(chunk, remaining); stdoutTruncated = true; }
        stdoutBytes += size;
      }
      pending[stream] += chunk;
      const last = pending[stream].lastIndexOf('\n');
      if (last >= 0) { record(pending[stream].slice(0, last + 1), stream); pending[stream] = pending[stream].slice(last + 1); }
      if (pending[stream].length > 16 * 1024 * 1024) { exceeded = true; this.kill('SIGTERM'); }
    };
    let timedOut = false, inputFailed = false;
    const stdin = command.input?.transport === 'stdin';
    let inputFinished = !stdin;
    let code: number;
    try {
      code = await new Promise<number>(resolve => {
        const child = spawn(command.bin, args, { cwd: command.cwd, env: command.env ?? process.env,
          stdio: [stdin ? 'pipe' : 'ignore', 'pipe', 'pipe'], detached: true });
        this.child = child;
        child.stdout?.setEncoding('utf8').on('data', chunk => consume(chunk, 0));
        child.stderr?.setEncoding('utf8').on('data', chunk => consume(chunk, 1));
        const timer = setTimeout(() => {
          timedOut = true; this.kill('SIGTERM', child.pid);
          const force = setTimeout(() => this.kill('SIGKILL', child.pid), 5000); force.unref();
        }, Math.min(this.timeoutMs, command.timeoutMs ?? Infinity));
        child.on('error', error => record(`Runner error: ${error.message}\n`));
        child.on('close', exit => { clearTimeout(timer); this.child = undefined; resolve(exit ?? 1); });
        if (stdin) {
          if (!child.stdin) inputFailed = true;
          else {
            // Writable.end queues the UTF-8 buffer, handles backpressure, and
            // sends EOF only after it has flushed. Never log the input itself.
            child.stdin.on('error', () => { inputFailed = true; });
            child.stdin.on('finish', () => { inputFinished = true; });
            child.stdin.end(command.input!.text, 'utf8');
          }
        }
      });
    } catch (error) {
      record(`Runner error: ${(error as Error).message}\n`);
      code = 1;
    }
    pending.forEach((text, stream) => record(text, stream));
    if (timedOut) record('\nRunner timed out.\n');
    if (exceeded) record('\nRunner output exceeded 16 MiB.\n');
    if (inputFailed || !inputFinished) { inputFailed = true; record('\nRunner prompt delivery failed.\n'); }
    let answer = output;
    if (neon) {
      const prompt = command.input && JSON.parse(command.input.text).message.content;
      if (prompt && finalResponse.includes(prompt)) invalidStream = true;
      if (denied || invalidStream || !finalResponse.trim() || code || timedOut || exceeded || inputFailed) {
        code ||= 1;
        answer = '';
      } else answer = this.scrub(finalResponse);
      const status = denied ? `permission_denied_${denied}` : invalidStream ? 'invalid_stream' :
        timedOut ? 'timeout' : exceeded ? 'output_limit' : inputFailed ? 'stdin_failed' : !finalResponse.trim() ? 'empty_answer' : code ? 'failed' : verdictStatus(answer);
      output = `Neon review: ${status}\n`;
      log.write(output);
    }
    if (command.answerFile) {
      try { answer = this.scrub(await readFile(command.answerFile, 'utf8')); }
      catch { answer = ''; }
      record(`\n--- final answer ---\n${answer}\n`);
    }
    await new Promise<void>(resolve => { if (log.destroyed) resolve(); else log.end(resolve); });
    if (logError) throw new Error('Cannot write process log');
    if (command.captureStreams) {
      await writeFile(`${command.log}.stdout`, stdout, { mode: 0o600 });
      await writeFile(`${command.log}.stderr`, stderr, { mode: 0o600 });
    }
    if (this.stopped) throw new Error('Daemon stopping');
    return { code: timedOut ? 124 : exceeded || inputFailed ? 1 : code, output, answer, stdout, stderr, stdoutTruncated };
  }
}

/** Truncate on a UTF-8 code point boundary, including for giant single lines. */
export function utf8Prefix(text: string, maxBytes: number): string {
  const buffer = Buffer.from(text);
  if (buffer.length <= maxBytes) return text;
  let end = Math.max(0, maxBytes);
  while (end > 0 && (buffer[end] & 0xc0) === 0x80) end--;
  return buffer.subarray(0, end).toString('utf8');
}

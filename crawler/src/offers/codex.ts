import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { CODEX_MODEL } from '../../../shared/deal-price-evidence';
import { usageFrom } from '../deepseek-web/client';
import type { DeepSeekClient } from '../deepseek-web/types';

export const CODEX_TIMEOUT_MS = 10 * 60_000;
export const CODEX_REASONING_EFFORTS = ['minimal', 'low', 'medium', 'high'] as const;
export type CodexReasoningEffort = typeof CODEX_REASONING_EFFORTS[number];
const envNames = ['HOME', 'PATH', 'LANG', 'LC_ALL', 'CODEX_HOME', 'OPENAI_API_KEY', 'CODEX_API_KEY', 'SSL_CERT_FILE', 'SSL_CERT_DIR'];
export function codexClient({ binary = 'codex', timeout = CODEX_TIMEOUT_MS, reasoningEffort = 'high' }:
  { binary?: string; timeout?: number; reasoningEffort?: CodexReasoningEffort } = {}): DeepSeekClient['complete'] {
  return async ({ system, user, schema, signal }) => {
    if (signal?.aborted) throw new Error('offer_provider_cancelled');
    if (!schema) throw new Error('codex_schema_missing');
    const dir = await mkdtemp(join(tmpdir(), 'offer-codex-'));
    const schemaPath = join(dir, 'schema.json'), output = join(dir, 'out.json');
    const env = { NODE_ENV: process.env.NODE_ENV, ...Object.fromEntries(envNames.map(name => [name, process.env[name]])) };
    try {
      await writeFile(schemaPath, JSON.stringify(schema), { mode: 0o600 });
      if (signal?.aborted) throw new Error('offer_provider_cancelled');
      let usage = usageFrom({});
      await new Promise<void>((resolve, reject) => {
        const child = spawn(binary, ['exec', '-m', CODEX_MODEL, '-c', `model_reasoning_effort=${reasoningEffort}`,
          '--sandbox', 'read-only', '--skip-git-repo-check', '--ignore-user-config', '--ephemeral',
          '-c', 'web_search=disabled', '--disable', 'shell_tool', '--enable', 'skip_host_skill_discovery',
          '--output-schema', schemaPath, '-o', output, '--json', '-'],
        { cwd: dir, env, detached: true, stdio: ['pipe', 'pipe', 'ignore'] });
        let failure = '';
        const kill = (reason: string) => {
          failure ||= reason;
          if (child.pid) try { process.kill(-child.pid, 'SIGKILL'); } catch { /* Already exited. */ }
        };
        const cancel = () => kill('offer_provider_cancelled');
        const timer = setTimeout(() => kill('codex_timeout'), timeout);
        signal?.addEventListener('abort', cancel, { once: true });
        const lines = createInterface({ input: child.stdout });
        lines.on('line', line => {
          try {
            const event = JSON.parse(line);
            if (event.type === 'turn.completed') usage = usageFrom({
              usage: { prompt_tokens: event.usage?.input_tokens, completion_tokens: event.usage?.output_tokens },
            });
          } catch { /* CLI diagnostics are never forwarded or persisted. */ }
        });
        child.on('error', () => { failure ||= 'codex_spawn'; });
        child.on('close', code => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', cancel);
          lines.close();
          if (failure || code !== 0) reject(new Error(failure || 'codex_exit'));
          else resolve();
        });
        child.stdin.on('error', () => {});
        child.stdin.end(system + '\n\n' + user);
      });
      const content = await readFile(output, 'utf8').catch(() => '');
      try {
        const value = JSON.parse(content);
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
      } catch { throw new Error('codex_invalid_json'); }
      return { model: CODEX_MODEL, content, finish_reason: 'stop', usage };
    } finally { await rm(dir, { recursive: true, force: true }); }
  };
}

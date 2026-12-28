import { appendFile } from 'node:fs/promises';
import { readResponse, reviewCompletion, reviewGuard } from './api-review';
import { verdictStatus } from './stages';
import type { Command, Result } from './types';

export async function runZaiReview({ prompt, readOnly, phase = 'original', model }: NonNullable<Command['zaiReview']>,
  log: string, scrub: (text: string) => string, shutdown: AbortSignal): Promise<Result> {
  const bytes = Buffer.byteLength(prompt);
  const key = process.env.ZAI_CODING_PLAN_API_KEY ?? '';
  let responseModel = 'unchecked', termination = 'unchecked', answerBytes = 0;
  async function finish(status: string, answer = ''): Promise<Result> {
    const output = scrub(`Z.ai GLM review: ${status} phase=${phase} input_bytes=${bytes} output_bytes=${answerBytes} model=${responseModel} finish=${termination} verdict=${answer ? verdictStatus(answer) : 'unchecked'}\n`);
    await appendFile(log, output, { mode: 0o600 });
    return { code: answer ? 0 : 1, output, answer, stderr: status === 'HTTP 429' ? status : '' };
  }
  const rejection = reviewGuard(prompt, bytes, readOnly, key);
  if (rejection) return finish(rejection);

  try {
    const response = await fetch('https://api.z.ai/api/coding/paas/v4/chat/completions', {
      method: 'POST', redirect: 'error', signal: AbortSignal.any([shutdown, AbortSignal.timeout(120000)]),
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, messages: [{ role: 'user', content: prompt }], max_tokens: 8192, stream: false }),
    });
    if (response.status !== 200) {
      void response.body?.cancel().catch(() => {});
      return finish(`HTTP ${response.status}`);
    }
    const data = await readResponse(response);
    // Never copy arbitrary response fields into diagnostics.
    responseModel = data.model === model && /^[\w.-]{1,64}$/.test(model) ? model : 'unverified';
    const completion = reviewCompletion(data.choices, key, scrub);
    ({ termination, answerBytes } = completion);
    return finish(completion.answer ? 'ok' : 'invalid_answer', completion.answer);
  } catch {
    return finish('request or response failed');
  }
}

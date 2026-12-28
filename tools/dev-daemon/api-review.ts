export const REVIEW_BYTES = 180_000;
// Anchor the email local part to avoid quadratic scans of long unbroken lines.
const sensitive = /bearer\s+\S+|(?:api[_-]?key|password|secret|access[_-]?token)\s*[:=]|-----BEGIN [A-Z ]*PRIVATE KEY|\b(?:ghp_|github_pat_|sk-)[\w-]{12,}|\b\d{6}-?[1-4]\d{6}\b|\b01[016789][- ]?\d{3,4}[- ]?\d{4}\b|(?<![\w.+-])[\w.+-]+@[\w.-]+\.[a-z]{2,}/i;

export function reviewGuard(prompt: string, bytes: number, readOnly: boolean, key: string | undefined) {
  if (!readOnly) return 'not_read_only';
  if (bytes > REVIEW_BYTES) return 'prompt_too_large';
  if (sensitive.test(prompt)) return 'sensitive_input';
  if (!key || !/^[A-Za-z0-9._~-]{1,512}$/.test(key)) return 'invalid credentials';
  if (prompt.includes(key)) return 'sensitive_input';
}

export async function readResponse(response: Response) {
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

export function reviewCompletion(choices: unknown, key: string, scrub: (text: string) => string) {
  const choice = Array.isArray(choices) && choices.length === 1 && choices[0];
  const message = choice?.message;
  const content = typeof message?.content === 'string' ? message.content : '';
  const termination = choice?.finish_reason === 'stop' ? 'stop' : choice?.finish_reason === 'length' ? 'length' : 'invalid_answer';
  const valid = termination === 'stop' && message?.role === 'assistant' &&
    message.function_call == null && message.tool_calls == null && content.trim().length > 0;
  return { termination, answerBytes: Buffer.byteLength(content),
    answer: valid ? scrub(content.split(key).join('[REDACTED]')) : '' };
}

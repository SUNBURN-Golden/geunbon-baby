import { isLimited, isDiagnosticLine, parseReset } from './limits';
import { effectiveChoice, modelCommand } from './runner';
import { inspectVerdict, normalizeAnswer, verdict } from './stages';
import { parseReview, reportedProblems, type ReviewScope } from './review-policy';
import { clarificationPrompt } from './prompts';
import type { AnswerSource, Choice, Decision, Execute, ModelsConfig, Result, ReviewInvocation, ReviewProgress } from './types';

export function providerDiagnostics(result: Result, prompt: string): string {
  const input = normalizeAnswer(prompt);
  const promptLines = new Set(input.split('\n').map(line => line.trim()).filter(Boolean));
  const withoutPrompt = (text: string) => (input ? normalizeAnswer(text).split(input).join('') : normalizeAnswer(text))
    .split('\n').filter(line => !promptLines.has(line.trim()));
  const errors = withoutPrompt(result.stdout ?? result.output).filter(line => isDiagnosticLine(line) && isLimited(line));
  return [...withoutPrompt(result.stderr ?? '').filter(line => isDiagnosticLine(line) ||
    /^\s*(?:account limited\b|your account (?:is |has been )?limited\b|(?:warning|warn):)/i.test(line)), ...errors].join('\n');
}

/** Review-only answer selection. Ordinary command results retain their streams. */
export function reviewAnswer(result: Result, prompt: string, isolated: boolean): { answer: string; source: AnswerSource; decision?: Decision } {
  if (isolated) return { answer: result.answer, source: 'final-answer-file', decision: verdict(result.answer) };
  const clean = (text: string) => {
    let answer = normalizeAnswer(text);
    if (prompt && answer.includes(normalizeAnswer(prompt))) {
      answer = answer.split(normalizeAnswer(prompt)).join('');
      answer = answer.replace(/^\s*(?:user|prompt:)\s*\n/i, '');
    }
    return answer.split('\n').filter(line => !(isDiagnosticLine(line) && isLimited(line)) &&
      !/^\s*(?:warning: rejected a tool call|\[claude-code:[^\]]+\])/.test(line)).join('\n');
  };
  if (result.stdout === undefined && result.stderr === undefined) {
    const answer = clean(result.answer);
    return { answer, source: 'stream-unknown', decision: verdict(answer) };
  }
  const stdout = clean(result.stdout ?? ''), stderr = clean(result.stderr ?? '');
  const a = inspectVerdict(stdout), b = inspectVerdict(stderr);
  const conflict = a.malformed || b.malformed || new Set([...a.decisions, ...b.decisions]).size > 1;
  // Unknown prompt/transcript framing requires clarification, never an approval.
  const uncertain = /^(?:(?:user|system|assistant)(?::.*)?|prompt:.*)\s*$/im.test(stdout + '\n' + stderr);
  const answer = [stdout, stderr].filter(text => text.trim()).join('\n');
  if (a.decision && !conflict && !uncertain) return { answer: stdout, source: 'stdout', decision: a.decision };
  return { answer, source: 'combined', decision: conflict || uncertain ? undefined : verdict(answer) };
}

export type FallbackResult = { kind: 'success'; answer: string; decision?: Decision; answerSource?: AnswerSource } |
  { kind: 'pause'; wakeAt: string; summary: string } | { kind: 'failed'; summary: string };
export async function fallback(options: {
  config: ModelsConfig; choices: Choice[]; prompt: string; cwd: string; readOnly: boolean;
  logPath: (choice: Choice, index: number, phase?: 'original' | 'clarification', cycle?: number) => string; execute: Execute;
  protectedRoots?: string[]; now?: () => number; unknownResetMs?: number;
  review?: { scope: ReviewScope; evidence?: { prompt: string; complete: boolean }; progress: ReviewProgress;
    save: (accepted?: { answer: string; decision: Decision }) => Promise<void> };
}): Promise<FallbackResult> {
  const now = options.now ?? Date.now;
  const resets: number[] = [], failures: string[] = [];
  let allLimited = true;
  const progress = options.review?.progress;
  const invalid = (reason: string): FallbackResult => ({ kind: 'failed', summary: 'PARKED_REVIEW: incomplete review; ' + reason });
  const parse = (selected: ReturnType<typeof reviewAnswer>) =>
    options.review && selected.decision && parseReview(selected.answer, options.review.scope)?.decision;
  if (progress?.quotaPause) {
    if (Date.parse(progress.quotaPause.wakeAt) > now()) return { kind: 'pause', ...progress.quotaPause };
    progress.cycle++;
    delete progress.quotaPause;
    await options.review!.save();
  }
  for (const [index, requested] of options.choices.entries()) {
    const choice = effectiveChoice(options.config, requested);
    const provider = options.config.models[choice.model].provider;
    const source = provider === 'agy' ? 'agy-result' :
      provider === 'deepseek-api' || provider === 'zai-api' ? 'api-message' : undefined;
    const isolated = provider === 'codex' || !!source;
    // Codex mixes tool output and quoted code into both streams. Only its
    // separate final-answer file can settle a successful review, including
    // a clarification or a replay of a compact checkpoint.
    const diagnosticsFor = (result: Result, prompt: string) =>
      options.review && provider === 'codex' && result.code === 0 && verdict(result.answer)
        ? '' : providerDiagnostics(result, prompt);
    const evidence = source ? options.review?.evidence : undefined;
    const context = evidence?.prompt ?? options.prompt;
    let attempt = progress?.attempts.find(a => a.cycle === progress.cycle && a.modelIndex === index);
    if (progress && !attempt) {
      attempt = { cycle: progress.cycle, modelIndex: index, original: {
        status: 'issued', log: options.logPath(choice, index, 'original', progress.cycle) } };
      progress.attempts.push(attempt);
      await options.review!.save();
    } else if (attempt?.original.status === 'issued') {
      allLimited = false;
      attempt.original.outcome = 'interrupted original invocation';
      await options.review!.save();
      failures.push(`${choice.model}: interrupted original invocation`);
      continue;
    }
    const invoke = async (record: ReviewInvocation | undefined, prompt: string, phase: 'original' | 'clarification') => {
      if (record?.status === 'completed') return record.result!;
      const command = modelCommand(options.config, choice, prompt, options.cwd,
        record?.log ?? options.logPath(choice, index, phase, progress?.cycle), options.readOnly, options.protectedRoots);
      if (command.zaiReview) command.zaiReview.phase = phase;
      if (command.deepseekReview) command.deepseekReview.phase = phase;
      let result: Result;
      try { result = await options.execute(command); }
      catch (error) {
        if (!source || (error instanceof Error && /^(Daemon stopping|PARKED_)/.test(error.message))) throw error;
        result = { code: 1, answer: '', output: '' };
      }
      if (record) {
        record.status = 'completed';
        // Codex, Neon and API reviews have a dedicated answer even when stderr
        // contains diagnostics. Only print-mode reviews reconstruct it from streams.
        const diagnostics = diagnosticsFor(result, prompt);
        record.result = isolated ? { code: result.code, answer: result.answer, output: '', stdout: '', stderr: diagnostics } :
          { code: result.code, answer: result.stdout === undefined && result.stderr === undefined ? result.answer : '',
            output: diagnostics, stdout: result.stdout, stderr: result.stderr };
        if (result.stdoutTruncated) record.result.stdoutTruncated = true;
        const selected = reviewAnswer(result, prompt, isolated);
        record.answerSource = source ?? selected.source;
        record.outcome = isLimited(diagnostics) ? 'restriction' :
          result.code !== 0 ? `exit ${result.code}` : evidence?.complete === false ?
          'context_incomplete' : parse(selected) || 'invalid REVIEW_JSON or VERDICT';
      }
      return result;
    };
    const result = await invoke(attempt?.original, context, 'original');
    // Preserve ordinary generation behavior.
    if (!source && !options.review && result.code === 0 && result.answer.trim()) return { kind: 'success', answer: result.answer };
    const diagnostics = diagnosticsFor(result, context);
    const limited = isLimited(diagnostics);
    const original = reviewAnswer(result, context, isolated);
    // Checkpoint the accepted answer together with the completed invocation.
    // A failed or contradictory invocation is never a pending decision.
    const decision = !limited && !result.code && !result.stdoutTruncated && evidence?.complete !== false && parse(original);
    await options.review?.save(decision ? { answer: original.answer, decision } : undefined);
    // An explicit CHANGES blocks fallback even if quota interrupted REVIEW_JSON.
    if (options.review && (limited || result.code !== 0) &&
        (original.decision === 'CHANGES' || reportedProblems(original.answer))) {
      return invalid('blocking decision from unsuccessful invocation');
    }
    allLimited &&= limited; // Only ORIGINAL invocations determine all-quota pause.
    if (limited) {
      failures.push(`${choice.model}: quota/usage restriction`);
      const reset = parseReset(diagnostics, options.config.models[choice.model].provider, now());
      if (reset) resets.push(reset);
      continue;
    }
    if (result.code !== 0) { failures.push(`${choice.model}: exit ${result.code}`); continue; }
    if (source && !result.answer.trim()) { failures.push(`${choice.model}: empty answer`); continue; }
    if (!options.review) { failures.push(`${choice.model}: empty answer or missing review scope`); continue; }
    if (evidence?.complete === false || result.stdoutTruncated) return invalid('context_incomplete');
    if (decision) return { kind: 'success', answer: original.answer, decision, answerSource: source ?? original.source };
    // A single same-model format correction is the entire budget. A
    // malformed answer must never become an invitation to seek approval
    // from the next reviewer, even on checkpoint replay.
    const prompt = clarificationPrompt(context, original.answer);
    if (!attempt!.clarification) {
      attempt!.clarification = { status: 'issued', log: options.logPath(choice, index, 'clarification', progress!.cycle) };
      await options.review.save();
    } else if (attempt!.clarification.status === 'issued') {
      attempt!.clarification.outcome = 'interrupted clarification (consumed)';
      await options.review.save();
      return invalid('interrupted clarification (consumed)');
    }
    const clarified = await invoke(attempt!.clarification, prompt, 'clarification');
    if (clarified.code || clarified.stdoutTruncated || isLimited(diagnosticsFor(clarified, prompt))) {
      await options.review.save();
      return invalid('clarification failed');
    }
    const selected = reviewAnswer(clarified, prompt, isolated);
    const corrected = parse(selected);
    if (!corrected || (corrected === 'APPROVE' && (reportedProblems(original.answer) ||
        inspectVerdict(original.answer).decisions.includes('CHANGES')))) {
      await options.review.save();
      return invalid('invalid REVIEW_JSON or VERDICT after one clarification');
    }
    await options.review.save({ answer: selected.answer, decision: corrected });
    return { kind: 'success', answer: selected.answer, decision: corrected, answerSource: source ?? selected.source };
  }
  const summary = failures.join('; ');
  if (allLimited && options.choices.length) {
    const pause = { summary, wakeAt: new Date(resets.length ? Math.min(...resets) :
      now() + (options.unknownResetMs ?? 15 * 60000)).toISOString() };
    if (progress) { progress.quotaPause = pause; await options.review!.save(); }
    return { kind: 'pause', ...pause };
  }
  return { kind: 'failed', summary: `All fallbacks exhausted: ${summary}` };
}

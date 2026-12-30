import { POLICY } from './dependencies';
import type { Task, Run } from './types';

export const MINUTE = 60_000;
export const RESERVE = 20 * MINUTE;
export const FIX_WINDOW = RESERVE + 25 * MINUTE;
export const COMMAND_LIMIT = 45 * MINUTE;

export function startRun(now: number): Run {
  return { policy: POLICY, startedAt: now, quotaMs: 0, calls: 0, checks: [], reviews: [], designRevisions: 0 };
}

// The wall clock keeps running across shutdown. Exclude only the explicit
// interval up to wakeAt, even if the daemon restarts much later.
export function budget(task: Task, now: number) {
  const run = task.run!;
  const elapsed = now - run.startedAt;
  // An early provider may already have reset while later fallbacks ran.
  // In that case no time was spent waiting. A clock rollback still fails.
  const since = run.waitSince;
  const wait = since === undefined ? 0 : Math.min(now, Math.max(since, Date.parse(task.wakeAt!))) - since;
  const active = elapsed - run.quotaMs - wait;
  if (![elapsed, active, run.quotaMs, wait].every(n => Number.isSafeInteger(n) && n >= 0)) {
    throw new Error('PARKED_TIME: invalid ticket clock');
  }
  return { active, elapsed, wait, remaining: Math.min(120 * MINUTE - active, 180 * MINUTE - elapsed) };
}

export function commandBudget(task: Task, now: number, model = false) {
  const ms = budget(task, now).remaining - (model ? RESERVE : 0);
  if (ms <= 0) throw new Error('PARKED_TIMEOUT: ticket time exhausted or reserved for validation and publication');
  return Math.min(COMMAND_LIMIT, ms);
}

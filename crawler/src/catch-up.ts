import cronSchedule from '../pm2-cron.cjs';
import { acquireRunLockWithRetry } from './run-lock';
import { dueSlots, type CollectionJob, type JobSchedule } from './collection-schedule';
import { backfillRetry, ScheduleState } from './schedule-state';
import { runCollectorJob } from './collector-job';
import { jobDefinition } from './collector-runners';
import { pruneScheduleCalls } from './schedule-worker';
import { reportExecutionError, catchUpEvent, publish } from './collector-events';
import type { CollectorStore } from './store';
import type { Cidr } from './egress';

export type CatchUpJobState = {
  job: CollectionJob | null;
  callId: string | null;
  finished: boolean;
};
export type CatchUpOptions = {
  signal: AbortSignal;
  trusted: Cidr[];
  onJob: (state: CatchUpJobState) => void;
};

const diagnostic = (event: Record<string, unknown>) => publish(event, line => console.error(line));

// A one-shot guard, not a scheduler: it holds the shared schedule lock only for
// the duration of the pass, follows the PM2 collector inventory, and lets the
// existing slot/watermark/UNIQUE rules merge any missed range into one run.
export async function runCatchUp(store: CollectorStore, options: CatchUpOptions) {
  const schedules = cronSchedule.pm2Schedules() as JobSchedule[];
  if (options.signal.aborted) return { outcome: 'interrupted', reason: 'shutdown' };
  let lock;
  try {
    // Bounded wait, not an indefinite cron wait: a resident scheduler or a
    // concurrent catch-up must cause this tick to skip, not to pile up.
    lock = await acquireRunLockWithRetry(store, 'schedule');
  } catch {
    throw new Error('schedule_lock_unavailable');
  }
  if (!lock.acquired) {
    diagnostic({ schema_version: 1, event: 'diagnostic',
      generated_at: new Date(store.now()).toISOString(),
      reason: 'catch_up_skipped', detail: 'schedule_locked', lock_reason: lock.reason });
    return { outcome: 'skipped', reason: lock.reason };
  }

  try {
    pruneScheduleCalls(store, store.now());
    let failed = false;
    const graceMs = (cronSchedule.graceMinutes() + 1) * 60_000;

    for (const schedule of schedules) {
      if (options.signal.aborted) break;
      const at = store.now();
      const state = new ScheduleState(store);
      const active = state.active(schedule.job);
      const due = schedule.enabled
        ? dueSlots(schedule, at, state.watermark(schedule.job))
        : undefined;

      const retry = !active && !due ? backfillRetry(store.db, schedule, at, graceMs) : undefined;
      if (!active && !due && !retry?.eligible) continue;
      if (at - dueSlots(schedule, at)!.target < graceMs) continue;

      // An existing parked/halted logical run already records its own reason;
      // do not create a duplicate call for it.
      if (active && active.status === 'halted') {
        diagnostic({ schema_version: 1, event: 'diagnostic',
          generated_at: new Date(at).toISOString(),
          reason: 'catch_up_skipped', detail: 'halted', job: schedule.job });
        continue;
      }
      if (active && active.next_at !== null && active.next_at > at) {
        diagnostic({ schema_version: 1, event: 'diagnostic',
          generated_at: new Date(at).toISOString(),
          reason: 'catch_up_skipped', detail: 'waiting_deadline',
          job: schedule.job, next_at: new Date(active.next_at).toISOString() });
        continue;
      }

      options.onJob({ job: schedule.job, callId: null, finished: false });
      let callId: string | null = null;
      let result: { outcome: string; reason: string };
      let definition;
      try {
        definition = jobDefinition(store, schedule.job, options.trusted, { pm2Job: true });
        result = await runCollectorJob(
          store,
          schedule,
          definition,
          { source: 'scheduled', catchUpGraceMs: graceMs, backfillRetryId: retry?.run.id, lock: { cronSignal: options.signal },
            onCall: id => { if (id) { callId = id; options.onJob({ job: schedule.job, callId: id, finished: false }); } } },
        );
        options.onJob({ job: schedule.job, callId, finished: true });
      } catch (error) {
        if (!definition) reportExecutionError(error, schedule.job, store.now(), undefined, active?.id ?? retry?.run.id);
        options.onJob({ job: schedule.job, callId, finished: true });
        result = { outcome: 'failed', reason: 'execution_error' };
      }

      if (['failed','partial_failure','halted','exhausted','interrupted'].includes(result.outcome)) failed = true;
      // A recovered pre-effect intent may cover a larger batch while retaining
      // its original immutable slot and ID. Report the range actually covered.
      const range = active && store.db.prepare('SELECT target_slot,slot_count FROM collection_schedule_batches WHERE run_id=?')
        .get(active.id) as { target_slot:number; slot_count:number } | undefined;
      publish(catchUpEvent(store.now(), { job: schedule.job, due: active ? undefined : due,
        active: active && range ? { ...active, ...range } : active ?? retry?.run, result, callId }),
        line => console.log(line));
    }
    return options.signal.aborted
      ? { outcome: 'interrupted', reason: 'shutdown' }
      : failed ? { outcome: 'partial_failure', reason: 'execution_error' }
        : { outcome: 'succeeded', reason: 'completed' };
  } finally {
    lock.lock.release();
  }
}

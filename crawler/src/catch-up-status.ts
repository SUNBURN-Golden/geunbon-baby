import { DatabaseSync } from 'node:sqlite';
import cronSchedule from '../pm2-cron.cjs';
import { dueSlots, kstTime, type JobSchedule } from './collection-schedule';
import { backfillRetry } from './schedule-state';
import { monitor } from './collector-monitor';

const activeSql = `SELECT * FROM collection_schedule_runs
  WHERE job=? AND status IN ('intent','running','pending','halted')
  ORDER BY engine_id IS NULL, created_at, id LIMIT 1`;

type ActiveRow = {
  status: string;
  target_slot: number | null;
  next_at: number | null;
};

// Read-only: uses a readOnly SQLite handle, takes no locks, creates no
// directory, WAL or migration. Times in the output are KST ISO strings.
export function catchUpStatus(file: string, now: number, dryRun = false) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout=2000');
    const version = Number((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version);
    if (version < 8) {
      return { schema_version: 1, generated_at: new Date(now).toISOString(),
        dry_run: dryRun, ok: false as const, reason: 'schema_unavailable' };
    }
    const effective = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='view' AND name='collection_schedule_results'").get();
    const table = effective ? 'collection_schedule_results' : 'collection_schedule_runs';
    const successAt = effective ? 'success_at' : 'finished_at';
    const schedules = cronSchedule.pm2Schedules() as JobSchedule[];
    const graceMs = (cronSchedule.graceMinutes() + 1) * 60_000;
    const jobs = schedules.map(s => {
      const active = db.prepare(activeSql).get(s.job) as ActiveRow | undefined;
      const watermark = (db.prepare(
        `SELECT max(target_slot) at FROM ${table} WHERE job=?`).get(s.job) as { at: number | null } | undefined)?.at;
      const success = db.prepare(
        `SELECT target_slot, ${successAt} AS finished_at FROM ${table}
         WHERE job=? AND target_slot IS NOT NULL AND status='succeeded' AND ${successAt} IS NOT NULL
         ORDER BY target_slot DESC LIMIT 1`).get(s.job) as { target_slot: number; finished_at: number | null } | undefined;
      const due = dueSlots(s, now, watermark ?? undefined);
      const retry = !active && !due ? backfillRetry(db, s, now, graceMs) : undefined;
      return {
        job: s.job,
        retry: retry ? {
          run_id: retry.run.id, target_slot: kstTime(retry.run.target_slot!), version: retry.run.version,
          failed_call_id: retry.failed_call_id, failed_at: kstTime(retry.failed_at),
          eligible_at: kstTime(retry.eligible_at), eligible: retry.eligible,
          attempts_used: retry.attempts_used, attempts_limit: retry.attempts_limit,
        } : null,
        last_success_at: success?.finished_at ? kstTime(success.finished_at) : null,
        last_success_slot: success?.target_slot ? kstTime(success.target_slot) : null,
        watermark: watermark ?? null,
        active: active ? { status: active.status, target_slot: active.target_slot,
          next_at: active.next_at } : null,
        due: due ? { first: kstTime(due.first), target: kstTime(due.target),
          count: due.count, version: due.version } : null,
      };
    });
    return {
      schema_version: 1,
      generated_at: new Date(now).toISOString(),
      dry_run: dryRun,
      ok: true as const,
      jobs,
      findings: monitor(db, schedules, now, undefined),
    };
  } finally {
    db.close();
  }
}

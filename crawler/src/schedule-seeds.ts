import type { CollectorStore } from './store';
import type { CollectionJob } from './collection-schedule';
import { ScheduleState } from './schedule-state';
import { storageDiagnostic } from '../storage-guard.mjs';

// Recompute from persisted leases, including a lease claimed by another process
// between the enqueue transaction and completion of the scheduling call.
export function refreshSeedCounts(store: CollectorStore, callId: string) {
  store.db.prepare(`UPDATE collection_schedule_calls SET counts=json_set(counts,
    '$.invocation.frontier_consumed', (SELECT count(*) FROM collection_schedule_seeds WHERE call_id=?1 AND consumed_at IS NOT NULL),
    '$.invocation.frontier_scanned', (SELECT count(*) FROM collection_schedule_seeds WHERE call_id=?1 AND scanned_at IS NOT NULL),
    '$.invocation.frontier_scan_ok', (SELECT count(*) FROM collection_schedule_seeds WHERE call_id=?1 AND status=200))
    WHERE id=?1 AND json_type(counts, '$.invocation.frontier_seeds')='integer'`).run({ '?1': callId });
}

export function claimScheduledSeed(store: CollectorStore, url: string, lease: string) {
  // Only the oldest waiting call gets this observation, even when the same
  // seed was included by several different jobs during the same outage.
  const row = store.db.prepare(`UPDATE collection_schedule_seeds SET lease=?, consumed_at=?
    WHERE rowid=(SELECT rowid FROM collection_schedule_seeds WHERE url=? AND lease IS NULL ORDER BY rowid LIMIT 1)
    RETURNING call_id`).get(lease, store.now(), url);
  if (!row) return;
  refreshSeedCounts(store, String(row.call_id));
  return store.db.prepare('SELECT job FROM collection_schedule_calls WHERE id=?').get(row.call_id)!.job as CollectionJob;
}

export function recordScheduledScan(store: CollectorStore, lease: string, status: number) {
  const job = store.transaction(() => {
    const row = store.db.prepare(`UPDATE collection_schedule_seeds SET scanned_at=?,status=?
      WHERE lease=? AND scanned_at IS NULL RETURNING call_id`).get(store.now(), status, lease);
    if (!row) return;
    const call = store.db.prepare('SELECT job,run_id FROM collection_schedule_calls WHERE id=?').get(row.call_id)!;
    if (status === 200) store.db.prepare(`UPDATE collection_schedule_batches SET first_scan_success_at=?
      WHERE run_id=? AND first_scan_success_at IS NULL`).run(store.now(), call.run_id);
    refreshSeedCounts(store, String(row.call_id));
    return call.job as CollectionJob;
  });
  if (job) publishSeedSummary(store, job);
}

export function publishSeedSummary(store: CollectorStore, job: CollectionJob) {
  try { new ScheduleState(store).writeSummary(job, 'finish'); }
  catch (error) { console.error('summary_write_failed', storageDiagnostic(error)); }
}

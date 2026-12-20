-- Preserve the original immutable claim and link subsequent work to its call.
-- One frontier lease can credit at most one scheduled call.
CREATE TABLE IF NOT EXISTS collection_schedule_seeds (
  call_id TEXT NOT NULL REFERENCES collection_schedule_calls(id) ON DELETE CASCADE,
  url TEXT NOT NULL,
  lease TEXT UNIQUE,
  consumed_at INTEGER,
  scanned_at INTEGER,
  status INTEGER,
  PRIMARY KEY (call_id, url)
);
CREATE INDEX IF NOT EXISTS collection_seed_pending ON collection_schedule_seeds(url) WHERE lease IS NULL;
-- Heartbeats also check categories that can have no events for days.
CREATE INDEX IF NOT EXISTS offer_metric_kind_time ON offer_metric_events(kind, at);

-- Retained after call pruning. A recovered, unstarted intent can cover a
-- larger missed range without changing its original identity or engine key.
CREATE TABLE IF NOT EXISTS collection_schedule_batches (
  run_id TEXT PRIMARY KEY REFERENCES collection_schedule_runs(id),
  target_slot INTEGER NOT NULL,
  slot_count INTEGER NOT NULL,
  first_scan_success_at INTEGER
);
-- Older calls only counted submitted seeds. Keep the original rows and
-- watermark but don't attribute a successful scan where none was recorded.
INSERT OR IGNORE INTO collection_schedule_batches(run_id,target_slot,slot_count)
  SELECT r.id,r.target_slot,r.slot_count FROM collection_schedule_runs r
  JOIN collection_schedule_calls c ON c.run_id=r.id
  WHERE r.status='succeeded' AND r.reason='completed' AND r.target_slot IS NOT NULL
    AND json_type(c.counts,'$.invocation.frontier_seeds')='integer';
CREATE VIEW IF NOT EXISTS collection_schedule_results AS
  SELECT r.id, r.job, r.version, r.first_slot, coalesce(b.target_slot, r.target_slot) AS target_slot,
         coalesce(b.slot_count, r.slot_count) AS slot_count, r.engine_key, r.engine_origin, r.engine_id,
         r.seeded, r.status, r.reason, r.next_at, r.created_at, r.finished_at,
         CASE WHEN r.status <> 'succeeded' THEN NULL
              WHEN r.reason = 'frontier_enqueued' OR b.run_id IS NOT NULL THEN b.first_scan_success_at
              ELSE r.finished_at END AS success_at
  FROM collection_schedule_runs r LEFT JOIN collection_schedule_batches b ON b.run_id = r.id;
PRAGMA user_version=12;

import { resolve } from 'node:path';

// Independent missed-slot catch-up entry point. It is intentionally not named
// local-worker.mjs or collector-scheduler.mjs so the collector process identity
// scan does not classify it as a resident service or job.
const args = process.argv.slice(2);
const diagnostic = (reason, extra = {}) => console.error(JSON.stringify({
  schema_version: 1, event: 'diagnostic',
  generated_at: new Date().toISOString(), reason, ...extra,
}));

try {
  const file = process.env.COLLECTOR_DB;
  if (!file || resolve(file) !== file) throw new Error('collector_db_required');

  // --status/--dry-run must never construct CollectorStore: no DB directory,
  // migration, WAL, external directory or lock file may be created.
  if (args.includes('--status') || args.includes('--dry-run')) {
    const { catchUpStatus } = await import('./src/catch-up-status.ts');
    const status = catchUpStatus(file, Date.now(), args.includes('--dry-run'));
    console.log(JSON.stringify(status));
    // An unavailable schema is a monitoring failure, not a clean status.
    if (status.ok === false) process.exitCode = 1;
  } else if (args.includes('catch-up')) {
    const { bootstrap } = await import('./collector-bootstrap.mjs');
    await bootstrap();
  } else {
    throw new Error('command_required');
  }
} catch (error) {
  diagnostic('catch_up_unavailable', {
    detail: error instanceof Error && error.message === 'collector_db_required'
      ? 'collector_db_required'
      : error instanceof Error && error.message === 'command_required'
        ? 'command_required'
        : 'internal_error',
  });
  process.exitCode = 1;
}

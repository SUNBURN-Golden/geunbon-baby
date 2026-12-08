import schedule from './pm2-cron.cjs';

// PM2 also launches these registrations on start/resurrect/manual restart. Only
// a start in a scheduled minute (plus a bounded dispatch grace) runs work.
// Every launch emits exactly one fixed diagnostic so an off-slot launch is
// distinguishable from a scheduled run in the application log.
const name = process.env.AGAMAJUNG_PM2_JOB;
const override = Number(process.env.AGAMAJUNG_PM2_SLOT_GRACE_MINUTES ?? 1);
const decision = schedule.slotDecision(name, new Date(),
  Number.isSafeInteger(override) && override >= 0 ? override : 1);
const diagnostic = {
  schema_version: 1,
  event: 'diagnostic',
  reason: decision.allowed ? 'cron_gate_allowed' : 'cron_gate_skipped',
  generated_at: new Date().toISOString(),
  job: Object.hasOwn(schedule.slots, name) ? name : null,
  kst_time: decision.kst_time,
  slots: decision.slots,
  matched_slot: decision.matched_slot,
  grace_minutes: decision.grace_minutes,
  pm_id: /^\d+$/.test(process.env.pm_id ?? '') ? Number(process.env.pm_id) : null,
  pid: process.pid,
  ppid: process.ppid,
  uptime_ms: Math.round(process.uptime() * 1000),
};
process.stderr.write(JSON.stringify(diagnostic) + '\n');
if (!decision.allowed) process.exit(0);

import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { expect, test } from 'vitest';

const require = createRequire(import.meta.url);
const schedule = require('../crawler/pm2-cron.cjs') as {
  slots: Record<string, string>;
  slotDecision(name: string, now: Date, grace?: number): {
    kst_minute: number; kst_time: string; slots: string[]; matched_slot: string | null;
    grace_minutes: number; allowed: boolean;
  };
  pm2Schedules(): { job: string; enabled: boolean; times: string[] }[];
  collectorSlotTimesFor(name: string): string[];
};

const at = (kst: string) => new Date(`2026-12-08T${kst}+09:00`);

test('slot decision is directional and bounded by the configured grace', () => {
  expect(schedule.slotDecision('agamajung-discover', at('09:20:00'))).toMatchObject({ allowed: true, matched_slot: '09:20', kst_time: '09:20' });
  expect(schedule.slotDecision('agamajung-discover', at('09:21:00')).allowed).toBe(true);
  expect(schedule.slotDecision('agamajung-discover', at('09:19:59')).matched_slot).toBeNull();
  expect(schedule.slotDecision('agamajung-discover', at('09:22:00')).allowed).toBe(false);
  expect(schedule.slotDecision('agamajung-collect', at('15:40:00')).allowed).toBe(true);
  expect(schedule.slotDecision('agamajung-collect', at('15:41:00')).allowed).toBe(true);
  expect(schedule.slotDecision('agamajung-collect', at('15:42:00')).allowed).toBe(false);
  expect(schedule.slotDecision('agamajung-discover-sources', at('10:05:00')).allowed).toBe(true);
  expect(schedule.slotDecision('agamajung-discover-sources', at('10:07:00')).allowed).toBe(false);
  expect(schedule.slotDecision('agamajung-backfill', at('03:30:00')).allowed).toBe(true);
  expect(schedule.slotDecision('agamajung-backfill', at('03:32:00')).allowed).toBe(false);
  // Grace is overrideable but cannot be negative or non-integer.
  expect(schedule.slotDecision('agamajung-discover', at('09:24:00'), 5).allowed).toBe(true);
  expect(schedule.slotDecision('agamajung-discover', at('09:26:00'), 5).allowed).toBe(false);
  expect(schedule.slotDecision('agamajung-discover', at('09:24:00'), -1).grace_minutes).toBe(1);
  // The Instagram worker has its own PM2 slot but is never a collector schedule.
  expect(schedule.slotDecision('agamajung-crawler', at('09:30:00'))).toMatchObject({ allowed: true, matched_slot: '09:30' });
  expect(schedule.slotDecision('unknown-job', at('09:20:00'))).toMatchObject({ allowed: false, slots: [] });
});

test('pm2 schedules expose the four collector jobs and never the Instagram worker', () => {
  expect(schedule.pm2Schedules()).toEqual([
    { job: 'discover', enabled: true, times: ['09:20', '15:20', '21:20'] },
    { job: 'collect', enabled: true, times: ['09:40', '15:40', '21:40'] },
    { job: 'discover-sources', enabled: true, times: ['10:05'] },
    { job: 'backfill-engine', enabled: true, times: ['03:30'] },
  ]);
  expect(schedule.pm2Schedules().some(s => s.job === 'instagram')).toBe(false);
});

function gate(kst: string, env: Record<string, string> = {}) {
  // Override Date before the gate module runs so the slot boundary is hermetic.
  const preload = 'data:text/javascript,' + encodeURIComponent(
    `globalThis.Date = class extends Date { constructor(...args) { super(...(args.length ? args : ['${at(kst).toISOString()}'])); } };`,
  );
  return spawnSync(process.execPath, ['--import', preload, 'crawler/pm2-cron-gate.mjs'], {
    encoding: 'utf8', timeout: 10000,
    env: { ...process.env, AGAMAJUNG_PM2_JOB: 'agamajung-discover', ...env },
  });
}

test('an off-slot launch emits one skip diagnostic, no start/result and exits 0', () => {
  const token = 'private-intake-token-value';
  const result = gate('09:40:00', { COLLECTOR_INTAKE_TOKEN: token, pm_id: '7' });
  expect(result.status).toBe(0);
  expect(result.stdout).toBe('');
  const lines = result.stderr.trim().split('\n');
  expect(lines).toHaveLength(1);
  const event = JSON.parse(lines[0]);
  expect(event).toMatchObject({
    schema_version: 1, event: 'diagnostic', reason: 'cron_gate_skipped',
    job: 'agamajung-discover', kst_time: '09:40', matched_slot: null, grace_minutes: 1, pm_id: 7,
  });
  expect(event.slots).toEqual(['09:20', '15:20', '21:20']);
  expect(Number.isSafeInteger(event.pid)).toBe(true);
  expect(Number.isSafeInteger(event.ppid)).toBe(true);
  expect(Number.isSafeInteger(event.uptime_ms)).toBe(true);
  expect(result.stderr).not.toContain(token);
  expect(result.stderr).not.toContain('http');
});

test('an in-slot launch emits one allow diagnostic and continues', () => {
  const result = gate('09:20:00', { pm_id: '' });
  expect(result.status).toBe(0);
  expect(result.stdout).toBe('');
  const lines = result.stderr.trim().split('\n');
  expect(lines).toHaveLength(1);
  const event = JSON.parse(lines[0]);
  expect(event).toMatchObject({
    reason: 'cron_gate_allowed', job: 'agamajung-discover', kst_time: '09:20', matched_slot: '09:20',
  });
  expect(event.pm_id).toBeNull();
});

test('slot grace can be widened by environment override', () => {
  const result = gate('09:24:00', { AGAMAJUNG_PM2_SLOT_GRACE_MINUTES: '5' });
  expect(JSON.parse(result.stderr.trim())).toMatchObject({ reason: 'cron_gate_allowed', matched_slot: '09:20', grace_minutes: 5 });
  const skipped = gate('09:26:00', { AGAMAJUNG_PM2_SLOT_GRACE_MINUTES: '5' });
  expect(JSON.parse(skipped.stderr.trim())).toMatchObject({ reason: 'cron_gate_skipped' });
});

test('an unknown job name is skipped without slot minutes', () => {
  const result = gate('09:20:00', { AGAMAJUNG_PM2_JOB: 'not-a-job' });
  expect(result.status).toBe(0);
  const event = JSON.parse(result.stderr.trim());
  expect(event).toMatchObject({ reason: 'cron_gate_skipped', job: null, slots: [] });
});

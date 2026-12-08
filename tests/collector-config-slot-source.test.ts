import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { expect, test, vi } from 'vitest';

const require = createRequire(import.meta.url);
const schedule = require('../crawler/pm2-cron.cjs') as {
  slots: Record<string, string>;
  pm2Schedules(): { job: string; enabled: boolean; times: string[] }[];
  collectorSlotTimesFor(name: string): string[];
  collectorSlotTimes(): string[];
};
const ecosystem = require('../crawler/ecosystem.all.config.cjs') as {
  inventory: { name: string; cron_restart?: string }[];
};

const commandByApp: Record<string, string> = {
  'agamajung-discover': 'discover',
  'agamajung-collect': 'collect',
  'agamajung-discover-sources': 'discover-sources',
  'agamajung-backfill': 'backfill-engine',
};

test('PM2 schedules agree with the resident config times while keeping their own enabled flags', () => {
  const config = JSON.parse(readFileSync(new URL('../crawler/config/schedule.json', import.meta.url), 'utf8')) as {
    jobs: { job: string; enabled: boolean; times: string[] }[];
  };
  for (const scheduled of schedule.pm2Schedules()) {
    const configured = config.jobs.find(job => job.job === scheduled.job);
    expect(configured, scheduled.job).toBeDefined();
    expect(scheduled.times).toEqual(configured!.times);
    // PM2 runs discover-sources/backfill daily even though the resident config disables them.
    expect(scheduled.enabled).toBe(true);
  }
  expect(config.jobs.find(job => job.job === 'discover-sources')!.enabled).toBe(false);
  expect(config.jobs.find(job => job.job === 'backfill-engine')!.enabled).toBe(false);
});

test('PM2 schedules match the ecosystem collector app cron expressions', () => {
  for (const entry of ecosystem.inventory) {
    const job = commandByApp[entry.name];
    if (!job) continue;
    expect(schedule.slots[entry.name], entry.name).toBeDefined();
    const scheduled = schedule.pm2Schedules().find(s => s.job === job)!;
    expect(scheduled.times).toEqual(schedule.collectorSlotTimesFor(entry.name));
    expect(entry.cron_restart).toBe(schedule.slots[entry.name]);
  }
  // The Instagram worker is a separate PM2 entry and never a catch-up job.
  expect(ecosystem.inventory.some(entry => entry.name === 'agamajung-crawler')).toBe(false);
});

test('collectorSlotTimes reads the same per-app source as collectorSlotTimesFor', () => {
  for (const name of Object.keys(commandByApp)) {
    vi.stubEnv('AGAMAJUNG_PM2_JOB', name);
    expect(schedule.collectorSlotTimes()).toEqual(schedule.collectorSlotTimesFor(name));
  }
});

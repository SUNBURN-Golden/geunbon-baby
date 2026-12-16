import { expect, test } from 'vitest';
import { evaluateSupplyAlerts, supplyThresholds } from '../lib/supply-alerts';

const now = Date.UTC(2026, 11, 16);
const defaults = supplyThresholds({});
const ago = (ms: number) => new Date(now - ms).toISOString();

test('thresholds accept zero and fall back on invalid settings', () => {
  expect(defaults).toEqual({ low_supply: 3, stale_verification_hours: 12 });
  expect(supplyThresholds({ SUPPLY_LOW_THRESHOLD: '-1', SUPPLY_STALE_VERIFICATION_HOURS: '6h' })).toEqual(defaults);
  expect(supplyThresholds({ SUPPLY_LOW_THRESHOLD: '0', SUPPLY_STALE_VERIFICATION_HOURS: '4' }))
    .toEqual({ low_supply: 0, stale_verification_hours: 4 });
});

test.each([
  [0, 0, true, false],
  [3, 0, true, false],
  [3, 1, true, true],
  [4, 1, false, false],
  [4, 2, false, true],
  [6, 3, false, false],
  [9, 5, false, true],
] as const)('live %i, expiring %i', (live, expiring, low_supply, evidence_expiring) => {
  expect(evaluateSupplyAlerts({
    live_deals: live, expiring_within_6h: expiring, last_verification_success_at: ago(0),
  }, defaults, now)).toEqual({ low_supply, evidence_expiring, stale_verification: false });
});

test.each([
  [null, true], ['invalid', true], [ago(12 * 3_600_000), false], [ago(12 * 3_600_000 + 1), true],
] as const)('verification freshness at %s', (last, stale) => {
  expect(evaluateSupplyAlerts({
    live_deals: 5, expiring_within_6h: 0, last_verification_success_at: last,
  }, defaults, now).stale_verification).toBe(stale);
});

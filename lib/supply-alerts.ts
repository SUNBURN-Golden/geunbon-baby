import type { Env } from './db';

export type SupplyConfig = Pick<Env, 'SUPPLY_LOW_THRESHOLD' | 'SUPPLY_STALE_VERIFICATION_HOURS'>;

function threshold(value: string | undefined, fallback: number) {
  return value && /^\d+$/.test(value) && Number.isSafeInteger(Number(value)) ? Number(value) : fallback;
}

export function supplyThresholds(env: SupplyConfig) {
  return {
    low_supply: threshold(env.SUPPLY_LOW_THRESHOLD, 3),
    stale_verification_hours: threshold(env.SUPPLY_STALE_VERIFICATION_HOURS, 12),
  };
}

export type SupplyMetrics = {
  live_deals: number;
  expiring_within_6h: number;
  last_verification_success_at: string | null;
};

export function evaluateSupplyAlerts(metrics: SupplyMetrics, thresholds: ReturnType<typeof supplyThresholds>, nowMs: number) {
  const { live_deals: live, expiring_within_6h: expiring, last_verification_success_at: last } = metrics;
  const lastMs = last ? Date.parse(last) : NaN;
  return {
    low_supply: live <= thresholds.low_supply,
    evidence_expiring: expiring > 0 && (live - expiring < thresholds.low_supply || expiring * 2 > live),
    stale_verification: !Number.isFinite(lastMs) || nowMs - lastMs > thresholds.stale_verification_hours * 3_600_000,
  };
}

import { evaluateSupplyAlerts, supplyThresholds, type SupplyConfig, type SupplyMetrics } from './supply-alerts';
import { activeStart, officialProofExpiry, publicDealApprovalExpiry, publicDealEligibility, verifiedActive } from './verified-deal-sql';

const EXPIRY_WINDOW_MS = 6 * 3_600_000;

// D1 records successful verification receipts at created_at, even before publication.
// observed_at dates the offer capture. Exclude synthetic history imports (history-write.ts)
// so loading old observations cannot reset the verification clock.
export async function supplyStatus(db: D1Database, env: SupplyConfig, nowMs = Date.now()) {
  const now = new Date(nowMs).toISOString();
  const horizon = new Date(nowMs + EXPIRY_WINDOW_MS).toISOString();
  const metrics = await db.prepare(`
    WITH clock(as_of, horizon) AS (VALUES (?, ?))
    SELECT COUNT(*) AS live_deals,
      COUNT(*) FILTER (WHERE MIN(${officialProofExpiry('d.price_checked_at')},
        (${publicDealApprovalExpiry('d', 'clock.as_of')})) <= clock.horizon) AS expiring_within_6h,
      (SELECT MAX(created_at) FROM deal_price_evidence
       WHERE outcome = 'verified' AND target_id NOT GLOB 'history:*') AS last_verification_success_at
    FROM clock CROSS JOIN deals AS d INDEXED BY verified_deal_ending
    WHERE ${verifiedActive} AND d.ends_at >= clock.as_of AND ${activeStart} <= clock.as_of
      AND ${publicDealEligibility('d', 'clock.as_of')}`)
    .bind(now, horizon).first<SupplyMetrics>();
  if (!metrics) throw new Error('Supply metrics unavailable');
  const thresholds = supplyThresholds(env);
  const alerts = evaluateSupplyAlerts(metrics, thresholds, nowMs);
  const status = { as_of: now, ...metrics, thresholds, alerts, supply: !metrics.live_deals ? 'empty' : alerts.low_supply ? 'low' : 'available' };
  if (Object.values(alerts).some(Boolean)) {
    console.warn(JSON.stringify({ event: 'deal_supply_alert', ...status }));
  }
  return status;
}

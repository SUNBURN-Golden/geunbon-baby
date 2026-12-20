import { assessPriceEvidence, digest, identityToken, instant, isOfficialPriceScope, officialScopeKey, type OfficialPriceScope, type PriceEvidence } from '../shared/deal-price-evidence';

export function officialPriceGuard(evidence: PriceEvidence | null, now = Date.now()) {
  if (!evidence?.official) return { sql: '1', values: [] };
  if (!evidence.official_approval) return { sql: '0', values: [] };
  const { id, revision } = evidence.official_approval;
  const { url, observed_at } = evidence.official.source;
  const config = assessPriceEvidence(evidence).facts?.configuration;
  return {
    sql: `EXISTS (SELECT 1 FROM official_price_approvals a, json_each(a.scopes) s
       WHERE json_extract(s.value,'$.url') = ? AND json_extract(s.value,'$.id') = ?
       AND json_extract(s.value,'$.revision') = ?
       AND json_extract(s.value,'$.variant') IS ?
       AND json_extract(s.value,'$.approved_at') <= ?
       AND json_extract(s.value,'$.expires_at') > ?
       AND json_extract(s.value,'$.expires_at') > ?
       ${config ? "AND json_extract(s.value,'$.brand') = ? AND json_extract(s.value,'$.model') = ?" : ''})`,
    values: [url, id, revision, evidence.official_approval.variant ? JSON.stringify(evidence.official_approval.variant) : null, observed_at, observed_at, new Date(now).toISOString(), ...(config ? [identityToken(config.brand), identityToken(config.model)] : [])],
  };
}

export async function officialPriceAllowed(db: D1Database, evidence: PriceEvidence | null) {
  if (!evidence?.official) return true;
  const guard = officialPriceGuard(evidence);
  return !!await db.prepare(`SELECT 1 WHERE ${guard.sql}`).bind(...guard.values).first();
}

// A partial revocation leaves a non-empty snapshot. An approval that disappeared
// before its expiry must stay removed until an operator explicitly restores it.
export async function revokedOfficialVariants(db: D1Database, revision: string) {
  const rows = await db.prepare(`WITH snapshots AS (
      SELECT observed_at, scopes, lead(observed_at) OVER (ORDER BY observed_at) AS replaced
      FROM history_price_authority WHERE observed_at <= ?
    ), entries AS (
      SELECT observed_at, replaced, json_extract(s.value,'$.expires_at') AS expires,
        json_extract(s.value,'$.url') AS url, json_extract(s.value,'$.variant.id') AS variant
      FROM snapshots, json_each(scopes) AS s
    ), ranked AS (
      SELECT *, row_number() OVER (PARTITION BY url, variant ORDER BY observed_at DESC) AS position FROM entries
    ) SELECT url, variant FROM ranked WHERE position=1 AND replaced < expires`)
    .bind(revision).all<{ url: string; variant: string | null }>();
  return rows.results.map(({ url, variant }) => JSON.stringify([url, variant]));
}

export async function syncOfficialPriceScopes(db: D1Database, input: unknown) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return 'invalid_source_approvals';
  const { observed_at, scopes, revoke_at_revision, expected_revision } = input as Record<string, unknown>;
  if (!instant(observed_at) || Date.parse(observed_at) > Date.now() + 60_000 || !Array.isArray(scopes) || scopes.length > 100 ||
      (expected_revision !== undefined && (revoke_at_revision !== undefined ||
        expected_revision !== null && (!instant(expected_revision) || expected_revision >= observed_at))) ||
      (revoke_at_revision === undefined ? !scopes.length : !instant(revoke_at_revision) || revoke_at_revision >= observed_at) ||
      !scopes.every(scope => isOfficialPriceScope(scope) && scope.approved_at <= observed_at && scope.expires_at > observed_at &&
        scope.brand === identityToken(scope.brand) && scope.model === identityToken(scope.model)) ||
      new Set(scopes.map(officialScopeKey)).size !== scopes.length) return 'invalid_source_approvals';
  const body = JSON.stringify(scopes);
  if (revoke_at_revision !== undefined) {
    const previous = await db.prepare('SELECT scopes FROM official_price_approvals WHERE id=1 AND observed_at=?')
      .bind(revoke_at_revision).first<{ scopes: string }>();
    if (!previous || !scopes.every(scope => (JSON.parse(previous.scopes) as unknown[]).some(old => JSON.stringify(scope) === JSON.stringify(old)))) {
      const already = await db.prepare('SELECT 1 FROM official_price_approvals WHERE id=1 AND observed_at=? AND scopes=?').bind(observed_at,body).first();
      return already ? null : 'stale_source_approvals';
    }
    const changed = await db.prepare('UPDATE official_price_approvals SET observed_at=?,scopes=? WHERE id=1 AND observed_at=?')
      .bind(observed_at,body,revoke_at_revision).run();
    return changed.meta.changes ? null : 'stale_source_approvals';
  }
  // Automatic compare-and-swap writes can add approvals or replace expired ones.
  // Only an explicit operator action can remove active scopes or undo revocations.
  if (typeof expected_revision === 'string') {
    const snapshot = await db.prepare('SELECT scopes FROM official_price_approvals WHERE id=1 AND observed_at=?')
      .bind(expected_revision).first<{ scopes: string }>();
    if (snapshot) {
      const current = JSON.parse(snapshot.scopes) as OfficialPriceScope[];
      const revoked = new Set(await revokedOfficialVariants(db, expected_revision));
      if (!current.length || scopes.some(scope => revoked.has(officialScopeKey(scope))) ||
          current.some(old => old.expires_at > observed_at && !scopes.some(scope => JSON.stringify(scope) === JSON.stringify(old))))
        return 'stale_source_approvals';
    }
  }
  const result = expected_revision === null ? await db.prepare(
    'INSERT INTO official_price_approvals (id,observed_at,scopes) VALUES (1,?,?) ON CONFLICT(id) DO NOTHING').bind(observed_at, body).run()
    : expected_revision !== undefined ? await db.prepare(
      'UPDATE official_price_approvals SET observed_at=?,scopes=? WHERE id=1 AND observed_at=?').bind(observed_at, body, expected_revision).run()
    : await db.prepare(`INSERT INTO official_price_approvals (id,observed_at,scopes) VALUES (1,?,?)
    ON CONFLICT(id) DO UPDATE SET observed_at=excluded.observed_at, scopes=excluded.scopes
    WHERE excluded.observed_at > official_price_approvals.observed_at`).bind(observed_at, body).run();
  if (result.meta.changes) return null;
  const replay = await db.prepare('SELECT 1 FROM official_price_approvals WHERE id = 1 AND observed_at = ? AND scopes = ?').bind(observed_at, body).first();
  return replay ? null : 'stale_source_approvals';
}

export async function officialScopeReceipt(input: { observed_at: string; scopes: unknown[] }, site: string) {
  return { site, revision: input.observed_at, digest: await digest(JSON.stringify(input.scopes)), scopes: input.scopes.length };
}

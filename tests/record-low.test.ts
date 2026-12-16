import { DatabaseSync } from 'node:sqlite';
import { expect, test } from 'vitest';
import { recordLowCtes } from '../lib/record-low';

test.each([
  ['first observation', 100, 100, 'kit', 0, 0],
  ['strictly lower', 90, 100, 'kit', 1, 1],
  ['tied minimum', 100, 100, 'kit', 1, 1],
  ['higher', 110, 100, 'kit', 1, 0],
  ['missing current amount', null, 100, 'kit', 1, 0],
  ['missing prior amount', 100, null, 'kit', 1, 0],
  ['uncertain composition', 100, 100, null, 1, 0],
  ['different composition', 100, 100, 'single', 1, 0],
  ['simultaneous rounds', 90, 100, 'kit', 2, 0],
] as const)('%s', (_, amount, prior, configuration, priorOpening, expected) => {
  const db = new DatabaseSync(':memory:');
  try {
    const result = db.prepare(`WITH
      matching(id, version, price_evidence_id, price, closing) AS (VALUES (2,1,2,?1,4)),
      deals(id, version, seller_id, status) AS (VALUES (1,1,1,'published'), (2,1,1,'published')),
      deal_price_history(deal_id, deal_version, price_evidence_id, deal_price_krw, configuration_key, published_at, opened_at) AS (
        SELECT 1,1,1,?2,'kit',1,1 WHERE ?4>0
        UNION ALL SELECT 2,1,2,?1,?3,2,2
      ),
      deal_round_reviews(deal_id, deal_version, round_id) AS (VALUES (1,1,1), (2,1,2)),
      seller_rounds(id, seller_id, opened_at) AS (VALUES (1,1,?4), (2,1,2)),
      invalidated_publication_proofs(deal_id, price_evidence_id) AS (SELECT NULL,NULL WHERE 0),
      ${recordLowCtes('3')}
      SELECT COUNT(*) AS n FROM lows`).get({ '?1': amount, '?2': prior, '?3': configuration, '?4': priorOpening });
    expect(result?.n).toBe(expected);
  } finally { db.close(); }
});

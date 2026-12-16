import { ROUND_LINK, validPublicationProof } from './deal-evidence-sql';

// matching supplies active candidates, either a home selection or one card.
// Any valid cheaper publication blocks a low, but only distinct, unambiguous
// rounds can establish a comparison. Ties with the minimum qualify.
export function recordLowCtes(asOf: string) {
  return `comparable AS MATERIALIZED (
  SELECT a.*, h.configuration_key, h.opened_at, sr.id AS round_id, sr.opened_at AS round_opening
  FROM matching AS a
  CROSS JOIN deals AS d ON d.id = a.id
  LEFT JOIN deal_price_history h ON h.deal_id=a.id AND h.deal_version=a.version
    AND h.price_evidence_id=a.price_evidence_id AND h.published_at<=${asOf} AND ${validPublicationProof('h')}
  ${ROUND_LINK}
),
target_configurations AS (
  SELECT DISTINCT configuration_key FROM comparable
  WHERE configuration_key IS NOT NULL AND round_opening <= ${asOf}
),
history AS MATERIALIZED (
  SELECT h.configuration_key, h.deal_price_krw AS price, sr.id AS round_id, sr.opened_at AS round_opening
  FROM target_configurations AS target
  CROSS JOIN deal_price_history AS h ON h.configuration_key = target.configuration_key
  CROSS JOIN deals AS d ON d.id = h.deal_id AND d.status = 'published'
  LEFT JOIN deal_round_reviews rr ON rr.deal_id=h.deal_id AND rr.deal_version=h.deal_version
  LEFT JOIN seller_rounds sr ON sr.id=rr.round_id AND sr.seller_id=d.seller_id
  WHERE h.published_at<=${asOf} AND ${validPublicationProof('h')}
),
configuration_lows AS (
  SELECT configuration_key, MIN(price) AS lowest FROM history GROUP BY configuration_key
),
round_prices AS MATERIALIZED (
  SELECT configuration_key, round_id, round_opening
  FROM history WHERE round_opening<=${asOf}
  GROUP BY configuration_key, round_id HAVING MIN(price)=MAX(price)
),
lows AS (
  SELECT a.id, a.closing FROM comparable AS a
  JOIN configuration_lows AS low ON low.configuration_key=a.configuration_key AND low.lowest=a.price
  JOIN round_prices AS own ON own.configuration_key=a.configuration_key AND own.round_id=a.round_id
  WHERE EXISTS (
    SELECT 1 FROM round_prices AS prior
    WHERE prior.configuration_key=a.configuration_key AND prior.round_id<>a.round_id
      AND prior.round_opening<a.round_opening
  )
)`;
}

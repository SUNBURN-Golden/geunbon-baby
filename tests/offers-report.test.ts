import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { PRICE_MODELS } from '../shared/deal-price-evidence';
import { collectorProviders } from '../crawler/src/offers/collector-providers';
import { offerConfig } from '../crawler/src/offers/config';
import { emptyExtraction, evaluateProduct, prepareProductRegions } from '../crawler/src/offers/evidence';
import { exportOfferMetrics, offerActivity, offerEvent } from '../crawler/src/offers/metrics';
import { PRODUCT_OUTPUT_SCHEMA } from '../crawler/src/offers/providers';
import { OfferReport } from '../crawler/src/offers/report';
import type { OfferTransport } from '../crawler/src/offers/transport';
import { loadGeunbonCatalog } from '../crawler/src/deepseek-web/catalog';
import { temporaryOfferStore } from './helpers/offer-store';

const source = 'https://example.com/product';
const text = '공구가: 120,000원';
const input = { system: 'test', user: JSON.stringify({ text, source }), schema: PRODUCT_OUTPUT_SCHEMA };
const blank = { price: null, amount: null, deadline: null, orders_open: null, configuration: null, identity: null };
const reading = { ...blank, price: { start: 0, quote: text }, amount: 120000 };
const content = (price = {}) => JSON.stringify({ metadata: emptyExtraction, price_reading: { ...blank, ...price } });

test('counts real requests and their tokens separately from parse, quote and empty-reading failures', async () => {
  let clock = Date.parse('2026-11-22T00:00:00Z');
  const fixture = temporaryOfferStore(() => clock);
  try {
    vi.stubEnv('EXTRACTION_PROVIDER', 'deepseek');
    vi.stubEnv('DEEPSEEK_API_KEY', 'fixture');
    const report = new OfferReport(fixture.dir, 'run', 'cycle');
    const responses = [
      ['response_invalid_json', 'private-invalid'],
      ['response_model_mismatch', content(), 'untrusted-model'],
      ['response_incomplete', content(), undefined, 'length'],
      ['metadata_schema_invalid', JSON.stringify({ metadata: { private: 'private-value' }, price_reading: blank })],
      ['price_schema_invalid', content({ amount: 'private-amount' })],
      ['configuration_identity_invalid', content({ identity: {} })],
      ['unsupported_quote', content({ ...reading, price: { ...reading.price, start: 1 } })],
      ['empty_reading', content()],
      [null, content(reading)],
    ] as const;
    let body = '';
    const transport = vi.fn<OfferTransport>(async url => ({
      finalUrl: url, body, headers: {}, bytes: Buffer.from(body), cookies: [], status: 200,
    }));
    const complete = collectorProviders(fixture.store, offerConfig(), transport, outcome => report.model(outcome));
    for (const [error, message, model = PRICE_MODELS[0], finish_reason = 'stop'] of responses) {
      body = JSON.stringify({ model, choices: [{ finish_reason, message: { content: message } }],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } });
      const read = complete('extraction', input, { run: 'run', cycle: 'cycle', family: 'carrier', evidence: 'offer' });
      if (error && !['unsupported_quote', 'empty_reading'].includes(error)) await expect(read).rejects.toThrow(error);
      else await expect(read).resolves.toHaveProperty('model', model);
    }
    report.prefilter('bouncer', ['title_only', 'missing_offer_price']);
    report.model({ run: 'run', cycle: 'cycle', role: 'extraction', provider: PRICE_MODELS[0], family: 'carrier',
      attempted: false, error: 'offer_provider_budget', tokens: null, fallback_reason: null });
    const summary = report.heartbeat();
    expect(summary.calls_attempted).toBe(9);
    expect(summary.product_families.carrier).toMatchObject({ extraction_attempted: 9, extraction_parsed: 3,
      extraction_with_supported_price: 1, verification_attempted: 0 });
    expect(summary.product_families.bouncer).toMatchObject({ discovered: 1, prefilter_rejected_by_reason: { title_only: 1 },
      extraction_attempted: 0 });
    expect(summary.providers[PRICE_MODELS[0]]).toMatchObject({ error_tokens: 120, success_tokens: 15, tokens: 135 });
    report.finish();
    report.advance('new');
    expect(report.heartbeat().product_families).toEqual({});
    const outcomes = readFileSync(join(fixture.dir, 'outcomes.jsonl'), 'utf8');
    expect(outcomes).not.toMatch(/private|untrusted-model|120,000/);
    expect(outcomes.trim().split('\n').map(line => JSON.parse(line).error)).toEqual([...responses.map(r => r[0]), 'offer_provider_budget']);
    expect(JSON.parse(readFileSync(join(fixture.dir, 'cycle-audit.jsonl'), 'utf8')).product_families).toEqual(summary.product_families);
    clock += 3_600_000;
    exportOfferMetrics(fixture.store, fixture.dir);
    expect(JSON.parse(readFileSync(join(fixture.dir, 'metrics-hourly.jsonl'), 'utf8')).models[PRICE_MODELS[0]])
      .toMatchObject({ calls: 9, success_tokens: 15, error_tokens: 120 });
  } finally { fixture.close(); }
});

test('failed extraction does not report a verifier outage before the second call', () => {
  const [region] = prepareProductRegions('<main><h1>바운서 공구</h1><p>공구가: 120,000원</p></main>', source);
  const result = evaluateProduct({ region, extraction: null, verification: null, catalog: null,
    discovery: loadGeunbonCatalog(), checkedAt: new Date().toISOString(), live: 'live', now: Date.now(), priceEvidence: null });
  expect(result.failures).toContain('deepseek_unavailable');
  expect(result.failures).not.toContain('qwen_unavailable');
  expect(result.facts).toBeNull();
});

test('fresh heartbeats and a restart cannot reset the scan or verification clocks', () => {
  let clock = Date.now();
  const fixture = temporaryOfferStore(() => clock);
  try {
    offerEvent(fixture.store, 'scan', 'scan', {});
    offerEvent(fixture.store, 'read', 'verification', { product: 'fixture' });
    expect(offerActivity(fixture.store).activity_alerts).toEqual({ scan_stalled: false, verification_stalled: false, no_verified_offers: true });
    clock += 2 * 3_600_000;
    fixture.reopen();
    expect(offerActivity(fixture.store).activity_alerts.scan_stalled).toBe(true);
    clock += 10 * 3_600_000;
    offerEvent(fixture.store, 'scan-next', 'scan', {});
    expect(offerActivity(fixture.store).activity_alerts).toMatchObject({ scan_stalled: false, verification_stalled: true });
  } finally { fixture.close(); }
});

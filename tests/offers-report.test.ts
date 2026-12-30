import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { CODEX_MODEL, PRICE_READERS } from '../shared/deal-price-evidence';
import * as codex from '../crawler/src/offers/codex';
import { collectorProviders } from '../crawler/src/offers/collector-providers';
import { offerConfig } from '../crawler/src/offers/config';
import { emptyExtraction, evaluateProduct, prepareProductRegions } from '../crawler/src/offers/evidence';
import { exportOfferMetrics, offerActivity, offerEvent } from '../crawler/src/offers/metrics';
import { PRODUCT_OUTPUT_SCHEMA } from '../crawler/src/offers/providers';
import { OfferReport } from '../crawler/src/offers/report';
import { loadGeunbonCatalog } from '../crawler/src/deepseek-web/catalog';
import { temporaryOfferStore } from './helpers/offer-store';

const source = 'https://example.com/product';
const text = '공구가: 120,000원';
const input = { system: 'test', user: JSON.stringify({ text, source }), schema: PRODUCT_OUTPUT_SCHEMA };
const blank = { price: null, amount: null, deadline: null, orders_open: null, configuration: null, identity: null };
const reading = { ...blank, price: { start: 0, quote: text }, amount: 120000 };
const content = (price = {}) => JSON.stringify({ metadata: emptyExtraction, price_reading: { ...blank, ...price } });

test('Codex extraction counts parsed readings separately from supported prices and charges every attempt', async () => {
  const fixture = temporaryOfferStore(() => Date.parse('2026-11-22T00:00:00Z'));
  try {
    const report = new OfferReport(fixture.dir, 'run', 'cycle');
    const responses = [
      content({ amount: 'private-amount' }),
      content({ ...reading, price: { ...reading.price, start: 1 } }),
      content(),
      content(reading),
    ];
    vi.spyOn(codex, 'codexClient').mockReturnValue(async () => ({
      ...PRICE_READERS[0], content: responses.shift()!, finish_reason: 'stop',
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    }));
    const complete = collectorProviders(fixture.store, offerConfig(), vi.fn(), outcome => report.model(outcome));
    const read = () => complete('extraction', input, { run: 'run', cycle: 'cycle', family: 'carrier', evidence: 'offer' });
    await expect(read()).rejects.toThrow('price_schema_invalid');
    for (let i = 0; i < 3; i++) await expect(read()).resolves.toHaveProperty('model', CODEX_MODEL);
    const summary = report.heartbeat();
    expect(summary.product_families.carrier).toMatchObject({ extraction_attempted: 4, extraction_parsed: 3,
      extraction_with_supported_price: 1, verification_attempted: 0 });
    expect(summary.providers[CODEX_MODEL]).toMatchObject({ error_tokens: 45, success_tokens: 15, tokens: 60 });
  } finally { fixture.close(); }
});

test('counts Astra medium requests and their tokens separately from parse, quote and empty-reading failures', async () => {
  let clock = Date.parse('2026-11-22T00:00:00Z');
  const fixture = temporaryOfferStore(() => clock);
  try {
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
    const client = vi.fn<ReturnType<typeof codex.codexClient>>();
    vi.spyOn(codex, 'codexClient').mockReturnValue(client);
    const complete = collectorProviders(fixture.store, offerConfig(), vi.fn(), outcome => report.model(outcome));
    for (const [error, message, model = CODEX_MODEL, finish_reason = 'stop'] of responses) {
      client.mockResolvedValueOnce({ model, reasoning_effort: 'medium', finish_reason, content: message,
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } });
      const read = complete('verification', input, { run: 'run', cycle: 'cycle', family: 'carrier', evidence: 'offer' });
      if (error && !['unsupported_quote', 'empty_reading'].includes(error)) await expect(read).rejects.toThrow(error);
      else await expect(read).resolves.toHaveProperty('model', model);
    }
    report.prefilter('bouncer', ['title_only', 'missing_offer_price']);
    report.model({ run: 'run', cycle: 'cycle', role: 'verification', provider: CODEX_MODEL, reasoning_effort: 'medium', family: 'carrier',
      attempted: false, error: 'offer_provider_budget', tokens: null, fallback_reason: null });
    const summary = report.heartbeat();
    expect(summary.calls_attempted).toBe(9);
    expect(summary).toMatchObject({ verification_provider: 'codex', verification_model: CODEX_MODEL, verification_reasoning_effort: 'medium' });
    expect(summary.providers[CODEX_MODEL].by_effort.medium).toMatchObject({ attempted: 9, tokens: 135 });
    expect(summary.product_families.carrier).toMatchObject({ verification_attempted: 9, verification_succeeded: 1, extraction_attempted: 0 });
    expect(summary.product_families.bouncer).toMatchObject({ discovered: 1, prefilter_rejected_by_reason: { title_only: 1 },
      extraction_attempted: 0 });
    expect(summary.providers[CODEX_MODEL]).toMatchObject({ error_tokens: 120, success_tokens: 15, tokens: 135 });
    report.finish();
    report.advance('new');
    expect(report.heartbeat().product_families).toEqual({});
    const outcomes = readFileSync(join(fixture.dir, 'outcomes.jsonl'), 'utf8');
    expect(JSON.parse(outcomes.split('\n')[0])).toMatchObject({ provider: CODEX_MODEL, reasoning_effort: 'medium' });
    expect(outcomes).not.toMatch(/private|untrusted-model|120,000/);
    expect(outcomes.trim().split('\n').map(line => JSON.parse(line).error)).toEqual([...responses.map(r => r[0]), 'offer_provider_budget']);
    expect(JSON.parse(readFileSync(join(fixture.dir, 'cycle-audit.jsonl'), 'utf8')).product_families).toEqual(summary.product_families);
    clock += 3_600_000;
    exportOfferMetrics(fixture.store, fixture.dir);
    expect(JSON.parse(readFileSync(join(fixture.dir, 'metrics-hourly.jsonl'), 'utf8')).models[CODEX_MODEL])
      .toMatchObject({ calls: 9, success_tokens: 15, error_tokens: 120, by_effort: { medium: { calls: 9, total_tokens: 135 } } });
  } finally { fixture.close(); }
});

test('failed extraction does not report a verifier outage before the second call', () => {
  const [region] = prepareProductRegions('<main><h1>바운서 공구</h1><p>공구가: 120,000원</p></main>', source);
  const result = evaluateProduct({ region, extraction: null, verification: null, catalog: null,
    discovery: loadGeunbonCatalog(), checkedAt: new Date().toISOString(), live: 'live', now: Date.now(), priceEvidence: null });
  expect(result.failures).toContain('extraction_unavailable');
  expect(result.failures).not.toContain('verification_unavailable');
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

test('source counters are bounded, split by rejection stage and isolated across cycles', () => {
  const f = temporaryOfferStore(() => Date.parse('2026-11-22T00:00:00Z'));
  try {
    const report = new OfferReport(f.dir, 'run', 'one');
    report.preparedPage('WWW.Example.com.', 3, 2);
    report.noCampaign('www.example.com', 'carrier', 'before_product');
    report.noCampaign('www.example.com', 'other', 'at_admission');
    report.admitted('www.example.com', ['missing_deadline']);
    report.count('candidates');
    report.checkpoint();
    report.preparedPage('constructor', 0, 0);
    for (let i = 0; i < 65; i++) report.preparedPage(i + '.example.com', 1, 0);
    report.preparedPage('www.example.com', 0, 0);
    const stats = report.heartbeat().admission_by_source;
    expect(Object.keys(stats)).toHaveLength(65);
    expect(stats.__other__.pages_prepared).toBe(3);
    expect(stats['constructor']).toMatchObject({ zero_region_pages: 1 });
    expect(stats['www.example.com']).toEqual({
      pages_prepared: 2, regions_prepared: 3, target_regions: 2, zero_region_pages: 1,
      no_campaign_before_product: 1, no_campaign_at_admission: 1, no_campaign_by_family: { carrier: 1, other: 1 },
      extraction_admitted: 1, deferred_clues: { missing_offer_price: 0, missing_deadline: 1 },
    });
    report.advance('two');
    expect(report.heartbeat().admission_by_source).toEqual({});
    report.preparedPage('www.example.com', 1, 1);
    expect(report.heartbeat().last_completed_cycle?.admission_by_source).toEqual(stats);
    const rows = readFileSync(join(f.dir, 'cycle-audit.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
    expect(rows.map(row => row.phase)).toEqual(['first_candidate', 'completed']);
    expect(rows[0].admission_by_source['www.example.com'].pages_prepared).toBe(1);
    expect(rows[1].admission_by_source).toEqual(stats);
  } finally { f.close(); }
});

test('cycles with only empty pages complete and warn on consecutive total failures per host', () => {
  const f = temporaryOfferStore(() => Date.parse('2026-11-22T00:00:00Z'));
  try {
    const report = new OfferReport(f.dir, 'run', '1');
    for (let cycle = 1; cycle <= 3; cycle++) {
      for (let i = 0; i < 5; i++) {
        report.preparedPage('shop.example.com', cycle === 3 ? 1 : 0, 0);
        report.preparedPage('partial.example.com', i ? 0 : 1, 0);
        if (i) report.preparedPage('small.example.com', 0, 0);
      }
      report.advance(String(cycle + 1));
    }
    const rows = readFileSync(join(f.dir, 'cycle-audit.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
    expect(rows.map(row => row.phase)).toEqual(['completed', 'completed', 'completed']);
    expect(JSON.parse(readFileSync(join(f.dir, 'outcomes.jsonl'), 'utf8'))).toMatchObject({
      type: 'warning', code: 'zero_region_pages', cycle_id: 'offers:run:2', hostname: 'shop.example.com',
      pages_prepared: 5, zero_region_pages: 5,
    });
  } finally { f.close(); }
});

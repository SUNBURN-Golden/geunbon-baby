import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { offerConfig } from '../crawler/src/offers/config';
import { enqueueSource } from '../crawler/src/offers/frontier';
import { exportOfferMetrics, offerEvent } from '../crawler/src/offers/metrics';
import { OfferRunner } from '../crawler/src/offers/runner';
import { offerTransport, stopInstagram, TransportError } from '../crawler/src/offers/transport';
import { CollectorError } from '../crawler/src/store';
import { temporaryOfferStore } from './helpers/offer-store';

test('exports completed and idle hours, deduplicates gates/publications, and repairs interrupted tails', () => {
  let now = Date.parse('2026-11-23T14:30:00Z');
  const f = temporaryOfferStore(() => now);
  const path = join(f.dir, 'metrics-hourly.jsonl');
  try {
    offerEvent(f.store, 'scan:fixture', 'scan', {});
    offerEvent(f.store, 'candidate:fixture', 'product', { product: 'same-product' });
    for (const key of ['a','b']) offerEvent(f.store, key, 'rejected', { product: 'same-product', gates: ['missing_deadline','missing_official_coverage'] });
    for (let i = 0; i < 2; i++) offerEvent(f.store, 'published:fixture', 'publication', { committed_at: new Date(now).toISOString() });
    offerEvent(f.store, 'usage:fixture', 'model', { model: 'deepseek-flash', input: 5, output: 2, total: 7, currency: 'USD', rate_basis: 'fixture', cost: 0.25 });
    stopInstagram(f.store, f.dir, 'checkpoint');
    now += 2 * 3600000;
    exportOfferMetrics(f.store, f.dir);
    appendFileSync(path,'{"id":');
    f.reopen();
    exportOfferMetrics(f.store, f.dir);
    const rows = readFileSync(path, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    expect(rows.map(row => row.type)).toEqual(['instagram_stop','hour','hour']);
    expect(rows[1]).toMatchObject({ candidates: 1, rejected: 1, published: 1, sources_scanned: 1,
      rejected_by_gate: { missing_deadline: 1, missing_official_coverage: 1 },
      models: { 'deepseek-flash': { calls: 1, input_tokens: 5, output_tokens: 2, total_tokens: 7, costs: { 'USD:fixture': 0.25 } } } });
    expect(rows[2]).toMatchObject({ candidates: 0, rejected: 0, published: 0, sources_scanned: 0, fetch_failed_by_code: {} });
  } finally { f.close(); }
});

test('exports failed catalog and frontier requests by code and host and logs each code hourly', async () => {
  let now = Date.parse('2026-11-23T23:30:00+09:00');
  const f = temporaryOfferStore(() => now);
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  const config = offerConfig();
  const secret = 'fixture-secret';
  const origin = 'https://catalog.example.com';
  const seed = 'https://seller.example.com/';
  const requestError = Object.assign(new TransportError('origin_request_failed'), { message: secret });
  const start = () => {
    const transport = offerTransport(f.store, f.dir, '', {
      trustedEgressCidrs: '',
      addresses: async url => {
        if (url.pathname !== '/download') throw new CollectorError('private_network');
        return [{ address: '93.184.216.34', family: 4 }];
      },
      request: async () => { throw requestError; },
    });
    return { transport, runner: new OfferRunner({ store: f.store, config, dir: f.dir, origin, transport, site: vi.fn() }) };
  };
  try {
    enqueueSource(f.store, config, { destination: seed, parent: '', relation: 'seed', locator: 'fixture',
      source: 'seller.example.com', category: '', depth: 0 });
    const first = start();
    await first.runner.tick();
    await expect(first.transport(`${seed}download?token=${secret}`, {
      lane: 'public', headers: { authorization: `Bearer ${secret}` },
    })).rejects.toBe(requestError);

    f.reopen();
    now += 60_000;
    const { runner } = start();
    await runner.tick();
    expect(log).toHaveBeenCalledTimes(3);

    now += 3_600_000;
    await runner.tick();
    now += 3_600_000;
    exportOfferMetrics(f.store, f.dir);

    const jsonl = readFileSync(join(f.dir, 'metrics-hourly.jsonl'), 'utf8');
    expect(jsonl).not.toContain(secret);
    const rows = jsonl.trim().split('\n').map(line => JSON.parse(line));
    const hours = ['2026-11-23T23:00:00.000+09:00', '2026-11-24T00:00:00.000+09:00'];
    expect(rows.map(row => row.start_kst)).toEqual(hours);
    expect(rows.map(row => row.fetch_failed_by_code)).toEqual([
      { private_network: { 'catalog.example.com': 2, 'seller.example.com': 1 }, origin_request_failed: { 'seller.example.com': 1 },
        source_backoff: { 'seller.example.com': 1 } },
      { private_network: { 'catalog.example.com': 1, 'seller.example.com': 1 } },
    ]);
    expect(log.mock.calls).toEqual([
      [`offer_fetch_failed hour=${hours[0]} code=private_network`],
      [`offer_fetch_failed hour=${hours[0]} code=origin_request_failed`],
      [`offer_fetch_failed hour=${hours[0]} code=source_backoff`],
      [`offer_fetch_failed hour=${hours[1]} code=private_network`],
    ]);
  } finally { f.close(); }
});

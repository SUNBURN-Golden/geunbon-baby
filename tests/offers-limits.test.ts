import { expect, test, vi } from 'vitest';
import { offerConfig, parseOfferConfig } from '../crawler/src/offers/config';
import raw from '../crawler/deepseek-web/offers.json';
import { claimSource, enqueueSource, finishSource, offerCycle, reserveDetail } from '../crawler/src/offers/frontier';
import { providerClient } from '../crawler/src/offers/providers';
import * as codex from '../crawler/src/offers/codex';
import { temporaryOfferStore } from './helpers/offer-store';

test('the frontier applies an exact source override before the claim and persists finite counters', () => {
  let now = Date.parse('2026-11-23T14:59:59Z');
  const f = temporaryOfferStore(() => now);
  try {
    const config = parseOfferConfig({ ...raw, limits: { ...raw.limits, max_pages: 0, max_queue_urls: 0 },
      source_limits: { 'offers.example.com': { max_pages: 2, max_depth: 1, max_queue_urls: 3 } } });
    const enqueue = (source: string, path: string, depth: number) => enqueueSource(f.store, config, {
      source, destination: 'https://' + source + '/' + path, depth, parent: '', locator: path, relation: 'seed', category: '',
    });
    enqueue('default.example.com', 'default', 0);
    for (let i = 0; i < 5; i++) enqueue('offers.example.com', String(i), i === 0 ? 2 : 1);
    expect(f.store.db.prepare('SELECT count(*) AS n FROM offer_frontier WHERE gone=0').get()).toEqual({ n: 3 });
    const first = claimSource(f.store, 'web', config)!;
    const second = claimSource(f.store, 'web', config)!;
    expect(first.url).not.toBe(second.url);
    expect(claimSource(f.store, 'web', config)).toBeUndefined();
    finishSource(f.store, first, { delay: 0, cursor: 9 });
    f.reopen();
    expect(claimSource(f.store, 'web', config)).toBeUndefined();
    expect(reserveDetail(f.store, offerCycle(now), first.source, 0)).toBe(false);
    expect(reserveDetail(f.store, offerCycle(now), first.source, 1)).toBe(true);
    expect(reserveDetail(f.store, offerCycle(now), first.source, 1)).toBe(false);
    now += 1000;
    const resumed = [claimSource(f.store, 'web', config), claimSource(f.store, 'web', config)];
    expect(resumed.find(job => job?.url === first.url)?.cursor).toBe(9);
    expect(reserveDetail(f.store, offerCycle(now), first.source, 1)).toBe(true);
  } finally { f.close(); }
});

function fakeExtraction() {
  const complete = vi.fn(async () => ({ model: 'gpt-6.3-astra', reasoning_effort: 'medium', content: '{}', finish_reason: 'stop',
    usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 } }));
  vi.spyOn(codex, 'codexClient').mockReturnValue(complete);
  return complete;
}

test('unlimited page and detail defaults exceed prior limits and a provider call retains its caller cycle', async () => {
  const now = Date.parse('2026-11-23T15:00:00Z');
  const f = temporaryOfferStore(() => now);
  try {
    const config = parseOfferConfig(raw);
    for (let i = 0; i < 210; i++) enqueueSource(f.store, config, { source: 'example.com', destination: 'https://example.com/' + i,
      depth: i, parent: '', locator: 'seed', relation: 'seed', category: '' });
    for (let i = 0; i < 210; i++) {
      const job = claimSource(f.store, 'web', config);
      expect(job).toBeTruthy();
      expect(reserveDetail(f.store, offerCycle(now), job!.source, null)).toBe(true);
      finishSource(f.store, job!, { delay: i + 1 });
    }
    const complete = fakeExtraction();
    const extraction = config.providers.extraction;
    extraction.budget.cycle.calls = 1;
    const client = providerClient(f.store, config, vi.fn());
    const scope = { run: 'run-one', cycle: 'cycle-one' };
    const input = { system: 'test', user: 'fixture' };
    await client('extraction', input, scope);
    await expect(client('extraction', input, scope)).rejects.toThrow('offer_provider_budget');
    await client('extraction', input, { ...scope, cycle: 'cycle-two' });
    expect(complete).toHaveBeenCalledTimes(2);
  } finally { f.close(); vi.unstubAllEnvs(); }
});

test('the same Astra model requires the configured effort for each role', () => {
  const { extraction, verification } = parseOfferConfig(raw).providers;
  expect(extraction).toMatchObject({ model: 'gpt-6.3-astra', reasoning_effort: 'medium' });
  expect(verification).toMatchObject({ model: 'gpt-6.3-astra', reasoning_effort: 'medium' });
  for (const providers of [{ extraction, verification: { ...verification, reasoning_effort: 'high' } },
    { extraction: { ...extraction, reasoning_effort: 'xhigh' }, verification }]) {
    expect(() => parseOfferConfig({ ...raw, providers })).toThrow('invalid_offer_config');
  }
});

test('shipped role budgets bound calls and tokens without requiring prices', () => {
  for (const { budget } of Object.values(parseOfferConfig(raw).providers)) {
    expect(budget.cycle).toEqual({ calls: 60, tokens: 1_000_000, cost: null });
    expect(budget.day).toEqual({ calls: 240, tokens: 4_000_000, cost: null });
    expect(Object.values(budget).every(cap => cap.cost === null)).toBe(true);
  }
});

test('environment caps override both roles independently of the file, including zero', () => {
  vi.stubEnv('AGAMAJUNG_AI_DAILY_CALL_CAP', '42');
  vi.stubEnv('AGAMAJUNG_AI_DAILY_TOKEN_CAP', '60000');
  vi.stubEnv('AGAMAJUNG_AI_CYCLE_CALL_CAP', '0');
  vi.stubEnv('AGAMAJUNG_AI_CYCLE_TOKEN_CAP', '15000');
  for (const { budget } of Object.values(offerConfig().providers)) {
    expect(budget.day).toEqual({ calls: 42, tokens: 60_000, cost: null });
    expect(budget.cycle).toEqual({ calls: 0, tokens: 15_000, cost: null });
  }
});

test.each(['', ' 1', '-1', '1.5', '1e3', '0xff', '10x', '9007199254740992'])('rejects invalid cap %j', value => {
  vi.stubEnv('AGAMAJUNG_AI_DAILY_TOKEN_CAP', value);
  expect(offerConfig).toThrow('invalid_offer_config');
});

test.each(['calls', 'tokens'] as const)('daily %s cap blocks requests across cycles until KST midnight', async limit => {
  let now = Date.parse('2026-11-23T14:59:59Z');
  const f = temporaryOfferStore(() => now);
  try {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const config = parseOfferConfig(raw);
    const profile = config.providers.extraction;
    // Cover exactly one Codex reservation, including the CLI input overhead.
    profile.budget.day[limit] = limit === 'calls' ? 1 : 28_000 + 32 + Buffer.byteLength('testfixture') + profile.max_output_tokens;
    const complete = fakeExtraction();
    const client = providerClient(f.store, config, vi.fn());
    const request = (cycle: string) => client('extraction', { system: 'test', user: 'fixture' }, { run: cycle, cycle });
    await request('first');
    await expect(request('second')).rejects.toMatchObject({ code: 'offer_provider_budget', attempted: false });
    expect(warn).toHaveBeenCalledWith('offer_provider_budget', { role: 'extraction', window: 'day', limit });
    expect(complete).toHaveBeenCalledTimes(1);
    now += 1000;
    await request('third');
    expect(complete).toHaveBeenCalledTimes(2);
  } finally { f.close(); }
});

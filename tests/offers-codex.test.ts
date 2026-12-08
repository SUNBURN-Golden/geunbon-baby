import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { CODEX_MODEL, COLLECTOR_PRICE_VERIFIER, parsePriceEvidence, PRICE_MODELS } from '../shared/deal-price-evidence';
import { codexClient } from '../crawler/src/offers/codex';
import { collectorProviders, type ModelOutcome } from '../crawler/src/offers/collector-providers';
import { offerConfig } from '../crawler/src/offers/config';
import { emptyExtraction, METADATA_OUTPUT_SCHEMA } from '../crawler/src/offers/evidence';
import { providerClient, readMetadata } from '../crawler/src/offers/providers';
import { OfferReport } from '../crawler/src/offers/report';
import { offerTransport, type OfferTransport } from '../crawler/src/offers/transport';
import { createPriceVerifier } from '../crawler/src/deal-prices/verify';
import { temporaryOfferStore } from './helpers/offer-store';

const now = Date.parse('2026-12-01T00:00:00Z');
const scope = { run: 'test-run', cycle: 'test-cycle' };
const input = { system: 'Instruction', user: 'Captured text', schema: METADATA_OUTPUT_SCHEMA };
const url = 'https://seller.example.com/offer';
const extraction = { ...emptyExtraction, brand: { value: '스토케', quote: '스토케' } };
function fake(dir: string, code: string) {
  const binary = join(dir, 'codex');
  writeFileSync(binary, '#!' + process.execPath + '\n' + code, { mode: 0o700 });
  return binary;
}
function responder(dir: string, content: object | string) {
  return fake(dir, `
    const fs = require('node:fs');
    const assert = require('node:assert/strict');
    const args = process.argv.slice(2);
    assert.deepEqual(args.slice(0, 7), ['exec', '-m', 'gpt-6.2-sol', '-c', 'model_reasoning_effort=high', '--sandbox', 'read-only']);
    assert(args.includes('--skip-git-repo-check') && !args.includes('--search'));
    assert(!process.env.DEEPSEEK_API_KEY && !process.env.QWEN_API_KEY);
    JSON.parse(fs.readFileSync(args[args.indexOf('--output-schema') + 1], 'utf8'));
    assert(fs.readFileSync(0, 'utf8').includes(${JSON.stringify('amount' in Object(content) ? '공구가' : '스토케')}));
    fs.writeFileSync(args[args.indexOf('-o') + 1], ${JSON.stringify(typeof content === 'string' ? content : JSON.stringify(content))});
    console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 30, output_tokens: 15 } }));
  `);
}

afterEach(() => vi.unstubAllEnvs());

test.each([
  ['malformed output', "require('node:fs').writeFileSync(process.argv[process.argv.indexOf('-o') + 1], '{');", 'codex_invalid_json'],
  ['nonzero exit', 'process.exitCode = 7;', 'codex_exit'],
  ['timeout', 'setInterval(() => {}, 1000);', 'codex_timeout'],
])('reduces Codex %s to a fixed diagnostic', async (_label, code, error) => {
  const f = temporaryOfferStore(() => now);
  try {
    await expect(codexClient({ binary: fake(f.dir, code), timeout: error === 'codex_timeout' ? 300 : 5000 })(input)).rejects.toThrow(error);
  } finally { f.close(); }
});

test('auto extracts with Codex after a mocked DeepSeek 402, uses Codex if Qwen is absent, and probes again next cycle', async () => {
  const f = temporaryOfferStore(() => now);
  try {
    vi.stubEnv('EXTRACTION_PROVIDER', 'auto');
    vi.stubEnv('DEEPSEEK_API_KEY', 'fixture-only');
    vi.stubEnv('QWEN_API_KEY', '');
    const transport = vi.fn(async () => ({ status: 402, headers: {}, body: '' })) as unknown as OfferTransport;
    const outcomes: ModelOutcome[] = [];
    const complete = collectorProviders(f.store, offerConfig(), transport, row => outcomes.push(row), { binary: responder(f.dir, extraction) });
    const region = { source: url, title: '스토케', text: '[상품] 스토케', sellers: [], locator: 'product:test',
      badge: null, digest: 'fixture', links: [], truncated: false, image: null };
    const read = (role: 'extraction' | 'verification', cycle = scope.cycle) => readMetadata(complete, role, region, null, { ...scope, cycle });
    expect(await read('extraction')).toEqual(extraction);
    expect(await read('extraction')).toEqual(extraction);
    expect(await read('verification')).toEqual(extraction);
    expect(transport).toHaveBeenCalledTimes(1);
    expect(await read('extraction', 'next-cycle')).toEqual(extraction);
    expect(transport).toHaveBeenCalledTimes(2);
    expect(outcomes).toEqual(expect.arrayContaining([
      expect.objectContaining({ provider: PRICE_MODELS[0], error: 'http_402' }),
      expect.objectContaining({ role: 'extraction', provider: CODEX_MODEL, fallback_reason: 'deepseek_402', error: null, tokens: 45 }),
      expect.objectContaining({ role: 'verification', provider: CODEX_MODEL, fallback_reason: 'qwen_unavailable', error: null }),
    ]));
  } finally { f.close(); }
});

test('collector budgets count failed DeepSeek calls and Codex together across cycles and restarts', async () => {
  const f = temporaryOfferStore(() => now);
  try {
    vi.stubEnv('EXTRACTION_PROVIDER', 'auto');
    vi.stubEnv('DEEPSEEK_API_KEY', 'fixture-only');
    const config = offerConfig();
    config.providers.extraction.budget.cycle.calls = 2;
    const outcomes: ModelOutcome[] = [];
    const transport = vi.fn(async () => ({ status: 402, headers: {}, body: '' })) as unknown as OfferTransport;
    const binary = responder(f.dir, extraction);
    const open = () => collectorProviders(f.store, config, transport, row => outcomes.push(row), { binary });
    const complete = open(), captured = { ...input, user: '스토케' };
    expect(await complete('extraction', captured, scope)).toMatchObject({ model: CODEX_MODEL });
    await expect(complete('extraction', captured, scope)).rejects.toThrow('offer_provider_budget');
    f.reopen();
    config.providers.extraction.budget.cumulative.tokens = 40_000;
    vi.stubEnv('EXTRACTION_PROVIDER', 'codex');
    await expect(open()('extraction', captured, { ...scope, run: 'restart', cycle: 'next-cycle' })).rejects.toThrow('offer_provider_budget');
    expect(outcomes.filter(row => row.provider === CODEX_MODEL).map(row => row.attempted)).toEqual([true, false, false]);
  } finally { f.close(); }
});

test('forced Codex does not change the shared DeepSeek/Qwen client', async () => {
  const f = temporaryOfferStore(() => now);
  try {
    vi.stubEnv('EXTRACTION_PROVIDER', 'codex');
    vi.stubEnv('DEEPSEEK_API_KEY', 'fixture-only');
    const transport = vi.fn(async () => ({ status: 200, body: JSON.stringify({ model: PRICE_MODELS[0],
      choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(extraction) } }] }) })) as unknown as OfferTransport;
    const config = offerConfig();
    const complete = collectorProviders(f.store, config, transport, () => {}, { binary: responder(f.dir, extraction) });
    expect(await complete('extraction', { ...input, user: '스토케' }, scope)).toMatchObject({ model: CODEX_MODEL });
    expect(transport).not.toHaveBeenCalled();
    expect(await providerClient(f.store, config, transport)('extraction', input, scope)).toMatchObject({ model: PRICE_MODELS[0] });
  } finally { f.close(); }
});

test.each([undefined, '600'])('provider endpoint records only a real Retry-After (%s)', async retry => {
  const f = temporaryOfferStore(() => now);
  try {
    const endpoint = 'https://api.deepseek.com/chat/completions';
    const request = vi.fn(async () => ({ status: 402, headers: retry ? { 'retry-after': retry } : {},
      cookies: [], bytes: Buffer.alloc(0), body: '', finalUrl: endpoint })) as unknown as NonNullable<Parameters<typeof offerTransport>[3]>['request'];
    const transport = offerTransport(f.store, f.dir, '', { request, addresses: async () => [{ address: '1.1.1.1', family: 4 }] });
    await expect(transport(endpoint, { lane: 'service' })).resolves.toMatchObject({ status: 402 });
    if (retry) await expect(transport(endpoint, { lane: 'service' })).rejects.toMatchObject({ code: 'source_backoff', retryAt: now + 600_000 });
    else await expect(transport(endpoint, { lane: 'service' })).resolves.toMatchObject({ status: 402 });
  } finally { f.close(); }
});

test('both Codex price readings are accepted as versioned offer evidence', async () => {
  const f = temporaryOfferStore(() => now);
  try {
    vi.stubEnv('EXTRACTION_PROVIDER', 'auto');
    vi.stubEnv('DEEPSEEK_API_KEY', 'fixture-only');
    vi.stubEnv('QWEN_API_KEY', 'fixture-only');
    const text = '공구가: 120,000원';
    const transport = vi.fn(async () => ({ status: 402, headers: {}, body: '' })) as unknown as OfferTransport;
    const complete = collectorProviders(f.store, offerConfig(), transport, () => {},
      { binary: responder(f.dir, { amount: 120000, price: { start: 0, quote: text },
        deadline: null, orders_open: null, configuration: null, identity: null }) });
    const verifier = createPriceVerifier({ collectorReaders: true, offerUrls: true, official: async () => null,
      complete: (idx, request) => complete(idx === 0 ? 'extraction' : 'verification', request, scope) });
    const evidence = await verifier(url, text, new Date(now).toISOString());
    expect(evidence).toMatchObject({ verifier: COLLECTOR_PRICE_VERIFIER, models: { offer: [CODEX_MODEL, CODEX_MODEL], official: null } });
    expect(await parsePriceEvidence(evidence, true)).toEqual(evidence);
  } finally { f.close(); }
});

const priceText = '공구가: 120,000원';
const priceReading = { amount: 120000, price: { start: 0, quote: priceText }, deadline: null, orders_open: null,
  configuration: null, identity: null };
function deepseekTransport() {
  return vi.fn(async () => ({ status: 200, headers: {}, body: JSON.stringify({ model: PRICE_MODELS[0],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(priceReading) } }] }) })) as unknown as OfferTransport;
}

test('EXTRACTION_PROVIDER=deepseek never falls back to Codex', async () => {
  const f = temporaryOfferStore(() => now);
  try {
    vi.stubEnv('EXTRACTION_PROVIDER', 'deepseek');
    vi.stubEnv('DEEPSEEK_API_KEY', 'fixture-only');
    const transport = vi.fn(async () => ({ status: 402, headers: {}, body: '' })) as unknown as OfferTransport;
    const outcomes: ModelOutcome[] = [];
    const complete = collectorProviders(f.store, offerConfig(), transport, row => outcomes.push(row),
      { binary: join(f.dir, 'codex-must-not-run') });
    await expect(complete('extraction', { system: 'Instruction', user: '스토케' }, scope)).rejects.toThrow('offer_provider_response');
    expect(outcomes.some(row => row.provider === CODEX_MODEL)).toBe(false);
  } finally { f.close(); }
});

test('Qwen backoff falls back to an independent DeepSeek verification reading without Codex', async () => {
  const f = temporaryOfferStore(() => now);
  try {
    vi.stubEnv('EXTRACTION_PROVIDER', 'deepseek');
    vi.stubEnv('VERIFICATION_FALLBACK_PROVIDER', 'deepseek');
    vi.stubEnv('DEEPSEEK_API_KEY', 'fixture-only');
    vi.stubEnv('QWEN_API_KEY', '');
    const transport = deepseekTransport();
    const outcomes: ModelOutcome[] = [];
    const complete = collectorProviders(f.store, offerConfig(), transport, row => outcomes.push(row),
      { binary: join(f.dir, 'codex-must-not-run') });
    expect(await complete('verification', { system: 'Instruction', user: priceText }, scope))
      .toMatchObject({ model: PRICE_MODELS[0], content: JSON.stringify(priceReading) });
    expect(transport).toHaveBeenCalledTimes(1);
    expect(outcomes).toEqual([
      expect.objectContaining({ role: 'verification', provider: PRICE_MODELS[1], error: 'offer_provider_unavailable', attempted: false }),
      expect.objectContaining({ role: 'verification', provider: PRICE_MODELS[0], fallback_reason: 'qwen_unavailable', error: null, tokens: 15 }),
    ]);
    expect(outcomes.some(row => row.provider === CODEX_MODEL)).toBe(false);
    // The fallback is attributed to the verification role and its budget.
    expect(f.store.db.prepare("SELECT json_extract(data,'$.role') role,json_extract(data,'$.model') model FROM offer_metric_events WHERE kind='model'").all())
      .toEqual([{ role: 'verification', model: PRICE_MODELS[0] }]);
  } finally { f.close(); }
});

test('DeepSeek verification fallback spends the verification budget, not extraction', async () => {
  const f = temporaryOfferStore(() => now);
  try {
    vi.stubEnv('EXTRACTION_PROVIDER', 'deepseek');
    vi.stubEnv('VERIFICATION_FALLBACK_PROVIDER', 'deepseek');
    vi.stubEnv('DEEPSEEK_API_KEY', 'fixture-only');
    vi.stubEnv('QWEN_API_KEY', '');
    const config = offerConfig();
    config.providers.verification.budget.cycle.calls = 1;
    const transport = deepseekTransport();
    const complete = collectorProviders(f.store, config, transport, () => {}, { binary: join(f.dir, 'codex-must-not-run') });
    expect(await complete('verification', { system: 'Instruction', user: priceText }, scope)).toMatchObject({ model: PRICE_MODELS[0] });
    await expect(complete('verification', { system: 'Instruction', user: priceText }, scope))
      .rejects.toThrow('offer_provider_budget');
    // Extraction keeps its own (unlimited) budget and still calls DeepSeek.
    expect(await complete('extraction', { system: 'Instruction', user: priceText }, scope)).toMatchObject({ model: PRICE_MODELS[0] });
    expect(transport).toHaveBeenCalledTimes(2);
  } finally { f.close(); }
});

test('the report labels a DeepSeek verification fallback as deepseek', () => {
  const f = temporaryOfferStore(() => now);
  try {
    const report = new OfferReport(f.dir, 'run', 'cycle');
    report.model({ run: 'run', cycle: 'cycle', role: 'verification', provider: PRICE_MODELS[0],
      fallback_reason: 'qwen_backoff', attempted: true, error: null, tokens: 10 });
    const line = JSON.parse(readFileSync(join(f.dir, 'outcomes.jsonl'), 'utf8').trim());
    expect(line).toMatchObject({ verification_provider: 'deepseek', verification_reason: 'qwen_backoff' });
  } finally { f.close(); }
});

test('a DeepSeek verification reading is accepted in the second evidence slot', async () => {
  const f = temporaryOfferStore(() => now);
  try {
    vi.stubEnv('EXTRACTION_PROVIDER', 'deepseek');
    vi.stubEnv('VERIFICATION_FALLBACK_PROVIDER', 'deepseek');
    vi.stubEnv('DEEPSEEK_API_KEY', 'fixture-only');
    vi.stubEnv('QWEN_API_KEY', '');
    const complete = collectorProviders(f.store, offerConfig(), deepseekTransport(), () => {},
      { binary: join(f.dir, 'codex-must-not-run') });
    const verifier = createPriceVerifier({ collectorReaders: true, offerUrls: true, official: async () => null,
      complete: (idx, request) => complete(idx === 0 ? 'extraction' : 'verification', request, scope) });
    const evidence = await verifier(url, priceText, new Date(now).toISOString());
    expect(evidence).toMatchObject({ verifier: COLLECTOR_PRICE_VERIFIER,
      models: { offer: [PRICE_MODELS[0], PRICE_MODELS[0]], official: null } });
    expect(await parsePriceEvidence(evidence, true)).toEqual(evidence);
  } finally { f.close(); }
});

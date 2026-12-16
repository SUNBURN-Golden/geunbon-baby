import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { CODEX_MODEL, COLLECTOR_PRICE_VERIFIER, parsePriceEvidence, PRICE_MODELS, validReaderModel } from '../shared/deal-price-evidence';
import { codexClient } from '../crawler/src/offers/codex';
import { collectorProviders, type ModelOutcome } from '../crawler/src/offers/collector-providers';
import { offerConfig } from '../crawler/src/offers/config';
import { emptyExtraction, METADATA_OUTPUT_SCHEMA } from '../crawler/src/offers/evidence';
import { providerClient, readMetadata } from '../crawler/src/offers/providers';
import { OfferReport } from '../crawler/src/offers/report';
import { offerTransport, type OfferTransport } from '../crawler/src/offers/transport';
import { createPriceVerifier, PRICE_OUTPUT_SCHEMA } from '../crawler/src/deal-prices/verify';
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
function responder(dir: string, content: object | string, efforts: string | string[] = 'high') {
  const allowed = (Array.isArray(efforts) ? efforts : [efforts]).map(effort => 'model_reasoning_effort=' + effort);
  return fake(dir, `
    const fs = require('node:fs');
    const assert = require('node:assert/strict');
    const args = process.argv.slice(2);
    assert.deepEqual(args.slice(0, 4), ['exec', '-m', 'gpt-6.2-sol', '-c']);
    assert(${JSON.stringify(allowed)}.includes(args[4]));
    assert.deepEqual(args.slice(5, 7), ['--sandbox', 'read-only']);
    assert(args.includes('--skip-git-repo-check') && !args.includes('--search'));
    assert(!process.env.DEEPSEEK_API_KEY && !process.env.QWEN_API_KEY);
    JSON.parse(fs.readFileSync(args[args.indexOf('--output-schema') + 1], 'utf8'));
    assert(fs.readFileSync(0, 'utf8').includes(${JSON.stringify('amount' in Object(content) ? '공구가' : '스토케')}));
    fs.appendFileSync(${JSON.stringify(join(dir, 'codex-calls.jsonl'))}, JSON.stringify(args) + '\\n');
    fs.writeFileSync(args[args.indexOf('-o') + 1], ${JSON.stringify(typeof content === 'string' ? content : JSON.stringify(content))});
    console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 30, output_tokens: 15 } }));
  `);
}
function codexEfforts(dir: string) {
  return readFileSync(join(dir, 'codex-calls.jsonl'), 'utf8').trim().split('\n')
    .map(line => (JSON.parse(line) as string[])[4]);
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
    const complete = collectorProviders(f.store, offerConfig(), transport, row => outcomes.push(row),
      { binary: responder(f.dir, extraction, ['high', 'medium']) });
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
    // Extraction keeps high effort; the verification reading runs at medium.
    expect(codexEfforts(f.dir)).toEqual(['model_reasoning_effort=high', 'model_reasoning_effort=high',
      'model_reasoning_effort=medium', 'model_reasoning_effort=high']);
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
        deadline: null, orders_open: null, configuration: null, identity: null }, ['high', 'medium']) });
    const verifier = createPriceVerifier({ collectorReaders: true, offerUrls: true, official: async () => null,
      complete: (idx, request) => complete(idx === 0 ? 'extraction' : 'verification', request, scope) });
    const evidence = await verifier(url, text, new Date(now).toISOString());
    expect(evidence).toMatchObject({ verifier: COLLECTOR_PRICE_VERIFIER, models: { offer: [CODEX_MODEL, CODEX_MODEL], official: null } });
    expect(await parsePriceEvidence(evidence, true)).toEqual(evidence);
    expect(codexEfforts(f.dir)).toEqual(['model_reasoning_effort=high', 'model_reasoning_effort=medium']);
  } finally { f.close(); }
});

const priceText = '공구가: 120,000원';
const priceReading = { amount: 120000, price: { start: 0, quote: priceText }, deadline: null, orders_open: null,
  configuration: null, identity: null };
const verificationInput = { system: 'Instruction', user: priceText, schema: PRICE_OUTPUT_SCHEMA };
function deepseekTransport() {
  return vi.fn(async () => ({ status: 200, headers: {}, body: JSON.stringify({ model: PRICE_MODELS[0],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(priceReading) } }] }) })) as unknown as OfferTransport;
}

type ProviderReply = { status: number; body: string };
function chainTransport(replies: Partial<Record<string, () => ProviderReply>>) {
  return vi.fn(async (...args: [string, { body?: string }]) => {
    const model = JSON.parse(args[1].body ?? '{}').model as string;
    const reply = replies[model];
    if (!reply) throw new Error('unexpected_provider_' + model);
    return { ...reply(), headers: {} };
  }) as unknown as OfferTransport;
}
const providerFailure = (status: number) => (): ProviderReply => ({ status, body: '' });
const providerSuccess = (model: string) => (): ProviderReply => ({ status: 200, body: JSON.stringify({ model,
  usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(priceReading) } }] }) });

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
    vi.stubEnv('DEEPSEEK_API_KEY', 'fixture-only');
    vi.stubEnv('QWEN_API_KEY', '');
    vi.stubEnv('VERIFICATION_PROVIDER_CHAIN', 'qwen,deepseek');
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
    vi.stubEnv('DEEPSEEK_API_KEY', 'fixture-only');
    vi.stubEnv('QWEN_API_KEY', '');
    vi.stubEnv('VERIFICATION_PROVIDER_CHAIN', 'qwen,deepseek');
    const config = offerConfig();
    config.providers.verification.budget.cycle.calls = 1;
    const transport = deepseekTransport();
    const complete = collectorProviders(f.store, config, transport, () => {}, { binary: join(f.dir, 'codex-must-not-run') });
    expect(await complete('verification', { system: 'Instruction', user: priceText }, scope)).toMatchObject({ model: PRICE_MODELS[0] });
    await expect(complete('verification', { system: 'Instruction', user: priceText }, scope))
      .rejects.toThrow('offer_provider_budget');
    // Extraction keeps its own budget and still calls DeepSeek.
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
    vi.stubEnv('DEEPSEEK_API_KEY', 'fixture-only');
    vi.stubEnv('QWEN_API_KEY', '');
    vi.stubEnv('VERIFICATION_PROVIDER_CHAIN', 'qwen,deepseek');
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

test('a Qwen verification reading is accepted in the second evidence slot', async () => {
  const f = temporaryOfferStore(() => now);
  try {
    vi.stubEnv('EXTRACTION_PROVIDER', 'deepseek');
    vi.stubEnv('DEEPSEEK_API_KEY', 'fixture-only');
    vi.stubEnv('QWEN_API_KEY', 'fixture-only');
    const transport = chainTransport({
      [PRICE_MODELS[0]]: providerSuccess(PRICE_MODELS[0]),
      [PRICE_MODELS[1]]: providerSuccess(PRICE_MODELS[1]),
    });
    const complete = collectorProviders(f.store, offerConfig(), transport, () => {},
      { binary: join(f.dir, 'codex-must-not-run') });
    const verifier = createPriceVerifier({ collectorReaders: true, offerUrls: true, official: async () => null,
      complete: (idx, request) => complete(idx === 0 ? 'extraction' : 'verification', request, scope) });
    const evidence = await verifier(url, priceText, new Date(now).toISOString());
    expect(evidence).toMatchObject({ verifier: COLLECTOR_PRICE_VERIFIER,
      models: { offer: [PRICE_MODELS[0], PRICE_MODELS[1]], official: null } });
    expect(await parsePriceEvidence(evidence, true)).toEqual(evidence);
  } finally { f.close(); }
});

test('verification falls from Qwen to an independent DeepSeek reading and stops there', async () => {
  const f = temporaryOfferStore(() => now);
  try {
    vi.stubEnv('EXTRACTION_PROVIDER', 'deepseek');
    vi.stubEnv('DEEPSEEK_API_KEY', 'fixture-only');
    vi.stubEnv('QWEN_API_KEY', 'fixture-only');
    vi.stubEnv('VERIFICATION_PROVIDER_CHAIN', 'qwen,deepseek');
    const outcomes: ModelOutcome[] = [];
    const transport = chainTransport({
      [PRICE_MODELS[1]]: providerFailure(402),
      [PRICE_MODELS[0]]: providerSuccess(PRICE_MODELS[0]),
    });
    const complete = collectorProviders(f.store, offerConfig(), transport, row => outcomes.push(row),
      { binary: join(f.dir, 'codex-must-not-run') });
    expect(await complete('verification', verificationInput, scope))
      .toMatchObject({ model: PRICE_MODELS[0] });
    expect(transport).toHaveBeenCalledTimes(2);
    expect(outcomes.map(row => [row.provider, row.fallback_reason, row.error])).toEqual([
      [PRICE_MODELS[1], null, 'http_402'],
      [PRICE_MODELS[0], 'qwen_402', null],
    ]);
    expect(outcomes.some(row => row.provider === CODEX_MODEL)).toBe(false);
  } finally { f.close(); }
});

test('by default verification falls from Qwen to Codex at medium effort and stops there', async () => {
  const f = temporaryOfferStore(() => now);
  try {
    vi.stubEnv('EXTRACTION_PROVIDER', 'deepseek');
    vi.stubEnv('DEEPSEEK_API_KEY', 'fixture-only');
    vi.stubEnv('QWEN_API_KEY', 'fixture-only');
    const outcomes: ModelOutcome[] = [];
    // chainTransport throws on any model without a reply, so a DeepSeek call would fail the test.
    const transport = chainTransport({ [PRICE_MODELS[1]]: providerFailure(402) });
    const complete = collectorProviders(f.store, offerConfig(), transport, row => outcomes.push(row),
      { binary: responder(f.dir, priceReading, 'medium') });
    expect(await complete('verification', verificationInput, scope))
      .toMatchObject({ model: CODEX_MODEL });
    expect(transport).toHaveBeenCalledTimes(1);
    expect(outcomes.map(row => [row.provider, row.fallback_reason, row.error])).toEqual([
      [PRICE_MODELS[1], null, 'http_402'],
      [CODEX_MODEL, 'qwen_402', null],
    ]);
    expect(codexEfforts(f.dir)).toEqual(['model_reasoning_effort=medium']);
  } finally { f.close(); }
});

test('by default verification reaches DeepSeek when Qwen and Codex are unavailable', async () => {
  const f = temporaryOfferStore(() => now);
  try {
    vi.stubEnv('EXTRACTION_PROVIDER', 'deepseek');
    vi.stubEnv('DEEPSEEK_API_KEY', 'fixture-only');
    vi.stubEnv('QWEN_API_KEY', 'fixture-only');
    const outcomes: ModelOutcome[] = [];
    const transport = chainTransport({
      [PRICE_MODELS[1]]: providerFailure(402),
      [PRICE_MODELS[0]]: providerSuccess(PRICE_MODELS[0]),
    });
    // A missing binary fails to spawn, which is a skippable Codex unavailability.
    const complete = collectorProviders(f.store, offerConfig(), transport, row => outcomes.push(row),
      { binary: join(f.dir, 'codex-must-not-run') });
    expect(await complete('verification', verificationInput, scope))
      .toMatchObject({ model: PRICE_MODELS[0] });
    expect(transport).toHaveBeenCalledTimes(2);
    expect(outcomes.map(row => [row.provider, row.fallback_reason, row.error])).toEqual([
      [PRICE_MODELS[1], null, 'http_402'],
      [CODEX_MODEL, 'qwen_402', 'codex_spawn'],
      [PRICE_MODELS[0], 'qwen_402>codex_spawn', null],
    ]);
  } finally { f.close(); }
});

test('VERIFICATION_PROVIDER_CHAIN can restore the previous qwen,deepseek,codex order', async () => {
  const f = temporaryOfferStore(() => now);
  try {
    vi.stubEnv('EXTRACTION_PROVIDER', 'deepseek');
    vi.stubEnv('DEEPSEEK_API_KEY', 'fixture-only');
    vi.stubEnv('QWEN_API_KEY', 'fixture-only');
    vi.stubEnv('VERIFICATION_PROVIDER_CHAIN', 'qwen,deepseek,codex');
    const outcomes: ModelOutcome[] = [];
    const transport = chainTransport({
      [PRICE_MODELS[1]]: providerFailure(402),
      [PRICE_MODELS[0]]: providerFailure(402),
    });
    const complete = collectorProviders(f.store, offerConfig(), transport, row => outcomes.push(row),
      { binary: responder(f.dir, priceReading, 'medium') });
    expect(await complete('verification', verificationInput, scope))
      .toMatchObject({ model: CODEX_MODEL });
    expect(transport).toHaveBeenCalledTimes(2);
    expect(outcomes.map(row => [row.provider, row.fallback_reason, row.error])).toEqual([
      [PRICE_MODELS[1], null, 'http_402'],
      [PRICE_MODELS[0], 'qwen_402', 'http_402'],
      [CODEX_MODEL, 'qwen_402>deepseek_402', null],
    ]);
  } finally { f.close(); }
});

test('a successful Qwen verification calls no later reader', async () => {
  const f = temporaryOfferStore(() => now);
  try {
    vi.stubEnv('EXTRACTION_PROVIDER', 'deepseek');
    vi.stubEnv('DEEPSEEK_API_KEY', 'fixture-only');
    vi.stubEnv('QWEN_API_KEY', 'fixture-only');
    const outcomes: ModelOutcome[] = [];
    const transport = chainTransport({ [PRICE_MODELS[1]]: providerSuccess(PRICE_MODELS[1]) });
    const complete = collectorProviders(f.store, offerConfig(), transport, row => outcomes.push(row),
      { binary: join(f.dir, 'codex-must-not-run') });
    expect(await complete('verification', verificationInput, scope))
      .toMatchObject({ model: PRICE_MODELS[1] });
    expect(transport).toHaveBeenCalledTimes(1);
    expect(outcomes).toEqual([
      expect.objectContaining({ role: 'verification', provider: PRICE_MODELS[1], fallback_reason: null, error: null }),
    ]);
  } finally { f.close(); }
});

test('unavailable readers are not called again for later products in the same cycle', async () => {
  const f = temporaryOfferStore(() => now);
  try {
    vi.stubEnv('EXTRACTION_PROVIDER', 'deepseek');
    vi.stubEnv('DEEPSEEK_API_KEY', 'fixture-only');
    vi.stubEnv('QWEN_API_KEY', 'fixture-only');
    const outcomes: ModelOutcome[] = [];
    const transport = chainTransport({
      [PRICE_MODELS[1]]: providerFailure(402),
      [PRICE_MODELS[0]]: providerSuccess(PRICE_MODELS[0]),
    });
    const complete = collectorProviders(f.store, offerConfig(), transport, row => outcomes.push(row),
      { binary: join(f.dir, 'codex-must-not-run') });
    expect(await complete('verification', verificationInput, scope))
      .toMatchObject({ model: PRICE_MODELS[0] });
    expect(await complete('verification', verificationInput, scope))
      .toMatchObject({ model: PRICE_MODELS[0] });
    // Qwen is probed once; Codex is attempted once; DeepSeek reads both products.
    expect(transport).toHaveBeenCalledTimes(3);
    expect(outcomes.filter(row => row.provider === CODEX_MODEL)).toHaveLength(1);
    expect(outcomes.filter(row => row.provider === PRICE_MODELS[0]).map(row => row.fallback_reason))
      .toEqual(['qwen_402>codex_spawn', 'qwen_402>codex_spawn']);
  } finally { f.close(); }
});

test('a successful Codex verification is called again for later products while Qwen stays skipped', async () => {
  const f = temporaryOfferStore(() => now);
  try {
    vi.stubEnv('EXTRACTION_PROVIDER', 'deepseek');
    vi.stubEnv('DEEPSEEK_API_KEY', 'fixture-only');
    vi.stubEnv('QWEN_API_KEY', 'fixture-only');
    const outcomes: ModelOutcome[] = [];
    const transport = chainTransport({ [PRICE_MODELS[1]]: providerFailure(402) });
    const complete = collectorProviders(f.store, offerConfig(), transport, row => outcomes.push(row),
      { binary: responder(f.dir, priceReading, 'medium') });
    expect(await complete('verification', verificationInput, scope))
      .toMatchObject({ model: CODEX_MODEL });
    expect(await complete('verification', verificationInput, scope))
      .toMatchObject({ model: CODEX_MODEL });
    expect(transport).toHaveBeenCalledTimes(1);
    expect(outcomes.filter(row => row.provider === CODEX_MODEL).map(row => row.fallback_reason))
      .toEqual(['qwen_402', 'qwen_402']);
    expect(codexEfforts(f.dir)).toEqual(['model_reasoning_effort=medium', 'model_reasoning_effort=medium']);
  } finally { f.close(); }
});

test('the report records the actual chain reader and the skipped reasons', () => {
  const f = temporaryOfferStore(() => now);
  try {
    const report = new OfferReport(f.dir, 'run', 'chain-cycle');
    report.model({ run: 'run', cycle: 'chain-cycle', role: 'verification', provider: CODEX_MODEL,
      fallback_reason: 'qwen_402>deepseek_402', attempted: true, error: null, tokens: 10 });
    report.finish();
    const summary = JSON.parse(readFileSync(join(f.dir, 'cycle-audit.jsonl'), 'utf8').trim());
    expect(summary).toMatchObject({ verification_provider: 'codex', verification_reason: 'qwen_402>deepseek_402' });
  } finally { f.close(); }
});

test.each(['', 'qwen,unknown', 'qwen,deepseek,deepseek', 'qwen,,codex'])('rejects invalid verification chain (%#)', value => {
  const f = temporaryOfferStore(() => now);
  try {
    vi.stubEnv('VERIFICATION_PROVIDER_CHAIN', value);
    expect(() => collectorProviders(f.store, offerConfig(), vi.fn() as unknown as OfferTransport, () => {}))
      .toThrow('invalid_verification_provider_chain');
  } finally { f.close(); }
});

test('VERIFICATION_CODEX_REASONING_EFFORT changes only the verification effort', async () => {
  const f = temporaryOfferStore(() => now);
  try {
    vi.stubEnv('EXTRACTION_PROVIDER', 'auto');
    vi.stubEnv('DEEPSEEK_API_KEY', 'fixture-only');
    vi.stubEnv('QWEN_API_KEY', '');
    vi.stubEnv('VERIFICATION_CODEX_REASONING_EFFORT', 'low');
    const transport = vi.fn(async () => ({ status: 402, headers: {}, body: '' })) as unknown as OfferTransport;
    const complete = collectorProviders(f.store, offerConfig(), transport, () => {},
      { binary: responder(f.dir, extraction, ['high', 'low']) });
    expect(await complete('extraction', { ...input, user: '스토케' }, scope)).toMatchObject({ model: CODEX_MODEL });
    expect(await complete('verification', { ...input, user: '스토케' }, scope)).toMatchObject({ model: CODEX_MODEL });
    expect(codexEfforts(f.dir)).toEqual(['model_reasoning_effort=high', 'model_reasoning_effort=low']);
  } finally { f.close(); }
});

test.each(['', 'turbo', 'high high'])('rejects invalid verification Codex reasoning effort (%#)', value => {
  const f = temporaryOfferStore(() => now);
  try {
    vi.stubEnv('VERIFICATION_CODEX_REASONING_EFFORT', value);
    expect(() => collectorProviders(f.store, offerConfig(), vi.fn() as unknown as OfferTransport, () => {}))
      .toThrow('invalid_verification_codex_reasoning_effort');
  } finally { f.close(); }
});

test('all three verification readers are valid in the second evidence slot', () => {
  for (const model of [PRICE_MODELS[1], PRICE_MODELS[0], CODEX_MODEL]) expect(validReaderModel(1, model)).toBe(true);
  expect(validReaderModel(1, 'unknown-model')).toBe(false);
  expect(validReaderModel(0, PRICE_MODELS[1])).toBe(false);
});

test('a verification cap stops the request before transport or fallback', async () => {
  vi.stubEnv('QWEN_API_KEY', 'fixture-only');
  vi.stubEnv('AGAMAJUNG_AI_CYCLE_CALL_CAP', '0');
  const f = temporaryOfferStore(() => now);
  try {
    const transport = deepseekTransport();
    const observe = vi.fn();
    const complete = collectorProviders(f.store, offerConfig(), transport, observe, { binary: join(f.dir, 'codex-must-not-run') });
    await expect(complete('verification', input, scope)).rejects.toMatchObject({ code: 'offer_provider_budget', attempted: false });
    expect(observe).toHaveBeenCalledTimes(1);
    expect(transport).not.toHaveBeenCalled();
  } finally { f.close(); }
});

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { CODEX_MODEL, COLLECTOR_PRICE_VERIFIER, LEGACY_CODEX_MODEL, LEGACY_PRICE_MODELS, parsePriceEvidence, PRICE_READERS, validReaderModel } from '../shared/deal-price-evidence';
import { EMERGENCY_STOP_META_ID } from '../crawler/src/deepseek-web/domain-policy';
import { codexClient } from '../crawler/src/offers/codex';
import { collectorProviders, type ModelOutcome } from '../crawler/src/offers/collector-providers';
import { offerEvent } from '../crawler/src/offers/metrics';
import { priceProviders } from '../crawler/src/deal-prices/providers';
import { offerConfig } from '../crawler/src/offers/config';
import { emptyExtraction, METADATA_OUTPUT_SCHEMA } from '../crawler/src/offers/evidence';
import { providerClient, readMetadata } from '../crawler/src/offers/providers';
import { OfferReport } from '../crawler/src/offers/report';
import { offerTransport, type OfferTransport } from '../crawler/src/offers/transport';
import { createPriceVerifier, PRICE_OUTPUT_SCHEMA } from '../crawler/src/deal-prices/verify';
import { temporaryOfferStore } from './helpers/offer-store';

test('the collector launcher only accepts low for new sessions', () => {
  expect(codexClient({ reasoningEffort: 'low' })).toBeTypeOf('function');
  expect(() => codexClient({ reasoningEffort: 'medium' })).toThrow('invalid_codex_reasoning_effort');
});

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
function responder(dir: string, content: object | string,
  usage: { input_tokens?: number; output_tokens?: number } | null = { input_tokens: 30, output_tokens: 15 },
  failedCalls: number[] = []) {
  return fake(dir, `
    const fs = require('node:fs');
    const assert = require('node:assert/strict');
    const args = process.argv.slice(2);
    assert.deepEqual(args.slice(0, 4), ['exec', '-m', 'gpt-6.3-astra', '-c']);
    assert.equal(args[4], 'model_reasoning_effort=low');
    assert.deepEqual(args.slice(5, 7), ['--sandbox', 'read-only']);
    assert(args.includes('--skip-git-repo-check') && !args.includes('--search'));
    assert(args.includes('--ephemeral') && args.includes('web_search=disabled') && args.includes('shell_tool'));
    assert(!process.env.DEEPSEEK_API_KEY && !process.env.QWEN_API_KEY);
    JSON.parse(fs.readFileSync(args[args.indexOf('--output-schema') + 1], 'utf8'));
    const prompt = fs.readFileSync(0, 'utf8');
    assert(prompt.includes(${JSON.stringify('amount' in Object(content) ? '공구가' : '스토케')}));
    fs.appendFileSync(${JSON.stringify(join(dir, 'codex-prompts.jsonl'))}, JSON.stringify(prompt) + '\\n');
    fs.appendFileSync(${JSON.stringify(join(dir, 'codex-calls.jsonl'))}, JSON.stringify(args) + '\\n');
    const call = fs.readFileSync(${JSON.stringify(join(dir, 'codex-calls.jsonl'))}, 'utf8').trim().split('\\n').length;
    if (${JSON.stringify(failedCalls)}.includes(call)) process.exit(1);
    fs.writeFileSync(args[args.indexOf('-o') + 1], ${JSON.stringify(typeof content === 'string' ? content : JSON.stringify(content))});
    console.log(JSON.stringify(${JSON.stringify({ type: 'turn.completed', usage: usage ?? undefined })}));
  `);
}
function codexEfforts(dir: string) {
  return readFileSync(join(dir, 'codex-calls.jsonl'), 'utf8').trim().split('\n')
    .map(line => (JSON.parse(line) as string[])[4]);
}

afterEach(() => vi.unstubAllEnvs());

test.each([
  ['malformed output', "require('node:fs').writeFileSync(process.argv[process.argv.indexOf('-o') + 1], '{');", 'codex_invalid_json'],
  ['nonzero exit', 'console.error("private provider response"); process.exitCode = 7;', 'codex_exit'],
  ['timeout', 'setInterval(() => {}, 1000);', 'codex_timeout'],
])('reduces Codex %s to a fixed diagnostic', async (_label, code, error) => {
  const f = temporaryOfferStore(() => now);
  try {
    await expect(codexClient({ binary: fake(f.dir, code), timeout: error === 'codex_timeout' ? 300 : 5000 })(input)).rejects.toMatchObject({ message: error });
  } finally { f.close(); }
});

test.each([undefined, 'codex', 'auto', 'deepseek'])('extracts at low and verifies independently at low (%s)', async mode => {
  const f = temporaryOfferStore(() => now);
  try {
    vi.stubEnv('EXTRACTION_PROVIDER', mode);
    vi.stubEnv('DEEPSEEK_API_KEY', 'fixture-only');
    vi.stubEnv('QWEN_API_KEY', '');
    const transport = vi.fn(async () => ({ status: 402, headers: {}, body: '' })) as unknown as OfferTransport;
    const outcomes: ModelOutcome[] = [];
    const complete = collectorProviders(f.store, offerConfig(), transport, row => outcomes.push(row),
      { binary: responder(f.dir, extraction) });
    const region = { source: url, title: '스토케', text: '[상품] 스토케', sellers: [], locator: 'product:test',
      badge: null, digest: 'fixture', links: [], truncated: false, image: null };
    const read = (role: 'extraction' | 'verification', cycle = scope.cycle) => readMetadata(complete, role, region, null, { ...scope, cycle });
    expect(await read('extraction')).toEqual(extraction);
    expect(await read('extraction')).toEqual(extraction);
    expect(await read('verification')).toEqual(extraction);
    expect(await read('verification', 'next-cycle')).toEqual(extraction);
    expect(transport).not.toHaveBeenCalled();
    expect(outcomes).toHaveLength(4);
    expect(outcomes).toEqual(expect.arrayContaining([
      expect.objectContaining({ role: 'extraction', provider: CODEX_MODEL, reasoning_effort: 'low', fallback_reason: null, error: null, tokens: 45 }),
      expect.objectContaining({ role: 'verification', provider: CODEX_MODEL, reasoning_effort: 'low', fallback_reason: null, error: null }),
    ]));
    expect(codexEfforts(f.dir)).toEqual(['model_reasoning_effort=low', 'model_reasoning_effort=low',
      'model_reasoning_effort=low', 'model_reasoning_effort=low']);
    const prompts = readFileSync(join(f.dir, 'codex-prompts.jsonl'), 'utf8').trim().split('\n');
    expect(new Set(prompts).size).toBe(1);
  } finally { f.close(); }
});

test.each([
  ['deepseek-flash', 'extraction'], ['gpt-6.2-sol', 'extraction'], ['qwen4-max-preview', 'verification'],
] as const)('budgets retain earlier %s charges across cycles and restarts', async (model, role) => {
  const f = temporaryOfferStore(() => now);
  try {
    const historical = { model, ...scope, role, total: null, reserved_tokens: 12000,
      input: null, output: null, currency: null, cost: null, rate_basis: null };
    offerEvent(f.store, 'earlier', 'model', historical);
    const config = offerConfig();
    config.providers[role].budget.cycle.calls = 2;
    const outcomes: ModelOutcome[] = [];
    const transport = vi.fn(async () => ({ status: 402, headers: {}, body: '' })) as unknown as OfferTransport;
    const binary = responder(f.dir, extraction);
    const open = () => collectorProviders(f.store, config, transport, row => outcomes.push(row), { binary });
    const complete = open(), captured = { ...input, user: '스토케' };
    expect(await complete(role, captured, scope)).toMatchObject(PRICE_READERS[role === 'extraction' ? 0 : 1]);
    await expect(complete(role, captured, scope)).rejects.toThrow('offer_provider_budget');
    f.reopen();
    config.providers[role].budget.cumulative.tokens = 40_000;
    vi.stubEnv('EXTRACTION_PROVIDER', 'codex');
    await expect(open()(role, captured, { ...scope, run: 'restart', cycle: 'next-cycle' })).rejects.toThrow('offer_provider_budget');
    expect(outcomes.filter(row => row.provider === CODEX_MODEL).map(row => row.attempted)).toEqual([true, false, false]);
  } finally { f.close(); }
});

test('history and standalone price readers use the selected CLI, even with old Flash settings', async () => {
  const f = temporaryOfferStore(() => now);
  try {
    vi.stubEnv('CODEX_OFFER_BINARY', responder(f.dir, priceReading));
    vi.stubEnv('DEEPSEEK_API_KEY', 'fixture-only');
    vi.stubEnv('DEEPSEEK_MODEL', 'deepseek-flash');
    vi.stubEnv('DEEPSEEK_OFFER_ENDPOINT', 'https://retired.example/chat/completions');
    vi.stubEnv('QWEN_API_KEY', 'fixture-only');
    vi.stubEnv('QWEN_MODEL', 'qwen4-max-preview');
    vi.stubEnv('QWEN_OFFER_ENDPOINT', 'https://retired.example/chat/completions');
    const config = offerConfig();
    expect(config.providers.verification).toMatchObject(PRICE_READERS[1]);
    expect(config.providers.verification.endpoint).toBeUndefined();
    expect(config.providers.extraction.model).toBe('gpt-6.3-astra');
    expect(config.providers.extraction.endpoint).toBeUndefined();
    const transport = vi.fn();
    const history = providerClient(f.store, config, transport);
    expect(await history('extraction', verificationInput, scope)).toMatchObject(PRICE_READERS[0]);
    expect(await history('verification', verificationInput, scope)).toMatchObject(PRICE_READERS[1]);
    const usage = vi.fn();
    const prices = priceProviders(usage);
    for (const i of [0, 1] as const) {
      expect(await prices(i, verificationInput)).toMatchObject(PRICE_READERS[i]);
      expect(usage).toHaveBeenNthCalledWith(i + 1, PRICE_READERS[i], expect.objectContaining({ total_tokens: 45 }));
    }
    expect(codexEfforts(f.dir)).toEqual(['model_reasoning_effort=low', 'model_reasoning_effort=low',
      'model_reasoning_effort=low', 'model_reasoning_effort=low']);
    expect(transport).not.toHaveBeenCalled();
  } finally { f.close(); }
});

test.each(['extraction', 'verification'] as const)('the emergency stop blocks direct history %s before any call or charge', async role => {
  const f = temporaryOfferStore(() => now);
  try {
    const transport = vi.fn(), onCharge = vi.fn();
    const history = providerClient(f.store, offerConfig(), transport, { binary: responder(f.dir, priceReading) });
    f.store.put('collector_meta', EMERGENCY_STOP_META_ID, { stopped: true });
    await expect(history(role, verificationInput, { ...scope, onCharge })).rejects.toMatchObject({
      code: 'emergency_stop', attempted: false,
    });
    expect(existsSync(join(f.dir, 'codex-calls.jsonl'))).toBe(false);
    expect(transport).not.toHaveBeenCalled();
    expect(onCharge).not.toHaveBeenCalled();
    expect(f.store.db.prepare("SELECT id FROM offer_metric_events WHERE kind='model'").all()).toHaveLength(0);
  } finally { f.close(); }
});

test('Codex output over the role cap is rejected and still charged', async () => {
  const f = temporaryOfferStore(() => now);
  try {
    const config = offerConfig();
    config.providers.extraction.max_output_tokens = 14;
    const observe = vi.fn();
    const complete = collectorProviders(f.store, config, vi.fn(), observe, { binary: responder(f.dir, priceReading) });
    await expect(complete('extraction', verificationInput, scope)).rejects.toThrow('response_incomplete');
    expect(observe).toHaveBeenCalledWith(expect.objectContaining({ error: 'response_incomplete', attempted: true, tokens: 45 }));
    expect(f.store.db.prepare("SELECT json_extract(data,'$.total') AS tokens FROM offer_metric_events WHERE kind='model'").get())
      .toEqual({ tokens: 45 });
  } finally { f.close(); }
});

test.each([null, { input_tokens: 30 }, { output_tokens: 15 }])('rejects Codex readings with incomplete usage and retains the charge (%#)', async usage => {
  const f = temporaryOfferStore(() => now);
  try {
    const config = offerConfig();
    config.providers.extraction.budget.cycle.tokens = 40_000;
    const complete = collectorProviders(f.store, config, vi.fn(), () => {}, { binary: responder(f.dir, priceReading, usage) });
    await expect(complete('extraction', verificationInput, scope)).rejects.toMatchObject({ code: 'response_incomplete', attempted: true });
    await expect(complete('extraction', verificationInput, scope)).rejects.toMatchObject({ code: 'offer_provider_budget', attempted: false });
    expect(codexEfforts(f.dir)).toHaveLength(1);
  } finally { f.close(); }
});

test.each([undefined, '600'])('provider endpoint records only a real Retry-After (%s)', async retry => {
  const f = temporaryOfferStore(() => now);
  try {
    const endpoint = 'https://service.example.com/chat/completions';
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
    expect(evidence).toMatchObject({ verifier: COLLECTOR_PRICE_VERIFIER, models: { offer: PRICE_READERS, official: null } });
    expect(await parsePriceEvidence(evidence, true)).toEqual(evidence);
    const [first, second] = evidence.offer!.readings;
    expect(first!.run_id).toBeTruthy();
    expect(second!.run_id).not.toEqual(first!.run_id);
    const copied = structuredClone(evidence);
    copied.offer!.readings[1] = structuredClone(first);
    expect(await parsePriceEvidence(copied, true)).toBeNull();
    expect(await parsePriceEvidence({ ...evidence, models: { offer: [PRICE_READERS[1], { model: CODEX_MODEL, reasoning_effort: 'xhigh' }], official: null } }, true)).toBeNull();
    expect(await parsePriceEvidence({ ...evidence, models: { offer: [PRICE_READERS[0], CODEX_MODEL], official: null } }, true)).toBeNull();
    expect(codexEfforts(f.dir)).toEqual(['model_reasoning_effort=low', 'model_reasoning_effort=low']);
  } finally { f.close(); }
});

const priceText = '공구가: 120,000원';
const priceReading = { amount: 120000, price: { start: 0, quote: priceText }, deadline: null, orders_open: null,
  configuration: null, identity: null };
const verificationInput = { system: 'Instruction', user: priceText, schema: PRICE_OUTPUT_SCHEMA };

test('qwen,deepseek uses CODEX_OFFER_BINARY for the low slot even with Qwen credentials', async () => {
  const f = temporaryOfferStore(() => now);
  try {
    vi.stubEnv('CODEX_OFFER_BINARY', responder(f.dir, priceReading));
    vi.stubEnv('QWEN_API_KEY', 'fixture-only');
    vi.stubEnv('VERIFICATION_PROVIDER_CHAIN', 'qwen,deepseek');
    const transport = vi.fn();
    const outcomes: ModelOutcome[] = [];
    const complete = collectorProviders(f.store, offerConfig(), transport, row => outcomes.push(row));
    expect(await complete('verification', verificationInput, scope)).toMatchObject(PRICE_READERS[1]);
    expect(transport).not.toHaveBeenCalled();
    expect(codexEfforts(f.dir)).toEqual(['model_reasoning_effort=low']);
    expect(outcomes).toEqual([
      expect.objectContaining({ role: 'verification', provider: CODEX_MODEL, reasoning_effort: 'low', fallback_reason: null, error: null, tokens: 45 }),
    ]);
    const rows = f.store.db.prepare("SELECT data FROM offer_metric_events WHERE kind='model'").all();
    expect(rows.map(row => JSON.parse(String(row.data)))).toEqual([
      expect.objectContaining({ role: 'verification', ...PRICE_READERS[1], total: 45 }),
    ]);
  } finally { f.close(); }
});

test('a failed low call and its low fallback share only the verification budget', async () => {
  const f = temporaryOfferStore(() => now);
  try {
    vi.stubEnv('VERIFICATION_PROVIDER_CHAIN', 'qwen,deepseek');
    const config = offerConfig();
    config.providers.verification.budget.cycle.calls = 2;
    const complete = collectorProviders(f.store, config, vi.fn(), () => {},
      { binary: responder(f.dir, priceReading, undefined, [1]) });
    expect(await complete('verification', verificationInput, scope)).toMatchObject(PRICE_READERS[0]);
    await expect(complete('verification', verificationInput, scope)).rejects.toThrow('offer_provider_budget');
    expect(await complete('extraction', verificationInput, scope)).toMatchObject(PRICE_READERS[0]);
    expect(codexEfforts(f.dir)).toEqual(['model_reasoning_effort=low', 'model_reasoning_effort=low', 'model_reasoning_effort=low']);
  } finally { f.close(); }
});

test('the report labels a DeepSeek verification fallback as deepseek', () => {
  const f = temporaryOfferStore(() => now);
  try {
    const report = new OfferReport(f.dir, 'run', 'cycle');
    report.model({ run: 'run', cycle: 'cycle', role: 'verification', provider: LEGACY_PRICE_MODELS[0],
      fallback_reason: 'qwen_backoff', attempted: true, error: null, tokens: 10 });
    const line = JSON.parse(readFileSync(join(f.dir, 'outcomes.jsonl'), 'utf8').trim());
    expect(line).toMatchObject({ verification_provider: 'deepseek', verification_reason: 'qwen_backoff' });
  } finally { f.close(); }
});

test.each([undefined, 'qwen,deepseek', 'qwen,deepseek,codex', 'qwen,codex,deepseek', 'deepseek,codex,qwen'])(
  'unavailable readers fall back in order and are skipped until the next cycle (%s)', async chain => {
  const f = temporaryOfferStore(() => now);
  try {
    vi.stubEnv('VERIFICATION_PROVIDER_CHAIN', chain);
    vi.stubEnv('CODEX_OFFER_BINARY', responder(f.dir, priceReading, undefined, [1, 4]));
    const outcomes: ModelOutcome[] = [];
    const report = new OfferReport(f.dir, scope.run, scope.cycle);
    const complete = collectorProviders(f.store, offerConfig(), vi.fn(), row => { outcomes.push(row); report.model(row); });
    for (let i = 0; i < 2; i++) {
      expect(await complete('verification', verificationInput, scope)).toMatchObject({ model: CODEX_MODEL, reasoning_effort: 'low' });
    }
    expect(outcomes.map(row => [row.reasoning_effort, row.fallback_reason, row.error])).toEqual([
      ['low', null, 'codex_exit'], ['low', 'codex_exit', null], ['low', 'codex_exit', null],
    ]);
    expect(report.heartbeat()).toMatchObject({ verification_provider: 'codex', verification_model: CODEX_MODEL,
      verification_reasoning_effort: 'low', verification_reason: 'codex_exit', codex_calls_attempted: 3, codex_calls_succeeded: 2 });
    expect(complete.readerFor?.('verification', scope.cycle)?.reasoning_effort).toBe('low');
    expect(complete.readerFor?.('verification', 'next')?.reasoning_effort).toBe('low');
    await complete('verification', verificationInput, { ...scope, cycle: 'next' });
    expect(codexEfforts(f.dir)).toEqual(Array(5).fill('model_reasoning_effort=low'));
  } finally { f.close(); }
});

test.each([
  ['qwen,deepseek', 75, ['low', 'low']],
  ['codex', 1, ['low']],
] as const)('verification recovers in the same cycle when all readers exit (%s, exit %i)', async (chain, exit, efforts) => {
  const f = temporaryOfferStore(() => now);
  try {
    vi.stubEnv('VERIFICATION_PROVIDER_CHAIN', chain);
    vi.stubEnv('CODEX_OFFER_BINARY', fake(f.dir, `process.exit(${exit});`));
    const outcomes: ModelOutcome[] = [];
    const complete = collectorProviders(f.store, offerConfig(), vi.fn(), row => outcomes.push(row));
    await expect(complete('verification', verificationInput, scope)).rejects.toThrow('codex_exit');
    expect(outcomes.map(row => [row.reasoning_effort, row.error])).toEqual(efforts.map(effort => [effort, 'codex_exit']));

    responder(f.dir, priceReading);
    expect(complete.readerFor('verification', scope.cycle)?.reasoning_effort).toBe(efforts[0]);
    expect(await complete('verification', verificationInput, scope)).toMatchObject({ reasoning_effort: efforts[0] });
    expect(codexEfforts(f.dir)).toEqual(['model_reasoning_effort=' + efforts[0]]);
  } finally { f.close(); }
});

test('a missing CLI exhausts each verification slot once per cycle', async () => {
  const f = temporaryOfferStore(() => now);
  try {
    vi.stubEnv('VERIFICATION_PROVIDER_CHAIN', 'qwen,deepseek,codex');
    const outcomes: ModelOutcome[] = [];
    const complete = collectorProviders(f.store, offerConfig(), vi.fn(), row => outcomes.push(row));
    for (let i = 0; i < 2; i++) await expect(complete('verification', verificationInput, scope)).rejects.toThrow('codex_spawn');
    expect(outcomes.map(row => [row.reasoning_effort, row.fallback_reason, row.error])).toEqual([
      ['low', null, 'codex_spawn'], ['low', 'codex_spawn', 'codex_spawn'],
    ]);
    expect(complete.readerFor?.('verification', scope.cycle)).toBeUndefined();
    await expect(complete('verification', verificationInput, { ...scope, cycle: 'next' })).rejects.toThrow('codex_spawn');
    expect(outcomes).toHaveLength(4);
  } finally { f.close(); }
});

test('malformed verification output cannot trigger another attempt', async () => {
  const f = temporaryOfferStore(() => now);
  try {
    const complete = collectorProviders(f.store, offerConfig(), vi.fn(), () => {}, { binary: responder(f.dir, '{') });
    await expect(complete('verification', { ...verificationInput, user: '스토케' }, scope)).rejects.toThrow('codex_invalid_json');
    expect(codexEfforts(f.dir)).toEqual(['model_reasoning_effort=low']);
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

test.each(['qwen', 'qwen,codex', 'codex', 'deepseek'])(
  'legacy effort settings cannot override extraction or the configured verifier (%s)', async chain => {
  const f = temporaryOfferStore(() => now);
  try {
    vi.stubEnv('EXTRACTION_PROVIDER', 'auto');
    vi.stubEnv('DEEPSEEK_API_KEY', 'fixture-only');
    vi.stubEnv('QWEN_API_KEY', '');
    vi.stubEnv('VERIFICATION_PROVIDER_CHAIN', chain);
    vi.stubEnv('VERIFICATION_CODEX_REASONING_EFFORT', 'medium');
    const complete = collectorProviders(f.store, offerConfig(), vi.fn(), () => {},
      { binary: responder(f.dir, extraction), reasoningEffort: 'medium' });
    expect(await complete('extraction', { ...input, user: '스토케' }, scope)).toMatchObject({ model: CODEX_MODEL });
    expect(await complete('verification', { ...input, user: '스토케' }, scope)).toMatchObject({ model: CODEX_MODEL });
    expect(codexEfforts(f.dir)).toEqual(['model_reasoning_effort=low', 'model_reasoning_effort=low']);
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

test('accepts only the actual and historical reader IDs in their original roles', () => {
  for (const model of [LEGACY_PRICE_MODELS[1], LEGACY_PRICE_MODELS[0], LEGACY_CODEX_MODEL, CODEX_MODEL]) expect(validReaderModel(1, model)).toBe(true);
  expect(validReaderModel(1, 'unknown-model')).toBe(false);
  expect(validReaderModel(0, LEGACY_PRICE_MODELS[1])).toBe(false);
});

test('a verification cap stops the request before transport or fallback', async () => {
  vi.stubEnv('QWEN_API_KEY', 'fixture-only');
  vi.stubEnv('AGAMAJUNG_AI_CYCLE_CALL_CAP', '0');
  const f = temporaryOfferStore(() => now);
  try {
    const transport = vi.fn();
    const observe = vi.fn();
    const complete = collectorProviders(f.store, offerConfig(), transport, observe, { binary: join(f.dir, 'codex-must-not-run') });
    await expect(complete('verification', input, scope)).rejects.toMatchObject({ code: 'offer_provider_budget', attempted: false });
    expect(observe).toHaveBeenCalledTimes(1);
    expect(transport).not.toHaveBeenCalled();
  } finally { f.close(); }
});

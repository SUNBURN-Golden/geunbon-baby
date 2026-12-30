import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { createPriceVerifier, productText, type PriceCompletion } from '../crawler/src/deal-prices/verify';
import { backfillApi, runPriceBackfill, type BackfillApi } from '../crawler/src/deal-prices/backfill';
import { collectThreadsPost, fetchThreadsPost } from '../crawler/src/deal-prices/threads';
import { assessPriceEvidence, digest, metadataStart, offerDeadlinePrecision, parsePriceEvidence, LEGACY_MEDIUM_READER, LEGACY_XHIGH_READER, LEGACY_ASTRA_PRICE_MODELS, LEGACY_PRICE_MODELS, PRICE_READERS, PRICE_VERIFIER,
  readRetailConfiguration, type Configuration, type PriceEvidence, type Reading } from '../shared/deal-price-evidence';
import { checkedAt, endsAt, exampleEvidence, mockReading, offerHtml, officialHtml, officialUrl, officialScope } from './helpers/verified-deal-prices';
import { preparePage } from '../crawler/src/deepseek-web/page-content';
import { checkExtraction, validateExtraction } from '../crawler/src/deepseek-web/extract';
import { readQueuePrices } from '../crawler/src/deal-prices/review-sidecar';
import type { ReviewQueueItem } from '../crawler/src/deepseek-web/types';

const offer = 'https://fixture.example/deepseek-web-sample';
const at = checkedAt;
const usage = { prompt_tokens: 14, completion_tokens: 16, total_tokens: 30 };
const sourceText = (input: string) => (JSON.parse(input.split('\n').at(-1)!) as { untrusted_source_data: string }).untrusted_source_data;

function setup({
  change,
  comparison = officialHtml,
  allowed = (): boolean => true,
}: { change?: (reading: Reading, index: number, official: boolean) => void; comparison?: string; allowed?: () => boolean } = {}) {
  const complete = vi.fn<PriceCompletion>(async (index, input) => {
    const official = input.user.startsWith('Read the manufacturer');
    const reading = mockReading(sourceText(input.user), official);
    change?.(reading, index, official);
    return { content: JSON.stringify(reading), ...PRICE_READERS[index], usage };
  });
  const official = vi.fn(async () => allowed() ? {
    url: officialUrl, text: productText(comparison, officialUrl), observedAt: at,
    approval: { id: officialScope.id, revision: officialScope.revision }, approvedAt: officialScope.approved_at,
  } : null);
  const verify = createPriceVerifier({ complete, official });
  return { verify, complete, official };
}

test('both blind providers receive byte-identical privacy-filtered HTML captures for each of the two sources', async () => {
  const { verify, complete, official } = setup();
  const source = productText(offerHtml.replace('<p>배송비', '<p>우리 아기 이름: Fixture</p><p>배송비'), offer);
  const evidence = await verify(offer, source, at);
  expect(await parsePriceEvidence(evidence)).toEqual(evidence);
  expect(assessPriceEvidence(evidence)).toMatchObject({ outcome: 'verified', facts: { deal_price_krw: 390000, list_price_krw: 430000, ends_at: endsAt } });
  expect(complete.mock.calls.map(call => call[0])).toEqual([0, 1, 0, 1]);
  const inputs = complete.mock.calls.map(call => call[1]);
  expect(inputs[0]).toEqual(inputs[1]);
  expect(inputs[2]).toEqual(inputs[3]);
  expect(inputs[0].user).not.toContain('우리 아기 이름');
  expect(sourceText(inputs[2].user)).not.toContain('700,000');
  expect(evidence.offer?.source.text).toBe(sourceText(inputs[0].user));
  expect(evidence.official?.source.text).toBe(sourceText(inputs[2].user));
  expect(await verify(offer, source, at, evidence)).toEqual(evidence);
  expect(complete).toHaveBeenCalledTimes(4);
  expect(official).toHaveBeenCalledTimes(2);
});

test.each([
  [LEGACY_XHIGH_READER, LEGACY_MEDIUM_READER],
  [LEGACY_MEDIUM_READER, LEGACY_MEDIUM_READER],
  [LEGACY_MEDIUM_READER, PRICE_READERS[1]],
  [PRICE_READERS[0], LEGACY_MEDIUM_READER],
] as const)('stored pair %# remains valid but cannot supply cached low readings', async (first, second) => {
  const source = productText(offerHtml, offer);
  const prior = await setup().verify(offer, source, at);
  const legacy = { ...prior, verifier: PRICE_VERIFIER, models: [first, second] } as const;
  expect(await parsePriceEvidence(legacy)).toEqual(legacy);
  const { verify, complete } = setup();
  expect((await verify(offer, source, at, legacy)).models).toEqual(PRICE_READERS);
  expect(complete).toHaveBeenCalledTimes(4);
});

test('a reused response or copied session cannot verify a price', async () => {
  const source = productText(offerHtml, offer);
  const response = { ...PRICE_READERS[0], usage, content: JSON.stringify(mockReading(source, false)) };
  for (const complete of [async () => response, async () => ({ ...response, run_id: 'same' })]) {
    const verify = createPriceVerifier({ complete, official: async () => null });
    expect(assessPriceEvidence(await verify(offer, source, at)).outcome).toBe('provider_retryable');
  }
  const evidence = await setup().verify(offer, source, at);
  evidence.official!.readings[1] = evidence.official!.readings[0];
  expect(await parsePriceEvidence(evidence)).toBeNull();
  expect(assessPriceEvidence(evidence).outcome).toBe('provider_retryable');
});

test.each([LEGACY_PRICE_MODELS, LEGACY_ASTRA_PRICE_MODELS] as const)(
  'historical %s / %s evidence stays valid but cannot fill a new Astra price cache', async (first, second) => {
  const source = productText(offerHtml, offer);
  const prior = await setup().verify(offer, source, at);
  const legacy = { ...prior, verifier: PRICE_VERIFIER, models: [first, second] } as const;
  expect(await parsePriceEvidence(legacy)).toEqual(legacy);
  expect(await parsePriceEvidence({ ...legacy, models: ['unknown', second] })).toBeNull();
  expect(await parsePriceEvidence({ ...legacy, models: [LEGACY_XHIGH_READER, LEGACY_XHIGH_READER] })).toBeNull();
  const { verify, complete } = setup();
  const current = await verify(offer, source, at, legacy);
  expect(complete.mock.calls.map(([reader]) => reader)).toEqual([0, 1, 0, 1]);
  expect(current.models).toEqual(PRICE_READERS);
  expect(await parsePriceEvidence({ ...current, models: [PRICE_READERS[0], LEGACY_XHIGH_READER] })).toBeNull();
  expect(await parsePriceEvidence({ ...current, models: [PRICE_READERS[0], { model: first }] })).toBeNull();
  expect(await parsePriceEvidence(current)).toEqual(current);
  expect(assessPriceEvidence(current).outcome).toBe('verified');
});

test.each([
  ['missing_offer_price', (reading: Reading, _index: number, official: boolean) => { if (!official) reading.amount = null; }],
  ['missing_list_price', (reading: Reading, _index: number, official: boolean) => { if (official) reading.amount = null; }],
  ['missing_deadline', (reading: Reading) => { reading.deadline = null; }],
  ['offer_price_disagreement', (reading: Reading, index: number, official: boolean) => { if (!official && index) reading.amount = 390001; }],
  ['deadline_disagreement', (reading: Reading, index: number, official: boolean) => {
    if (!official && index) reading.deadline!.quote += ' 23:59:59';
  }],
  ['unsupported_offer_price', (reading: Reading, _index: number, official: boolean) => { if (!official) reading.amount = 3000; }],
  ['unsupported_deadline', (reading: Reading, _index: number, official: boolean) => {
    if (!official) reading.deadline!.quote = '마감일: 2027년 11월 24일';
  }],
  ['list_price_disagreement', (reading: Reading, index: number, official: boolean) => { if (official && index) reading.amount = 430001; }],
] as const)('%s remains private', async (outcome, change) => {
  const { verify } = setup({ change });
  expect(assessPriceEvidence(await verify(offer, productText(offerHtml, offer), at))).toEqual({ outcome });
});

test('a separately fetched wrong configuration, inaccessible body, or denied official path each stays private', async () => {
  const source = productText(offerHtml, offer);
  const mismatch = setup({ comparison: officialHtml.replace('Natural', 'White') });
  expect(assessPriceEvidence(await mismatch.verify(offer, source, at))).toEqual({ outcome: 'configuration_mismatch' });
  let allowed = true;
  const denied = setup({ allowed: () => allowed });
  const first = await denied.verify(offer, source, at);
  expect(assessPriceEvidence(first).outcome).toBe('verified');
  allowed = false;
  expect(assessPriceEvidence(await denied.verify(offer, source, at, first)).outcome).toBe('missing_official_coverage');
  expect(denied.complete.mock.calls).toHaveLength(4);
  const noBody = setup({ comparison: '<main>Please sign in</main>' });
  expect(assessPriceEvidence(await noBody.verify(offer, source, at)).outcome).toBe('source_inaccessible');
});

test('zero requires an explicit whole-configuration price and successful unusable responses stay retryable', async () => {
  const whole = productText(offerHtml.replace('공구가: 390,000원', '전체 공구가: 0원'), offer);
  const { verify } = setup();
  expect(assessPriceEvidence(await verify(offer, whole, at)).facts?.deal_price_krw).toBe(0);
  expect(assessPriceEvidence(await verify(offer, whole.replace('전체 ', ''), at)).outcome).toBe('unsupported_offer_price');
  const complete = vi.fn<PriceCompletion>(async index => {
    if (!index) throw new Error('fixture provider failure');
    return { content: '', ...PRICE_READERS[index], usage };
  });
  const retry = createPriceVerifier({ complete, official: async () => null });
  expect(assessPriceEvidence(await retry(offer, whole, at)).outcome).toBe('provider_retryable');
  expect(complete.mock.calls.map(call => call[0])).toEqual([0, 1]);
});

test('a fully dated range verifies its inclusive KST end, while partial and conflicting ranges fail', async () => {
  const { verify } = setup();
  const source = productText(offerHtml, offer);
  const range = source.replace('마감일: 2026년 11월 24일', '공구기간: 2026년 11월 22일 ~ 2026년 11월 24일');
  expect(assessPriceEvidence(await verify(offer, range, at)).facts?.ends_at).toBe(endsAt);
  expect(assessPriceEvidence(await verify(offer, range.replace('공구기간:', '기간:'), at)).facts?.ends_at).toBe(endsAt);
  for (const closure of ['공구 마감됨', '안내: 공구 마감됨', '공구 종료']) {
    expect(assessPriceEvidence(await verify(offer, range + '\n' + closure, at)).facts?.ends_at).toBe(endsAt);
  }
  expect(assessPriceEvidence(await verify(offer, range.replace('~ 2026년', '~'), at)).outcome).toBe('unsupported_deadline');
  expect(assessPriceEvidence(await verify(offer, range + '\n마감일: 2026년 11월 25일', at)).outcome).toBe('unsupported_deadline');
});

const campaignUrl = 'https://www.ssg.com/item/dealItemView.ssg?itemId=1000886333521&salestrNo=1002&siteNo=6009';
const daiichiUrl = 'https://www.babyseatmall.net/?act=shop.goods_view&CM=11695';
const campaignAt = '2026-12-02T12:30:00.000Z';
const campaignEnd = '2026-12-06T14:59:59.999Z';
const campaignTitle = '[11/27~12/06] 다이치 카시트/유모차/아기침대 특가전';

test('anchors the SSG campaign start to the beginning of the written KST day', () => {
  const start = '2026-11-26T15:00:00.000Z';
  for (const observedAt of [start, campaignAt, campaignEnd]) {
    expect(metadataStart(campaignTitle, observedAt)).toBe(start);
  }
  for (const observedAt of [undefined, 'invalid', '2026-11-26T14:59:59.999Z', '2026-12-06T15:00:00.000Z']) {
    expect(metadataStart(campaignTitle, observedAt)).toBeNull();
  }
  expect(metadataStart(`${campaignTitle}\n[11/28~12/06] 특가전`, campaignAt)).toBeNull();
  expect(metadataStart('[12/29~01/03] 특가전', '2026-12-31T15:00:00.000Z')).toBe('2026-12-28T15:00:00.000Z');
});

test.each(['공구 시작: 2026-11-27', '기간: 2026-11-27 ~ 2026-12-06'])(
  'reads the explicit year in %s without a capture timestamp', quote => {
    expect(metadataStart(quote)).toBe('2026-11-26T15:00:00.000Z');
  },
);

async function campaignEvidence({ sale = '판매가격698,000원', regular = '소비자가 990,000원',
  period = campaignTitle, periodQuote = '', observedAt = campaignAt } = {}) {
  const evidence = await exampleEvidence(campaignUrl, 698000, 990000);
  for (const kind of ['offer', 'official'] as const) {
    const source = evidence[kind]!;
    const inHeading = kind === 'offer' && period.startsWith('[상품] ');
    const original = inHeading ? source.source.text.replace(/^\[상품\] .+/, period) : source.source.text;
    const reading = mockReading(original, kind === 'official');
    const text = original.slice(0, reading.price!.start) +
      (kind === 'offer' ? [sale, '정상가격990,000원', ...(inHeading ? [] : [period])].join('\n') : regular);
    const span = (quote: string) => ({ start: text.indexOf(quote), quote });
    const updated = { ...reading, price: span(kind === 'offer' ? sale.split('\n').at(-1)! : regular),
      deadline: kind === 'offer' ? span(periodQuote || period) : null };
    source.source = { ...source.source, url: kind === 'offer' ? campaignUrl : daiichiUrl, text, hash: await digest(text), observed_at: observedAt };
    source.readings = [updated, structuredClone(updated)];
  }
  return evidence;
}

test.each([
  ['판매가격698,000원', '정상가격990,000원'],
  ['판매가 698,000원', '정상가격 990,000원'],
  ['판매가격 698,000원', '소비자가 990,000원'],
])('verifies %s with %s on the approved list-price source', async (sale, regular) => {
  const evidence = await campaignEvidence({ sale, regular });
  expect(await parsePriceEvidence(evidence)).toEqual(evidence);
  expect(assessPriceEvidence(evidence)).toMatchObject({ outcome: 'verified', facts: {
    deal_price_krw: 698000, list_price_krw: 990000, ends_at: campaignEnd, list_price_source_url: daiichiUrl,
  } });
  expect(assessPriceEvidence({ ...evidence, official: null, official_approval: null })).toEqual({ outcome: 'missing_official_coverage' });
});

test.each([
  [campaignTitle, '[11/27~12/06]'],
  ['[상품] ' + campaignTitle, '[11/27~12/06]'],
  ['[11/27~12/06]', '[11/27~12/06]'],
  ['11/27~12/06', '11/27~12/06'],
  ['기간 11/27~12/06', '기간 11/27~12/06'],
  ['판매 기간: 11/27~12/06', '판매 기간: 11/27~12/06'],
  ['공구 기간 [11/27~12/06]', '공구 기간 [11/27~12/06]'],
])('a written %s period ends at the last millisecond of the KST day', async (period, periodQuote) => {
  const evidence = await campaignEvidence({ period, periodQuote });
  expect(assessPriceEvidence(evidence).facts?.ends_at).toBe(campaignEnd);
  expect(offerDeadlinePrecision(evidence.offer!.readings[0], evidence.offer!.source.observed_at)).toBe('day');
});

test('an omitted year is anchored to the KST capture, including at midnight and across New Year', async () => {
  expect(assessPriceEvidence(await campaignEvidence({ observedAt: campaignEnd })).facts?.ends_at).toBe(campaignEnd);
  expect(assessPriceEvidence(await campaignEvidence({ observedAt: '2026-12-06T15:00:00.000Z' })).outcome).toBe('unsupported_deadline');
  for (const observedAt of ['2026-12-31T14:59:59.999Z', '2026-12-31T15:00:00.000Z']) {
    expect(assessPriceEvidence(await campaignEvidence({ period: '[12/29~01/03]', observedAt })).facts?.ends_at).toBe('2027-01-03T14:59:59.999Z');
  }
  for (const period of ['[12/03~12/06]', '[11/31~12/06]', '[12/06~11/27]', '안내 [11/27~12/06]', '마감일: 12/06']) {
    expect(assessPriceEvidence(await campaignEvidence({ period })).outcome).toBe('unsupported_deadline');
  }
});

test('the retail labels still require exact, unambiguous product prices and dates', async () => {
  for (const sale of ['698,000원', '배송비 698,000원', '할부 판매가격698,000원', '액세서리\n판매가격698,000원']) {
    expect(assessPriceEvidence(await campaignEvidence({ sale })).outcome).toBe('unsupported_offer_price');
  }
  for (const regular of ['990,000원', '판매가 990,000원']) {
    expect(assessPriceEvidence(await campaignEvidence({ regular })).outcome).toBe('unsupported_list_price');
  }
  const evidence = await campaignEvidence();
  for (const reading of evidence.offer!.readings) reading!.amount = 698001;
  expect(assessPriceEvidence(evidence).outcome).toBe('unsupported_offer_price');
  const inventedDate = await campaignEvidence({ periodQuote: '[11/27~12/07]' });
  for (const reading of inventedDate.offer!.readings) reading!.deadline!.start = inventedDate.offer!.source.text.indexOf(campaignTitle);
  expect(assessPriceEvidence(inventedDate).outcome).toBe('unsupported_deadline');
  expect(assessPriceEvidence(await campaignEvidence({
    period: `${campaignTitle}\n판매 기간: 11/27~12/07`, periodQuote: '[11/27~12/06]',
  })).outcome).toBe('unsupported_deadline');
});

const retailCatalog = { brand: '다이치', model: '원픽스 360 플러스' };
const ssgProduct = '원픽스 360 플러스 아이사이즈 회전형 신생아 카시트 ISOFIX / 사은품';
const officialProduct = '원픽스 360 플러스 아이사이즈 인디고 블랙+선바이저';
const unspecified: Configuration = { ...retailCatalog, generation: '', option: '', quantity: '', bundle: '' };

async function retailEvidence(offerLabels = '', officialLabels = offerLabels, {
  catalog = retailCatalog, offerTitle = ssgProduct, officialTitle = officialProduct, officialBrand = retailCatalog.brand,
} = {}) {
  const source = async (official: boolean): Promise<NonNullable<PriceEvidence['offer']>> => {
    const priceQuote = official ? '소비자가 990,000원' : '판매가격 698,000원';
    const labels = official ? officialLabels : offerLabels;
    const priceLine = labels.startsWith('[옵션 행] ') ? labels + ' | ' + priceQuote : [labels, priceQuote].filter(Boolean).join('\n');
    const text = [
      '[상품] ' + (official ? officialBrand + ' ' + officialTitle : retailCatalog.brand + ' ' + offerTitle),
      priceLine,
      ...(official ? [] : [campaignTitle]),
    ].join('\n');
    const span = (quote: string) => ({ start: text.indexOf(quote), quote });
    const price = span(priceQuote);
    const config = readRetailConfiguration(text, price, catalog);
    const reading: Reading = {
      amount: official ? 990000 : 698000, price, deadline: official ? null : span(campaignTitle),
      configuration: config?.configuration ?? null, identity: config?.identity ?? null,
    };
    return { source: { url: official ? daiichiUrl : campaignUrl, text, hash: await digest(text), observed_at: campaignAt },
      readings: [reading, structuredClone(reading)] };
  };
  const offer = await source(false);
  return {
    verifier: PRICE_VERIFIER, models: PRICE_READERS, offer_url: campaignUrl, offer, official: await source(true), failed: null,
    official_approval: { id: 'a'.repeat(64), revision: 2, variant: {
      id: 'onefix', catalog_id: 'model-44', site_model_id: 'model-44', model_aliases: [], brand_aliases: [], skus: [],
      configuration: offer.readings[0]?.configuration ?? { ...unspecified, ...catalog },
    } },
  } satisfies PriceEvidence;
}

test('verifies the Daiichi Onefix card and official heading with unspecified configuration fields', async () => {
  const evidence = await retailEvidence();
  expect(await parsePriceEvidence(evidence, true)).toEqual(evidence);
  const reading = evidence.offer.readings[0]!;
  expect(reading.identity).toEqual({
    brand: { start: '[상품] '.length, quote: '다이치' },
    model: { start: '[상품] 다이치 '.length, quote: '원픽스 360 플러스' },
    generation: null, option: null, quantity: null, bundle: null,
  });
  expect(assessPriceEvidence(evidence, retailCatalog)).toMatchObject({ outcome: 'verified', facts: {
    configuration: unspecified, deal_price_krw: 698000, list_price_krw: 990000, ends_at: campaignEnd,
  } });
  expect(assessPriceEvidence(evidence, { ...retailCatalog, model: '원픽스360 플러스' })).toEqual({ outcome: 'configuration_mismatch' });
  expect(assessPriceEvidence({ ...evidence, official: null, official_approval: null }).outcome).not.toBe('verified');
  expect(assessPriceEvidence({ ...evidence, official_approval: null }).outcome).not.toBe('verified');
});

test.each([
  ['블리바 픽스 에어 i-Size 바구니',
    '블리바 360 픽스 에어 아이사이즈 신생아 바구니 카시트 / 사은품: 선바이저+보호매트',
    '블리바 픽스 에어 i-Size 바구니 카시트 에어 베이지 (ISOFIX 베이스 포함)'],
  ['더 스페이스 휴대용 유모차',
    '더 스페이스 휴대용 기내반입 컴팩트 유모차 원터치 폴딩 / 사은품: 트래블백+모기장',
    '더 스페이스 휴대용 유모차 팬텀 블랙+트래블백+모기장'],
])('does not substitute a similar SSG title for catalog model %s', async (model, offerTitle, officialTitle) => {
  const evidence = await retailEvidence('', '', { catalog: { ...retailCatalog, model }, offerTitle, officialTitle });
  expect(evidence.offer.readings[0]?.identity).toBeNull();
  expect(evidence.official.readings[0]?.identity?.model.quote).toBe(model);
  expect(assessPriceEvidence(evidence)).toEqual({ outcome: 'configuration_mismatch' });
});

test('accepts matching labels from lines and the priced option row and rejects missing or conflicting labels', async () => {
  const offerLabels = '세대: 플러스\n옵션: 아이사이즈\n수량: 1개\n구성: 카시트';
  const officialLabels = '[옵션 행] 세대: 플러스 | 옵션: 아이사이즈 | 수량: 1개 | 구성: 카시트';
  const evidence = await retailEvidence(offerLabels, officialLabels);
  expect(assessPriceEvidence(evidence)).toMatchObject({ outcome: 'verified', facts: { configuration: {
    ...retailCatalog, generation: '플러스', option: '아이사이즈', quantity: '1개', bundle: '카시트',
  } } });
  for (const labels of [
    '', officialLabels.replace('수량: 1개', '수량: 0개'), officialLabels.replace('수량: 1개', '수량: 2개'),
    officialLabels.replace('수량: 1개', '수량: 1개 이상'), officialLabels.replace('세대: 플러스', '세대: 기본'),
    officialLabels.replace('옵션: 아이사이즈', '옵션: 블랙'), officialLabels.replace('구성: 카시트', '구성: 카시트+선바이저'),
    officialLabels + ' | 옵션: 블랙', officialLabels + ' | 모델: 원픽스 360', officialLabels + ' | 브랜드: 다른 브랜드',
  ]) {
    expect(assessPriceEvidence(await retailEvidence(offerLabels, labels))).toEqual({ outcome: 'configuration_mismatch' });
  }
});

test('retail identity spans must identify the catalog terms in the selected heading or their matching labels', async () => {
  const labels = '브랜드: 다이치\n모델: 원픽스 360 플러스';
  const evidence = await retailEvidence(labels);
  expect(evidence.offer.readings[0]?.identity?.model.quote).toBe('모델: 원픽스 360 플러스');
  expect(assessPriceEvidence(evidence).outcome).toBe('verified');
  expect(assessPriceEvidence(await retailEvidence(labels, labels, { officialBrand: '다른 브랜드' }))).toEqual({ outcome: 'configuration_mismatch' });
  evidence.offer.readings[1]!.identity!.model = { start: '[상품] 다이치 '.length, quote: '원픽스 360' };
  expect(assessPriceEvidence(evidence)).toEqual({ outcome: 'configuration_mismatch' });
  const invented = await retailEvidence();
  invented.official.readings[0]!.configuration!.quantity = '1개';
  expect(await parsePriceEvidence(invented, true)).toBeNull();
  expect(assessPriceEvidence(invented)).toEqual({ outcome: 'configuration_mismatch' });
});

test('Threads verifies exact author and post ID, rejects login walls, and checks authority before redirects', async () => {
  const url = 'https://www.threads.net/@fixture/post/abc';
  const html = `<main><article data-post-id="abc" data-author="@fixture"><div data-post-body>${offerHtml.replace(/<\/?(?:article|main)>/g, '')}</div></article></main>`;
  const respond = (body: string) => new Response(body, { headers: { 'content-type': 'text/html' } });
  const allow = vi.fn((source: string) => ({ allowed: source === 'social:www.threads.net', reason: 'approval_required', source_id: source, revision: 1 }) as const);
  const registry = { decide: allow };
  const fetchImpl = vi.fn(async () => respond(html));
  const send = vi.fn(async () => ({ id: 'queued', status: 'pending' }));
  const { verify } = setup();
  await expect(collectThreadsPost(url, { registry, verify, fetchImpl, send, api: new URL('https://site.test/api/v1/ingest'), token: 'fixture' }))
    .resolves.toMatchObject({ outcome: 'pending_review' });
  expect(fetchImpl).toHaveBeenCalledTimes(1);
  expect(send).toHaveBeenCalledWith(expect.any(URL), 'fixture', expect.objectContaining({ platform: 'threads', kind: 'threads_post', source_url: url, account: 'fixture' }));
  for (const body of ['<main>Log in to continue</main>', html.replace('data-post-id="abc"', 'data-post-id="wrong"'), `<div data-login-wall>${html}</div>`]) {
    expect(await fetchThreadsPost(url, registry, async () => respond(body))).toEqual({ outcome: 'source_inaccessible' });
  }
  fetchImpl.mockClear().mockResolvedValue(new Response(null, { status: 302, headers: { location: 'https://www.threads.com/@fixture/post/abc' } }));
  expect(await fetchThreadsPost(url, registry, fetchImpl)).toEqual({ outcome: 'source_inaccessible' });
  expect(fetchImpl).toHaveBeenCalledTimes(1);
  expect(allow.mock.calls.map(call => call[0]).at(-1)).toBe('social:www.threads.com');
});

test('backfill resumes a lost response, shares one observation across targets, and preserves review queue bytes', async () => {
  const scratch = await mkdtemp(join(tmpdir(), 'price-backfill-'));
  const queue = join(scratch, 'queue'), dir = join(scratch, 'checkpoint');
  try {
    await mkdir(queue, { mode: 0o700 });
    const completion = JSON.parse(await readFile(new URL('./fixtures/deepseek-web/mock-completion.json', import.meta.url), 'utf8'));
    const raw = validateExtraction(completion.content, offer, at.slice(0, 10));
    const page = preparePage(offerHtml, offer);
    const older = preparePage(offerHtml.replace('390,000', '375,000'), offer);
    const item: ReviewQueueItem = { id: 'fixture-review', status: 'pending', source_kind: 'public_web', verify_level: 'model_extract',
      created_at: at, extraction: checkExtraction(raw, page, at) };
    const oldItem = { ...item, id: 'old-review', extraction: checkExtraction(raw, older, at) };
    const bytes = [oldItem, item].map(row => JSON.stringify(row)).join('\n') + '\n';
    const path = join(queue, 'review-queue.jsonl');
    await writeFile(path, bytes, { mode: 0o600 });
    const evidence = await exampleEvidence(offer);
    const submitted = new Map<string, string>();
    const api: BackfillApi = {
      origin: 'https://site.test',
      page: vi.fn(async kind => ({ data: kind === 'ingest' ? [] : [{ id: kind, revision: '1', source_url: offer,
        captureHash: evidence.offer!.source.hash }], next_cursor: null })),
      submit: vi.fn(async (target, key) => {
        if (target.kind === 'candidate') return 'superseded';
        if (submitted.has(key)) return submitted.get(key)!;
        submitted.set(key, 'verified');
        throw new Error('lost response');
      }),
      counts: async () => ({ active: 1, ended: 0 }),
    };
    const verify = vi.fn(async () => evidence);
    const fetchOffer = vi.fn(async () => ({ text: evidence.offer!.source.text, contentHash: page.content_hash }));
    const input = { dir, queue, api, verify, fetchOffer, now: () => Date.parse(at) };
    await expect(runPriceBackfill(input)).rejects.toThrow('lost response');
    const resumed = await runPriceBackfill(input);
    expect(resumed.totals).toMatchObject({ verified: 2, superseded: 2, retryable: 0 });
    expect(resumed.public).toEqual({ active: 1, ended: 0 });
    expect(await runPriceBackfill(input)).toEqual(resumed);
    expect(await readFile(path, 'utf8')).toBe(bytes);
    expect(verify).toHaveBeenCalledTimes(1);
    expect(fetchOffer).toHaveBeenCalledTimes(1);
    expect(api.submit).toHaveBeenCalledTimes(3);
    expect(submitted.size).toBe(1);
    expect(await readQueuePrices(queue, oldItem)).toBeNull();
    expect(await readQueuePrices(queue, item)).toEqual(evidence);
    const mismatched = await runPriceBackfill({ ...input, dir: join(scratch, 'changed'), api: { ...api,
      page: async () => ({ data: [], next_cursor: null }) },
      fetchOffer: async () => ({ text: evidence.offer!.source.text, contentHash: older.content_hash }) });
    expect(mismatched.totals).toMatchObject({ verified: 0, superseded: 1, review_observation: 1 });
    expect(verify).toHaveBeenCalledTimes(2);
    expect(await readFile(path, 'utf8')).toBe(bytes);
  } finally { await rm(scratch, { recursive: true, force: true }); }
});

test('backfill submits a changed site capture and continues after a terminal legacy URL response', async () => {
  const scratch = await mkdtemp(join(tmpdir(), 'backfill-site-captures-'));
  try {
    const queue = join(scratch, 'queue'), dir = join(scratch, 'checkpoint');
    await mkdir(queue, { mode: 0o700 });
    const evidence = await exampleEvidence(offer);
    const changed = await exampleEvidence(offer, 400000);
    const legacy = 'https://09pangpang.com/post/8123?variant=natural';
    const posted: string[] = [];
    const fetchImpl = vi.fn<typeof fetch>(async (url, init) => {
      if (init?.method === 'POST') {
        const payload = JSON.parse(init.body as string);
        posted.push(payload.id);
        if (payload.id === 'legacy') {
          expect(payload.price_evidence).toMatchObject({ offer_url: legacy, failed: 'source_inaccessible', offer: null });
          return Response.json({ error: 'invalid_evidence' }, { status: 400 });
        }
        return Response.json({ data: { outcome: payload.capture_reason ?? 'verified' } });
      }
      const kind = new URL(String(url)).searchParams.get('kind');
      if (kind === 'counts') return Response.json({ data: { active: 0, ended: 0 } });
      return Response.json({ next_cursor: null, data: kind === 'candidate' ? [
        { id: 'legacy', revision: '1', source_url: legacy, captureHash: evidence.offer!.source.hash },
        { id: 'changed', revision: '1', source_url: offer, captureHash: changed.offer!.source.hash },
        { id: 'unchanged', revision: '1', source_url: offer, captureHash: evidence.offer!.source.hash },
      ] : [] });
    });
    const verify = vi.fn(async () => evidence);
    const fetchOffer = vi.fn(async () => ({ text: evidence.offer!.source.text, contentHash: null }));
    const api = backfillApi('https://site.test', 'offline-test-token', fetchImpl);
    const input = { dir, queue, api, verify, fetchOffer, now: () => Date.parse(at) };
    const result = await runPriceBackfill(input);
    expect(result.reasons).toEqual({ invalid_evidence: 1, capture_changed: 1, verified: 1 });
    expect(await runPriceBackfill(input)).toEqual(result);
    expect(posted).toEqual(['legacy', 'changed', 'unchanged']);
    expect(fetchOffer).toHaveBeenCalledTimes(1);
    expect(verify).toHaveBeenCalledTimes(1);
  } finally { await rm(scratch, { recursive: true, force: true }); }
});

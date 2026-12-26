import { readFileSync } from 'node:fs';
import { outsideProduct } from '../crawler/src/deepseek-web/page-content';
import { expect, test, vi } from 'vitest';
import { models as seedModels } from '../seed/models.json';
import { admissionAliasIndex, admissionDecision, admissionGates, applyPangpangTitleGate, isPangpangCategoryOnlyTitle, productFamily } from '../crawler/src/offers/admission';
import { offerConfig } from '../crawler/src/offers/config';
import { catalogSnapshot, discoveryLinks, emptyExtraction, offerCampaign, offerClueFailures, prepareProductRegions } from '../crawler/src/offers/evidence';
import { enqueuePublicSource, retireExcludedSources } from '../crawler/src/offers/frontier';
import type { ProviderClients } from '../crawler/src/offers/providers';
import { OfferRunner } from '../crawler/src/offers/runner';
import { storedSellerSchedule } from '../crawler/src/offers/seller-schedule';
import { sourceIdentity } from '../crawler/src/offers/source-identity';
import type { OfferTransport } from '../crawler/src/offers/transport';
import { assessPriceEvidence, digest, hasLabeledPrice, PRICE_MODELS } from '../shared/deal-price-evidence';
import { temporaryOfferStore } from './helpers/offer-store';
import { checkedAt, exampleEvidence, mockReading, offerHtml } from './helpers/verified-deal-prices';

const now = Date.parse(checkedAt);
const productUrl = 'https://shop.example.com/product/chair/557/category/319/display/1';
const template = productUrl.slice(0, -1) + '{$js-href}';
const post = 'https://09pangpang.com/post/927329';
const sale = '<div><span>공구가</span><span>68,900원</span></div>';
const end = '<dl><dt>마감일</dt><dd>2026-11-24</dd></dl>';
const html = (title: string, body = sale + end) => '<main><h1>' + title + '</h1>' + body + '</main>';
const prepare = (title: string, body?: string) => prepareProductRegions(html(title, body), productUrl)[0];

test.each([
  ['stroller', '유모차'], ['car_seat', '카시트 2세대'], ['high_chair', '트립트랩 내추럴'],
  ['bouncer', '바운서'], ['carrier', '아기띠 힙시트'], ['play_gym', '아기체육관'], ['mobile', '모빌'],
  ['bundle', '유모차 + 카시트 본품 포함 번들'],
])('uses the product scope for %s and recognizes sibling price and date fields', (family, title) => {
  const item = prepare(title + ' 공동구매');
  expect(item.text).toBe('[상품] ' + title + ' 공동구매\n공구가 68,900원\n마감일 2026-11-24');
  expect(productFamily(item, null)).toBe(family);
  expect(admissionGates(item, null, now)).toEqual([]);
});

const playmobil = '플레이모빌 XXL 피규어 산타 6629';
const playmobilOffer = playmobil + ' · 디유 공구';
const babyMobile = '하베브릭스 신생아 아기 모빌';

test.each([playmobil, playmobilOffer])('blocks Playmobil figures before extraction (%s)', title => {
  const item = prepare(title);
  expect(productFamily(item, null)).toBe('other');
  expect(admissionDecision(item, null, now)).toMatchObject({
    blocking: ['non_target_product'], allowExtraction: false, deferred: [],
  });
});

test.each([
  babyMobile, '아기 모빌', '신생아 모빌', '아기모빌', '신생아모빌', '모빌', 'Baby Mobile', 'Crib Mobile', '플레이모빌 아기 모빌',
])('recognizes a baby mobile in %s', title => {
  expect(productFamily(prepare(title), null)).toBe('mobile');
});

test('structured captures bind exact labels in the same product to both independent readings', async () => {
  const html = offerHtml.replace('<p>공구가: 390,000원</p>', '<table><tr><th>공구가:</th><td>390,000원</td></tr></table>')
    .replace('<p>마감일: 2026년 11월 24일</p>', '<dl><dt>마감일:</dt><dd>2026년 11월 24일</dd></dl>');
  const [{ text }] = prepareProductRegions(html, productUrl);
  const evidence = await exampleEvidence(productUrl);
  expect(text).toEqual(evidence.offer!.source.text);
  expect(assessPriceEvidence(evidence)).toMatchObject({ outcome: 'verified', facts: { deal_price_krw: 390000 } });
  const duplicated = text + '\n마감일: 2026년 11월 24일';
  const reading = mockReading(duplicated, false);
  evidence.offer!.source = { ...evidence.offer!.source, text: duplicated, hash: await digest(duplicated) };
  reading.deadline!.start = duplicated.lastIndexOf(reading.deadline!.quote);
  evidence.offer!.readings[1] = reading;
  expect(assessPriceEvidence(evidence).outcome).toBe('deadline_disagreement');
});

test('never joins adjacent products, option rows, shared prices, or unlabeled components', () => {
  const body = '<article><h2>아기띠 공구</h2><span>공구가</span></article>' +
    '<article><h2>바운서 공구</h2><span>50,000원</span></article><p data-scope="all-products">공구가 900원</p>';
  const items = prepareProductRegions(body, productUrl);
  expect(items).toHaveLength(2);
  for (const item of items) expect(hasLabeledPrice(item.text)).toBe(false);
  const table = '<table><tr><td>옵션: A</td><td>공구가</td><td>68,900원</td></tr>' +
    '<tr><td>옵션: B</td><td>배송비</td><td>2,000원</td></tr></table>';
  const region = prepare('아기띠 공구', table + end);
  expect(region.text).toContain('[옵션 행] 옵션: A | 공구가 68,900원\n[옵션 행] 옵션: B | 배송비 | 2,000원');
  expect(admissionGates(prepare('유모차 번들 공구', '<h2>구성품 가격</h2>' + sale + end), null, now)).toContain('bundle_total_missing');
  for (const field of ['배송비', '할부', '액세서리']) {
    expect(hasLabeledPrice(prepare('유모차 공구', sale.replace('공구가', field)).text)).toBe(false);
  }
});

test('product siblings retain separate purchase buttons and do not share a reused destination', () => {
  const link = (url: string) => '<a href="' + url + '">구매하기</a>';
  const page = '<main><h2>아기띠 공구</h2>' + link(productUrl) + '<h2>바운서 공구</h2>' + link(productUrl + '?sku=B') + '</main>';
  const items = prepareProductRegions(page, post);
  expect(items.map(item => item.purchaseLinks)).toEqual([[productUrl], [productUrl + '?sku=B']]);
  expect(discoveryLinks(page, post).every(item => item.locator.startsWith('link:') && item.relation === 'purchase_discovery')).toBe(true);
  const ambiguous = prepareProductRegions(page.replace('?sku=B', ''), post);
  expect(ambiguous.map(item => item.purchaseLinks)).toEqual([[], []]);
});

test('product numbers, options and campaign identity survive template normalization', () => {
  for (const path of [template, template.replace('{$js-href}', '%7B%24js-href%7D')])
    expect(sourceIdentity(path)).toEqual({ url: productUrl, template: true });
  const values = ['sku', 'variant', 'option_id', 'seller', 'round'].map(key => sourceIdentity(template + '?' + key + '=2')?.url);
  expect(new Set(values)).toHaveLength(5);
  expect(values.every(url => url?.startsWith(productUrl + '?'))).toBe(true);
  expect(sourceIdentity(template.replace('557', '558'))?.url).not.toBe(productUrl);
  expect(sourceIdentity(template.replace('/chair/', '/seat/'))?.url).not.toBe(productUrl);
  expect(sourceIdentity(template + '?product_no=558')).toBeNull();
  expect(sourceIdentity(template + '?product_no=557&product_no=557')).toBeNull();
  for (const path of [template + '?token=private', template + '?seller=010-1234-5678', template + '?option=private%40example.com',
    'https://shop.example.com/account?round=4', 'https://shop.example.com/news?seller=example',
    'https://shop.example.com/product/unknown/display/{$js-href}']) expect(sourceIdentity(path)).toBeNull();
  const detail = 'https://shop.example.com/product/detail.html';
  expect(sourceIdentity(detail)).toBeNull();
  expect(sourceIdentity(detail + '?product_no=42')?.url).toBe(detail + '?product_no=42');
});

function fixture(pages: Record<string, string | number>, clock = () => now, redirects: Record<string, string> = {}) {
  const f = temporaryOfferStore(clock);
  const config = offerConfig();
  const enqueue = (destination: string) => enqueuePublicSource(f.store, config, { destination, parent: 'https://shop.example.com/',
    source: new URL(destination).hostname, relation: 'link', locator: 'link:1', depth: 1, category: 'play_gym' });
  const transport = vi.fn<OfferTransport>(async (url): ReturnType<OfferTransport> => {
    if (redirects[url]) return { status: 302, finalUrl: url, body: '', headers: { location: redirects[url] }, cookies: [], bytes: Buffer.alloc(0) };
    const page = pages[url] ?? 404;
    const body = typeof page === 'string' ? page : '';
    return { status: typeof page === 'number' ? page : 200, finalUrl: url, body, headers: {}, cookies: [], bytes: Buffer.from(body) };
  });
  const complete = vi.fn<ProviderClients>(async role => ({
    model: PRICE_MODELS[role === 'extraction' ? 0 : 1], finish_reason: 'stop', usage: { total_tokens: 3, prompt_tokens: 2, completion_tokens: 1 },
    content: JSON.stringify({ metadata: emptyExtraction,
      price_reading: { amount: null, price: null, deadline: null, configuration: null, identity: null } }),
  }));
  const runner = new OfferRunner({ ...f, config, origin: 'https://site.example.com', transport, complete, journal: true,
    site: async () => ({ status: 404, data: null }) });
  return { ...f, enqueue, runner, transport, complete, config };
}

test('records the Playmobil rejection without calling a model', async () => {
  const f = fixture({ [productUrl]: html(playmobilOffer) });
  try {
    f.enqueue(productUrl);
    await f.runner.tick();
    expect(f.runner.report!.heartbeat().product_families.other?.prefilter_rejected_by_reason)
      .toMatchObject({ non_target_product: 1 });
    expect(f.complete).not.toHaveBeenCalled();
  } finally { f.close(); }
});

test('calls extraction for a baby mobile offer', async () => {
  const f = fixture({ [productUrl]: html(babyMobile + ' · 디유 공구') });
  try {
    f.enqueue(productUrl);
    await f.runner.tick();
    const extractions = f.complete.mock.calls.filter(([role]) => role === 'extraction');
    expect(extractions.map(([, , item]) => item.family)).toEqual(['mobile']);
  } finally { f.close(); }
});

test('one extraction across stored and rediscovered display placeholders, with original provenance retained', async () => {
  const f = fixture({ [productUrl]: html('트립트랩 공구') });
  try {
    f.store.db.prepare("INSERT INTO offer_frontier(url,source,lane,due_at) VALUES (?,'shop.example.com','public',0)").run(template);
    f.enqueue(template);
    f.enqueue(template.replace('{$js-href}', '%7B%24js-href%7D'));
    f.enqueue(productUrl);
    f.enqueue('https://shop.example.com/product/detail.html');
    retireExcludedSources(f.store);
    await f.runner.tick();
    await f.runner.tick();
    expect(f.complete.mock.calls.filter(([role]) => role === 'extraction')).toHaveLength(1);
    expect(f.complete.mock.calls[0][2].family).toBe('high_chair');
    expect(f.transport.mock.calls.some(([path]) => /js-href|detail\.html/.test(path))).toBe(false);
    expect(f.store.db.prepare('SELECT url FROM offer_frontier WHERE gone=0').all()).toEqual([{ url: productUrl }]);
    expect(f.store.db.prepare("SELECT parent FROM offer_discovery_edges WHERE destination=? AND relation='display_alias'").all(productUrl))
      .toContainEqual({ parent: template });
  } finally { f.close(); }
});

test('a template alone cannot originate a request or join a different option, round, seller or origin', async () => {
  const f = fixture({});
  try {
    f.enqueue(template);
    expect(f.store.db.prepare('SELECT url FROM offer_frontier').all()).toEqual([]);
    await f.runner.tick();
    expect(f.transport.mock.calls.some(([url]) => url.startsWith('https://shop.example.com/'))).toBe(false);
    const different = [productUrl.replace('shop.', 'other.'), productUrl + '?seller=two', productUrl + '?round=2', productUrl + '?option_id=2'];
    for (const url of different) f.enqueue(url);
    const aliases = () => f.store.db.prepare("SELECT destination FROM offer_discovery_edges WHERE relation='display_alias'").all();
    expect(aliases()).toEqual([]);
    f.enqueue(productUrl);
    expect(aliases()).toEqual([{ destination: productUrl }]);
    expect(f.store.db.prepare('SELECT url FROM offer_frontier').all()).toHaveLength(different.length + 1);
    expect(f.store.db.prepare("SELECT value FROM offer_runtime WHERE key LIKE 'pending_display:%'").all()).toEqual([]);
  } finally { f.close(); }
});

test('seller footer, inquiry and registration number cannot contribute campaign or schedule evidence', async () => {
  const footer = '<div class="xans-layout-footer"><h2>스토케 아기띠</h2>공구문의 · 사업자번호 123-45-67890' + sale + end + '</div>';
  const page = html('아기띠', footer + '<aside>스토케 공구</aside><div class="recommended">' + sale + '</div>');
  const item = prepareProductRegions(page, productUrl)[0];
  expect(item.text).toBe('[상품] 아기띠');
  expect(offerCampaign({ ...item, text: '공구문의 · 사업자번호 123-45-67890' })).toBe(false);
  expect(offerClueFailures('공구문의 · 사업자번호 123-45-67890')).toEqual(['missing_offer_price', 'missing_deadline']);
  const f = fixture({ [productUrl]: page });
  try {
    f.enqueue(productUrl);
    await f.runner.tick();
    expect(f.complete).not.toHaveBeenCalled();
  } finally { f.close(); }
});

test.each([
  ['세제 공구'], ['립밤 공구'], ['아기띠 전용 커버 공구'], ['클렌저 공구'], ['장난감 공구'], ['베이비 오일 공구'],
  ['Baby Carrier', '<p>Regular price $60</p><p>New colour</p>'],
  ['아기띠 공구', sale + '<p>마감일: 수량 소진 시</p>'],
  ['바운서 공구', sale + '<p>마감일: 2026-11-21</p>'],
  ['바운서 공구', sale + '<p>공구 시작일: 2026-11-23</p>' + end],
  ['바운서 공구', sale + '<span class="text-status">종료</span>' + end],
])('spends no model calls on irrelevant or ineligible product %s', async (title, body?: string) => {
  const f = fixture({ [productUrl]: html(title, body) });
  try {
    f.enqueue(productUrl);
    await f.runner.tick();
    expect(f.complete).not.toHaveBeenCalled();
  } finally { f.close(); }
});

test.each([['아기띠', 'carrier'], ['바운서', 'bouncer']] as const)('title-only %s is classified before extraction', async (name, family) => {
  const f = fixture({ [post]: html('허그파파 ' + name + ' 공구', '') });
  try {
    f.enqueue(post);
    await f.runner.tick();
    expect(f.complete).not.toHaveBeenCalled();
    expect(f.runner.report!.heartbeat().product_families[family]?.prefilter_rejected_by_reason)
      .toMatchObject({ title_only: 1, missing_offer_price: 1, missing_deadline: 1 });
  } finally { f.close(); }
});

test.each(['success', 'seller', 'different', 'missing_period', 'blocked', 'multiple'] as const)(
  'Pangpang uses a live, unambiguous product link and seller proof (%s)', async scenario => {
    const listing = html('아기띠 공구', '<p>@one</p><a href="' + productUrl + '">구매하기</a>');
    const destination = html(scenario === 'different' ? '바운서 공구' : '아기띠 공구',
      (scenario === 'seller' ? '<p>@another</p>' : scenario === 'multiple' ? '<p>@one @another</p>' : '<p>@one</p>') +
      sale + '<p>정가 90,000원</p>' + (scenario === 'missing_period' ? '' : end));
    const f = fixture({ [post]: listing, [productUrl]: scenario === 'blocked' ? 403 : destination });
    try {
      f.enqueue(post);
      await f.runner.tick();
      const edge = f.store.db.prepare("SELECT locator FROM offer_discovery_edges WHERE relation='purchase'").get();
      expect(edge?.locator).toMatch(/^product:[0-9a-f]{16}:1$/);
      await f.runner.tick();
      expect(f.complete.mock.calls.filter(([role]) => role === 'extraction')).toHaveLength(scenario === 'success' ? 1 : 0);
      if (scenario === 'blocked') expect(f.transport.mock.calls.filter(([url]) => url === post || url === productUrl)).toHaveLength(2);
      else if (scenario !== 'success') {
        const row = f.store.db.prepare('SELECT failures FROM offer_product_revisions WHERE url=?').get(productUrl);
        expect(String(row?.failures)).toContain(scenario === 'different' ? 'purchase_product_mismatch' :
          scenario === 'missing_period' ? 'missing_deadline' : 'purchase_seller_mismatch');
      }
    } finally { f.close(); }
  },
);

for (const attr of ['class', 'id']) {
  test('matches visibility tokens in ' + attr, () => {
    const outside = (value: string, role = '') => outsideProduct({ tag: 'div', attrs: { [attr]: value, role }, children: [], parent: null });
    for (const value of ['overflow-hidden', 'overflow-x-hidden', 'overflow-y-hidden', 'navigation-uppercase-true',
      'page-hide navigation-uppercase-true']) expect(outside(value), value).toBe(false);
    for (const value of ['hidden', 'is-hidden', 'js-hidden', 'u-hidden', 'visually-hidden', 'navigation', 'main-navigation',
      'site_navigation', 'sr-only', 'product-recommendations', 'customer-service', 'xans-layout-footer',
      'overflow-hidden\t HIDDEN\n']) expect(outside(value), value).toBe(true);
    expect(outside('', ' Navigation ')).toBe(true);
  });
}

const fixtureHtml = (file: string) => readFileSync('tests/fixtures/' + file + '.html', 'utf8');
test('the stored Pangpang article uses the visible heading', () => {
  const [item] = prepareProductRegions(fixtureHtml('external/pangpang/deal1'), post);
  expect(item.title).toBe('바밤단호박');
  expect(item.text).not.toMatch(/바밤단호박 (공동구매|공구)/);
});

test.each([['933639', 'carrier'], ['896301', 'high_chair'], ['929093', 'bouncer']])(
  'recovers visible product family for synthetic Pangpang post %s', (id, family) => {
    const [item] = prepareProductRegions(fixtureHtml('offers/pangpang-' + id), 'https://09pangpang.com/post/' + id);
    expect(productFamily(item, null)).toBe(family);
    expect(item.text).not.toMatch(/상단 제목|접근성 제목/);
  });

test('recovers both Pangpang sections and the Nuna product under theme classes', () => {
  const items = prepareProductRegions(fixtureHtml('offers/pangpang-911771'), 'https://09pangpang.com/post/911771');
  expect(items.map(item => item.title)).toEqual(['상품 공구', '상세 설명']);
  expect(new Set(items.map(item => item.locator)).size).toBe(2);
  expect(prepareProductRegions(fixtureHtml('offers/nuna-relx-wind'), 'https://nuna-baby.jp/collections/fr-free/products/relx-wind'))
    .toMatchObject([{ title: 'Nuna RELX Wind' }]);
});

test.each(['@seller 구매하기', '@seller주문하기', '공구하러 가기', '판매 소식…', 'https://shop.example.com/',
  '@seller 구매하기\n마감일: 2026-11-24'])('thin forwarding listing stays blocked (%s)', body => {
  const [region] = prepareProductRegions(html('아기띠 공구', '<p>' + body.replace('\n', '</p><p>') + '</p>'), post);
  expect(admissionDecision(region, null, now)).toMatchObject({ allowExtraction: false, deferred: [] });
});

test('a written close date survives an additional supply disclaimer', () => {
  expect(admissionDecision(prepare('아기띠 공구', end + '<p>수량 소진 시 조기 종료</p>'), null, now))
    .toMatchObject({ allowExtraction: true, deferred: ['missing_offer_price'] });
});

test('a title with a handle and a merged order button cannot supply a description', () => {
  const item = prepare('@seller 아기띠 공구', '@seller<button>주문하기</button>');
  expect(admissionDecision(item, null, now).allowExtraction).toBe(false);
  expect(admissionDecision({ ...item, title: '' }, null, now).allowExtraction).toBe(false);
});

const moadeNow = Date.parse('2026-12-24T08:24:00+09:00');
const moadeUrl = 'https://moade.app/p/bebeseuwan-agitti-29274';
const moadeItem = (schedule: string, url = moadeUrl) => prepareProductRegions(
  html('베베스완 아기띠', '<p>' + schedule + '</p><p>공구가는 원글에서 확인</p>'), url,
)[0];

test.each([
  ['공구 기간 12/28 – 12/31', 'future_week'], ['공구기간 12/28~12/31', 'future_week'],
  ['공구 기간: 12/28 - 12/31', 'future_week'], ['공구 기간 12/28(월) ~ 12/31(목)', 'future_week'],
  ['공구 기간</p><p>12/28</p><p>—</p><p>12/31', 'future_week'],
  ['4일 후 오픈 · 12/28 오픈', 'future_week'], ['12/28 오픈', 'future_week'],
  ['공구 기간 1/1 – 1/3', 'future_week'], ['공구 기간 12/20 – 12/23', 'ended'],
])('Moade blocks %s without creating deadline evidence', (schedule, gate) => {
  const reasons = ['missing_offer_price', 'missing_deadline', gate];
  expect(admissionDecision(moadeItem(schedule), null, moadeNow)).toEqual({
    reasons, blocking: reasons, deferred: [], allowExtraction: false,
  });
});

test.each(['공구 기간 12/26 – 12/31', '12/27 오픈', '4일 후 오픈', '배송 기간 12/28 – 12/31',
  '작성일 12/28', '13/1 오픈', '공구 기간 12/28 – 12/32', '공구 기간 2/30 – 3/1'])(
  'Moade preserves clue deferral for %s', schedule => {
    expect(admissionDecision(moadeItem(schedule), null, moadeNow)).toMatchObject({
      allowExtraction: true, deferred: ['missing_offer_price', 'missing_deadline'],
    });
  });

test.each([
  ['2026-12-24', '공구 기간 12/20 – 12/24', []],
  ['2026-12-31', '1/3 오픈', []], ['2026-12-31', '1/4 오픈', ['future_week']],
  ['2027-01-02', '공구 기간 12/31 – 1/1', ['ended']],
] as const)('Moade compares %s against %s in KST', (date, schedule, expected) => {
  const gates = admissionGates(moadeItem(schedule), null, Date.parse(date + 'T00:01:00+09:00'));
  expect(gates.filter(gate => gate === 'ended' || gate === 'future_week')).toEqual(expected);
});

test.each(['https://moade.app/category/carrier', 'https://moade.app.example.org/p/item', 'https://buyg.kr/p/item', post])(
  'Moade period syntax is scoped to product URLs, excluding %s', url => {
    expect(admissionGates(moadeItem('공구 기간 12/28 – 12/31', url), null, moadeNow)).not.toContain('future_week');
  });

test('purchase admission checks the original Moade listing schedule', () => {
  const item = moadeItem('공구 기간 12/28 – 12/31');
  const title = '베베스완 아기띠';
  const decision = admissionDecision(prepare(title, sale), null, moadeNow, {
    listing: { url: moadeUrl, text: item.text, hash: item.digest, observed_at: new Date(moadeNow).toISOString() },
    link_url: productUrl, listing_title: title, purchase_title: title, seller_handle: '@fixture', period_quote: null,
  });
  expect(decision.blocking).toContain('future_week');
});

const pangpangNow = Date.parse('2026-12-23T00:51:00+09:00');
test.each([
  ['931088', false, ['missing_offer_price', 'missing_deadline']],
  ['941970', false, ['missing_offer_price', 'missing_deadline']],
  ['941971', false, ['missing_offer_price']],
  ['941971', true, ['missing_offer_price', 'missing_deadline']],
] as const)('admits open Pangpang post %s (split period %s) without altering evidence', (id, split, deferred) => {
  const page = fixtureHtml('offers/pangpang-' + id);
  const [item] = prepareProductRegions(split ? page.replace('12/19 ~ 1/3', '12/19</p><p>~</p><p>1/3') : page,
    'https://09pangpang.com/post/' + id);
  expect(productFamily(item, null)).toBe('car_seat');
  expect(offerCampaign(item)).toBe(false);
  const base = admissionDecision(item, null, pangpangNow);
  expect(base).toEqual({ allowExtraction: true, reasons: deferred, blocking: [], deferred });
  expect(applyPangpangTitleGate(base, item, 'absent').allowExtraction).toBe(id !== '941971');
});

test.each(['https://nuna-baby.jp/products/seat', 'https://moade.app/p/test-model', 'https://buyg.kr/test-model',
  'https://09pangpang.com/search/r/seat', 'https://09pangpang.com/post/not-a-number',
  'https://09pangpang.com.example.org/post/941971', 'http://09pangpang.com/post/941971', 'https://09pangpang.com:8080/post/941971',
])('requires campaign wording on %s', source => {
  const [item] = prepareProductRegions(fixtureHtml('offers/pangpang-941970'), source);
  expect(admissionDecision(item, null, pangpangNow).blocking).toContain('no_campaign');
  expect(isPangpangCategoryOnlyTitle({ ...item, title: '카시트' })).toBe(false);
});

test.each([
  ['카시트', '공구 아님', 'no_campaign'], ['카시트', '공구 없음', 'no_campaign'],
  ['카시트', '', 'title_only'], ['카시트', '@seller 구매하기', 'missing_offer_price'],
  ['기저귀', '12/18 오픈', 'non_target_product'], ['분유', '12/18 오픈', 'non_target_product'],
  ['일반 상품', '12/18 오픈', 'non_target_product'], ['카시트 전용 커버', '12/18 오픈', 'accessory_only'],
  ['카시트', '12/3 ~ 12/4', 'ended'], ['카시트', '12/28 ~ 1/3', 'future_week'],
  ['카시트', '1/1 ~ 1/3', 'future_week'], ['카시트', '12/28 오픈', 'future_week'],
  ['카시트', '설명'.repeat(1900), 'capture_truncated'],
])('keeps Pangpang exclusions for %s (%s)', (title, body, gate) => {
  const [item] = prepareProductRegions(html(title, '<p>' + body + '</p>'), post);
  const base = admissionDecision(item, null, pangpangNow);
  expect(base.blocking).toContain(gate);
  for (const evidence of ['matched', 'ambiguous', 'absent'] as const)
    expect(applyPangpangTitleGate(base, item, evidence)).toBe(base);
});

test('a Pangpang sale price still requires a public seller before deferring the deadline', () => {
  const price = sale.replace('공구가', '판매가');
  const link = '<a rel="seller" href="' + productUrl + '">구매하기</a>';
  const [unlinked] = prepareProductRegions(html('카시트', price), post);
  const [linked] = prepareProductRegions(html('카시트', price + link), post);
  expect(admissionDecision(unlinked, null, pangpangNow).blocking).toContain('purchase_link_missing');
  expect(admissionDecision(linked, null, pangpangNow)).toMatchObject({ allowExtraction: true, deferred: ['missing_deadline'] });
});

test('a yearless Pangpang opening follows the KST week across New Year without providing a deadline', () => {
  const observed = Date.parse('2026-12-31T23:55:00+09:00');
  const opening = (date: string) => prepareProductRegions(html('카시트', '<p>' + date + ' 오픈</p>'), post)[0];
  expect(admissionDecision(opening('1/3'), null, observed)).toMatchObject({
    allowExtraction: true, deferred: ['missing_offer_price', 'missing_deadline'],
  });
  expect(admissionDecision(opening('1/4'), null, observed).blocking).toContain('future_week');
  expect(admissionDecision(opening('12/18'), null, Date.parse('2027-01-01T00:05:00+09:00')).allowExtraction).toBe(true);
});

const catalog = catalogSnapshot([
  ...seedModels.map(({ brand, model, category }, i) => ({ id: 'model-' + (i + 1), brand, name: model, category })),
  { id: 'model-44', brand: '다이치', name: '원픽스 360 플러스', category: 'car_seat' },
  { id: 'model-53', brand: '다이치', name: '브이가드 토들러 플러스 아이사이즈', category: 'car_seat' },
  { id: 'model-54', brand: '다이치', name: '브이가드 주니어 플러스 아이사이즈', category: 'car_seat' },
])!;

test('admission aliases resolve in both directions for all catalog brands, excluding collisions', () => {
  const aliases = admissionAliasIndex();
  for (const [english, korean] of [
    ['stokke', '스토케'], ['bugaboo', '부가부'], ['cybex', '싸이벡스'], ['nuna', '뉴나'],
    ['joie', '조이'], ['babybjörn', '베이비뵨'], ['egg', '에그'], ['dthrone', '디트로네'],
    ['britax', '브라이택스'], ['maxicosi', '맥시코시'], ['silvercross', '실버크로스'],
    ['ergobaby', '에르고'], ['doona', '두나'], ['habebrix', '하베브릭스'],
    ['lovevery', '러브에버리'], ['daiichi', '다이치'],
  ]) {
    expect(aliases.get(english)?.aliases).toContain(korean);
    expect(aliases.get(korean)?.aliases).toContain(english);
  }
  const collision = admissionAliasIndex([['Joie', ['조이']], ['Bugaboo', ['조이']]]);
  expect(collision.has('조이')).toBe(false);
  expect(collision.get('joie')?.aliases).not.toContain('조이');
});

test.each([
  ...['조이 아이스핀360', '조이 아이스핀 360', '조이 아이스핀 ３６０', '조이아이스핀360',
    '조이아이스핀 360', '조이의 아이스핀360', '조이는 아이스핀 360', 'Joie 아이스핀360',
    '조이 Joie 아이스핀360', '조이 아이스핀360 메쉬', '아이와 차 조이 아이스핀360 카시트',
    '맥시코시 미카 360 프로', 'Maxi-Cosi 미카360프로', 'Maxi Cosi 미카360프로', '사이벡스 제로나 T',
    'Daiichi 원픽스 360 플러스', '다이치 원픽스 360 플러스', '브라이택스 듀얼픽스 프로 LUX',
  ].map(title => [title, 'car_seat']),
  ['부가부 폭스5 리뉴', 'stroller'], ['부가부폭스5 리뉴', 'stroller'], ['에그3 디럭스', 'stroller'],
  ['실버크로스 리프2', 'stroller'], ['Silver Cross 리프2', 'stroller'], ['에르고베이비 옴니 브리즈', 'carrier'],
  ['BabyBjörn 베이비 캐리어 하모니', 'carrier'],
  ['조이 아이스핀360 + 부가부 폭스5 리뉴', 'bundle'], ['조이 아이스핀360 + 맥시코시 미카 360 프로', 'bundle'],
])('matches the catalog family of %s', (title, family) => {
  expect(productFamily(prepare(title), catalog)).toBe(family);
});

test.each(['스테인포스', '바밤단호박', '에그타르트', '에그 타르트', '에그3', '에그3 디럭스맛 과자',
  '엔조이 아이스핀360', '엔조이아이스핀360', '조이풀 아이스핀360', '조이', '아이스핀360',
  '맥시코시 아이스핀360', '조이 아이스핀', '조이아이스핀', '조이 아이스핀3600', '조이아이스핀3600',
  '맥시코시 펄 슬라이드', '다이치 브이가드 플러스', '조이 + 부가부 아이스핀360', '조이 부가부 아이스핀360',
])('rejects unrelated or incomplete catalog identity in %s', title => {
  const item = prepare(title, '<p>키즈 > 유모차/카시트</p><p>판매자 소개 조이</p>');
  expect(productFamily(item, catalog)).toBe('other');
  expect(admissionGates(item, catalog, now)).toContain('non_target_product');
});

test('uses only supplied rows and explicit product fields, preserving bundle price gates', () => {
  const fields = prepare('상품', '<p>브랜드: 조이</p><p>모델명: 아이스핀 360</p>');
  expect(productFamily(fields, catalog)).toBe('car_seat');
  expect(productFamily(prepare('상품', '<p>상품명: 조이</p><p>상품명: 아이스핀360</p>'), catalog)).toBe('other');
  expect(productFamily(prepare('조이 아이스핀360'), null)).toBe('other');
  const bundle = prepare('조이 아이스핀360 + 부가부 폭스5 리뉴', '<p>구성품 가격</p>');
  expect(admissionGates(bundle, catalog, now)).toContain('bundle_total_missing');
});

test.each([
  ['942170', '조이 아이스핀360', '12/18 오픈'],
  ['938997', '조이 아이스핀 360', '12/17 오픈'],
])('admits Korean Joie catalog title on Pangpang %s', (id, title, schedule) => {
  const [item] = prepareProductRegions(html(title, '<p>' + schedule + '</p>'), 'https://09pangpang.com/post/' + id);
  expect(productFamily(item, catalog)).toBe('car_seat');
  expect(offerCampaign(item)).toBe(false);
  const deferred = ['missing_offer_price', 'missing_deadline'];
  expect(admissionDecision(item, catalog, pangpangNow)).toEqual({ allowExtraction: true, reasons: deferred, blocking: [], deferred });
});

test.each([
  ['조이 아이스핀360', '', 'title_only'], ['조이 아이스핀360', '공구 아님', 'no_campaign'],
  ['조이 아이스핀360', '12/3 ~ 12/4', 'ended'], ['조이 아이스핀360', '12/28 오픈', 'future_week'],
  ['조이 아이스핀360 전용 커버', '12/18 오픈', 'accessory_only'], ['스테인포스', '12/18 오픈', 'non_target_product'],
])('keeps catalog admission gate for %s (%s)', (title, body, gate) => {
  const [item] = prepareProductRegions(html(title, '<p>' + body + '</p>'), post);
  expect(admissionDecision(item, catalog, pangpangNow).blocking).toContain(gate);
});

test('requires an unambiguous family and keeps unknown brands literal', () => {
  const item = prepare('조이 아이스핀360');
  const joie = catalog.models.find(row => row.id === 'model-23')!;
  const conflict = { ...catalog, models: [joie, { ...joie, id: 'conflict', category: 'stroller' as const }] };
  expect(productFamily(item, conflict)).toBe('other');
  const unknown = { ...catalog, models: [{ ...joie, brand: 'Unknown' }] };
  expect(productFamily(item, unknown)).toBe('other');
  expect(productFamily(prepare('Other 아이스핀360'), unknown)).toBe('other');
  expect(productFamily(prepare('Unknown 아이스핀360'), unknown)).toBe('car_seat');
  for (const row of [{ ...joie, brand: '' }, { ...joie, name: '' }]) {
    expect(productFamily(item, { ...catalog, models: [row] })).toBe('other');
  }
});

test('catalog recognition alone does not establish a campaign outside Pangpang posts', () => {
  const [item] = prepareProductRegions(html('조이 아이스핀360', '<p>12/18 오픈</p>'), 'https://09pangpang.com/post/invalid');
  expect(admissionDecision(item, catalog, pangpangNow).blocking).toContain('no_campaign');
});

const sellerUrl = 'https://link.inpock.co.kr/ddari__ddari';
const sellerPage = fixtureHtml('offers/inpock-ddari');
const carrierPage = fixtureHtml('offers/pangpang-hugpapa');
const sellerTime = Date.parse('2026-12-23T22:51:00+09:00');

test.each([
  ['946211', sellerPage, 0, true],
  ['946361', sellerPage, 8, true],
  ['941561', sellerPage, 38, true],
  ['active', sellerPage.replace('12.23 14', '12.24 14'), 8, false],
  ['duplicate', sellerPage.replace('푸른들 …', '허그파파 아기띠'), 8, false],
  ['different', sellerPage.replace('허그 파파', '다른'), 8, false],
  ['unclear', sellerPage.replace('OPEN', '소개'), 8, false],
  ['missing', '', 8, false],
  ['stale', sellerPage, 61, false],
  ['broken', sellerPage, 8, false],
  ['failed refresh', sellerPage, 8, false],
])('first 09pangpang visit uses only an unambiguous stored seller schedule (%s)', async (scenario, page, age, ended) => {
  let time = sellerTime;
  const url = 'https://09pangpang.com/post/' + (ended ? scenario : '946211');
  const pages: Record<string, string | number> = { [url]: carrierPage, [sellerUrl]: page,
    [post]: carrierPage.replace('허그파파 다이얼핏 PRO', '선행') };
  const f = fixture(pages, () => time);
  const db = f.store.db;
  try {
    if (page) {
      f.enqueue(post);
      await f.runner.tick();
      await f.runner.tick();
      const seller = db.prepare('SELECT evidence FROM offer_product_revisions WHERE url=?').get(sellerUrl);
      expect(JSON.parse(String(seller?.evidence))).toMatchObject({ family: 'other', text: expect.stringContaining(scenario === 'different' ? '다른' : '허그 파파') });
      if (scenario === 'broken') db.exec("UPDATE offer_runtime SET value='{}' WHERE key LIKE 'seller-schedule:%'");
      if (scenario === 'failed refresh') {
        pages[sellerUrl] = 500;
        db.prepare('UPDATE offer_frontier SET due_at=0 WHERE url=?').run(sellerUrl);
        await f.runner.tick();
      }
      // Isolate the next first visit from unrelated due work.
      db.prepare('UPDATE offer_frontier SET due_at=?').run(time + 7200000);
    }
    time += age * 60000;
    const [region] = prepareProductRegions(carrierPage, url);
    const deferred = ['missing_offer_price', 'missing_deadline'];
    expect(admissionDecision(region, null, time)).toMatchObject({ allowExtraction: true, deferred });
    const edge = () => db.prepare("SELECT locator FROM offer_discovery_edges WHERE parent=? AND destination=? AND relation='purchase'").all(url, sellerUrl);
    expect(edge()).toEqual([]);
    f.transport.mockClear();
    f.complete.mockClear();
    f.enqueue(url);
    await f.runner.tick();
    expect(edge()).toEqual([{ locator: region.locator }]);
    expect(f.transport.mock.calls.filter(([path]) => path.startsWith('https://link.inpock.co.kr/'))).toEqual([]);
    expect(f.complete.mock.calls.map(([role]) => role)).toEqual(ended ? [] : ['extraction']);
    expect(JSON.stringify(f.complete.mock.calls)).not.toContain('14:59');
    const row = db.prepare('SELECT * FROM offer_product_revisions WHERE url=?').get(url)!;
    expect(JSON.parse(String(row.evidence))).toMatchObject({ family: 'carrier', admission: { deferred: ended ? [] : deferred } });
    expect(String(row.evidence)).not.toContain('14:59');
    expect(JSON.parse(String(row.failures)).includes('ended')).toBe(ended);
    expect(row.verification).toBe('null');
    if (ended) {
      expect(JSON.parse(String(row.evidence)).priceEvidence).toBeNull();
      expect(row.extraction).toBe('null');
    }
    expect(db.prepare("SELECT 1 FROM offer_outbox WHERE offer_id=? AND (body LIKE '%closure%' OR body LIKE '%14:59%')").all(row.offer_id)).toEqual([]);
  } finally { f.close(); }
});

test.each([false, true])('redirected seller regions require a complete single response (capped=%s)', async capped => {
  const short = 'https://inpk.link/ddari';
  const parent = carrierPage.replace(sellerUrl, short);
  const multi = sellerPage.replace('<p>SOON', '<h1>다음 일정</h1><p>SOON');
  const f = fixture({ [post]: parent, [sellerUrl]: multi }, () => sellerTime, { [short]: sellerUrl });
  try {
    const db = f.store.db;
    f.enqueue(post);
    await f.runner.tick();
    const [region] = prepareProductRegions(parent, post);
    const result = () => storedSellerSchedule(f.store, f.config, region, sellerTime);
    if (capped) f.config.source_limits['09pangpang.com'] = { max_details_per_cycle: 2 };
    await f.runner.tick();
    if (capped) {
      expect(result()).toBe('unavailable');
      f.config.source_limits['09pangpang.com'] = {};
      db.prepare('UPDATE offer_frontier SET due_at=0 WHERE url=?').run(short);
      await f.runner.tick();
    }
    const rows = db.prepare('SELECT id FROM offer_product_revisions WHERE url=?').all(sellerUrl);
    expect(rows).toHaveLength(2);
    expect(result()).toBe(capped ? 'unavailable' : 'ended');
    db.prepare('DELETE FROM offer_product_revisions WHERE id=?').run(rows[1].id);
    expect(result()).toBe('unavailable');
    db.exec("DELETE FROM offer_runtime WHERE key LIKE 'seller-schedule:%'");
    expect(result()).toBe('unavailable');
  } finally { f.close(); }
});

test.each(['https://www.instagram.com/ddari__ddari', 'https://www.threads.net/@ddari__ddari'])(
  'social purchase buttons never trigger seller requests (%s)', async destination => {
    const f = fixture({ [post]: carrierPage.replace(sellerUrl, destination) }, () => sellerTime);
    try {
      f.enqueue(post);
      await f.runner.tick();
      await f.runner.tick();
      expect(f.transport.mock.calls.some(([url]) => /instagram|threads/.test(url))).toBe(false);
      expect(f.store.db.prepare("SELECT 1 FROM offer_discovery_edges WHERE parent=? AND relation='purchase'").get(post)).toBeUndefined();
    } finally { f.close(); }
  });

test.each(['[상품] 유모차·카시트', '［상품］영통베이비 하우스 유모차 / 카시트', '베이비하우스 카시트',
  '아기 띠, 힙시트', '유아차', '하이체어', '플레이짐·아기체육관', '모빌', '바운서'])('generic title %s', title => {
  const [item] = prepareProductRegions(fixtureHtml('offers/pangpang-946860'), post);
  expect(isPangpangCategoryOnlyTitle({ ...item, title })).toBe(true);
});

test.each(['다이치 카시트 유모차', '시크 아이폴드2 카시트', '뉴나 프루 에어 카시트',
  '영통 베이비하우스 다이치 카시트', '미등록브랜드 X2 유모차', '스토케 트립트랩', '트립트랩', '수원 베이비하우스 카시트',
  '유모차·카시트'])('breadcrumb-only listing preserves the base decision for %s when identifiable', title => {
  const page = fixtureHtml('offers/pangpang-946860').replace('유모차·카시트', title);
  for (const split of [false, true]) {
    const [item] = prepareProductRegions(split ? page.replace('12/19 ~ 1/3', '12/19</p><p>~</p><p>1/3') : page, post);
    const generic = title === '유모차·카시트';
    expect(isPangpangCategoryOnlyTitle(item)).toBe(generic);
    const base = admissionDecision(item, null, pangpangNow);
    const deferred = split ? ['missing_offer_price', 'missing_deadline'] : ['missing_offer_price'];
    expect(base).toEqual({ reasons: deferred, deferred, blocking: [], allowExtraction: true });
    for (const evidence of ['matched', 'ambiguous'] as const)
      expect(applyPangpangTitleGate(base, item, evidence)).toBe(base);
    const result = applyPangpangTitleGate(base, item, 'absent');
    if (generic) expect(result).toEqual({ reasons: [...deferred, 'category_only_title'],
      blocking: ['category_only_title'], deferred: [], allowExtraction: false });
    else expect(result).toBe(base);
  }
});

test('seller hints cannot bypass the forwarding-only gate and a complete price cannot bypass the title gate', () => {
  const page = fixtureHtml('offers/pangpang-946860').replace('<p>키즈 &gt; 유모차/카시트</p>', '');
  const [item] = prepareProductRegions(page, post);
  const base = admissionDecision(item, null, pangpangNow);
  expect(base.allowExtraction).toBe(false);
  expect(applyPangpangTitleGate(base, item, 'matched')).toBe(base);
  const [priced] = prepareProductRegions(page.replace('<a href', '<a rel="seller" href').replace('</article>', sale + '</article>'), post);
  const allowed = admissionDecision(priced, null, pangpangNow);
  expect(allowed).toMatchObject({ allowExtraction: true, deferred: [] });
  expect(applyPangpangTitleGate(allowed, priced, 'absent').blocking).toEqual(['category_only_title']);
});

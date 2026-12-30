import { readFileSync } from 'node:fs';
import * as evidence from '../crawler/src/offers/evidence';
import { expect, test, vi } from 'vitest';
import { homeDeals } from '../lib/home-deals';
import { campaignDetail, publicActiveDeals, publicDealIds } from '../lib/deals';
import { loadGeunbonCatalog } from '../crawler/src/deepseek-web/catalog';
import { productText } from '../crawler/src/deal-prices/verify';
import { readCaptionOffer } from '../crawler/src/ig-research/parse';
import { submitInstagramResearch } from '../crawler/src/offers/instagram-research';
import { offerConfig } from '../crawler/src/offers/config';
import type { SiteClient } from '../crawler/src/offers/delivery';
import { catalogSnapshot, emptyExtraction } from '../crawler/src/offers/evidence';
import { enqueuePublicSource } from '../crawler/src/offers/frontier';
import { PRODUCT_OUTPUT_SCHEMA, type ProviderClients } from '../crawler/src/offers/providers';
import { OfferRunner } from '../crawler/src/offers/runner';
import { TransportError, type OfferTransport } from '../crawler/src/offers/transport';
import * as codex from '../crawler/src/offers/codex';
import { CODEX_MODEL, PRICE_READERS } from '../shared/deal-price-evidence';
import { api, migrate } from './helpers/deal-timestamps';
import { temporaryOfferStore } from './helpers/offer-store';
import { memoryD1 } from './helpers/sqlite';
import { checkedAt, endsAt, mockReading, officialHtml, officialUrl, offerHtml } from './helpers/verified-deal-prices';
import { fixtureCatalog, verifiedFixture } from './helpers/verified-offer';

const now = Date.parse(checkedAt);
const origin = 'http://localhost';
const search = 'https://09pangpang.com/search/r/fixture';
const detail = 'https://09pangpang.com/post/123';
const seller = 'https://seller.example.com/shop';
const scopesPath = 'admin/price-sources';

function testSite(db: D1Database) {
  const call = api(db);
  return vi.fn<SiteClient>(async (path, _method, body) => {
    const response = await call(path.replace('/api/v1/', ''), body);
    return { status: response.status, data: (await response.json<{ data?: unknown }>()).data };
  });
}

function setup(url: string, page: string | number | TransportError, complete: ProviderClients | undefined, site: SiteClient, initialTime = now) {
  let clock = initialTime;
  const f = temporaryOfferStore(() => clock);
  const config = offerConfig();
  const transport = vi.fn(async (target: string) => {
    if (target === url && page instanceof TransportError) throw page;
    const body = target === officialUrl ? officialHtml : target === url && typeof page === 'string' ? page : '';
    return { status: target.endsWith('/robots.txt') ? 404 : target === url ? typeof page === 'number' ? page : 200 : target === officialUrl ? 200 : 503,
      body, finalUrl: target, headers: {}, cookies: [], bytes: Buffer.from(body) };
  });
  enqueuePublicSource(f.store, config, { destination: url, parent: '', relation: 'seed', locator: 'fixture',
    depth: 0, source: new URL(url).hostname, category: '' });
  const runner = new OfferRunner({ ...f, config, origin, transport: transport as OfferTransport, complete, site, journal: true });
  return { ...f, runner, transport, advance: (ms: number) => { clock += ms; } };
}

test.each([
  [search, '<main><h1>스토케 트립트랩 공구</h1><p>검색 결과가 없습니다</p></main>'],
  ['https://www.doona.com/products/stroller', '<main><h1>Doona 카시트</h1><p>정가: 500,000원</p></main>'],
])('empty search and ordinary official products skip model calls and detail reservations (%s)', async (url, html) => {
  const complete = vi.fn<ProviderClients>();
  const site = vi.fn<SiteClient>().mockResolvedValue({ status: 404, data: null });
  const f = setup(url, html, complete, site);
  try {
    await f.runner.tick();
    expect(complete).not.toHaveBeenCalled();
    expect(site.mock.calls.map(([path, method]) => [path, method])).toEqual([['/api/v1/' + scopesPath, 'GET']]);
    expect(f.store.db.prepare('SELECT details FROM offer_work_counters').get()).toEqual({ details: 0 });
    expect(f.store.db.prepare('SELECT count(*) AS n FROM offer_product_revisions').get()).toEqual({ n: 0 });
    if (url === search) {
      expect(f.runner.report!.heartbeat().admission_by_source).toEqual({});
      f.advance(60 * 60_000);
      expect(await f.runner.tick()).toBe(false);
      expect(f.transport.mock.calls.filter(([target]) => target === search)).toHaveLength(1);
    } else {
      expect(f.runner.report!.heartbeat().admission_by_source['www.doona.com']).toMatchObject({
        pages_prepared: 1, zero_region_pages: 0, regions_prepared: 1, target_regions: 1,
        no_campaign_by_family: { car_seat: 1 }, no_campaign_before_product: 1, no_campaign_at_admission: 0,
      });
    }
  } finally { f.close(); }
});

test('Pangpang search queues only numeric post links regardless of listing price and date', async () => {
  const complete = vi.fn<ProviderClients>();
  const site = vi.fn<SiteClient>().mockResolvedValue({ status: 404, data: null });
  const html = `<main><h1>공구</h1><p>공구가: 39만원</p><p>마감일: 2026-11-24</p>
    <a href="/post/123?pid=456&amp;source=search">상세</a><a href="/post/invalid">공구</a>
    <a href="/search/r/other">공구 검색</a><a href="https://other.example.com/products/1">공구</a></main>`;
  const f = setup(search, html, complete, site);
  try {
    await f.runner.tick();
    expect(complete).not.toHaveBeenCalled();
    expect(f.store.db.prepare('SELECT url FROM offer_frontier ORDER BY url').all()).toEqual([{ url: detail }, { url: search }]);
  } finally { f.close(); }
});

test('offer detail without either clue records both missing gates without calling a provider', async () => {
  const complete = vi.fn<ProviderClients>();
  const site = vi.fn<SiteClient>().mockResolvedValue({ status: 404, data: null });
  const f = setup(detail, '<main><h1>스토케 트립트랩 공구</h1><p>판매 소식</p></main>', complete, site);
  try {
    await f.runner.tick();
    expect(complete).not.toHaveBeenCalled();
    expect(f.store.db.prepare('SELECT failures FROM offer_product_revisions').get()).toEqual({
      failures: JSON.stringify(['missing_offer_price', 'missing_deadline']),
    });
    expect(f.transport.mock.calls.filter(([url]) => url === detail)).toHaveLength(1);
  } finally { f.close(); }
});

test.each([403, 503, new TransportError('source_blocked'), new TransportError('origin_request_failed')])(
  'failed page spends no model work and is deferred past the current cycle (%s)', async page => {
    const complete = vi.fn<ProviderClients>();
    const site = vi.fn<SiteClient>().mockResolvedValue({ status: 404, data: null });
    const f = setup(detail, page, complete, site);
    try {
      await f.runner.tick();
      expect(f.runner.report!.heartbeat().admission_by_source).toEqual({});
      f.advance(5 * 60_000);
      expect(await f.runner.tick()).toBe(false);
      expect(f.transport.mock.calls.filter(([url]) => url === detail)).toHaveLength(1);
      expect(complete).not.toHaveBeenCalled();
    } finally { f.close(); }
  },
);

test.each(['verified', 'disagreement', 'unquoted', 'missing_offer_price', 'missing_list_price', 'missing_deadline',
  'verification_unavailable', 'verification_disagrees'] as const)(
  'two Codex offer readings retain price, deadline, seller, catalog and official checks (%s)', async outcome => {
    const { db, close } = memoryD1();
    vi.spyOn(Date, 'now').mockReturnValue(now);
    const call = api(db);
    const site = testSite(db);
    const complete = vi.fn<ProviderClients>(async (role, input) => {
      const product = input.schema === PRODUCT_OUTPUT_SCHEMA;
      const raw = JSON.parse(product ? input.user : input.user.split('\n').at(-1)!);
      const reading = mockReading(product ? raw.text : raw.untrusted_source_data, !product);
      if (product && role === 'verification' && outcome === 'disagreement') reading.amount!++;
      if (product && outcome === 'unquoted') reading.price = null;
      if (product && outcome === 'missing_offer_price' || !product && outcome === 'missing_list_price') {
        reading.price = null;
        reading.amount = null;
      }
      if (product && outcome === 'missing_deadline') reading.deadline = null;
      if (role === 'verification' && outcome === 'verification_unavailable') throw new Error('codex_spawn');
      const metadata = { ...emptyExtraction, seller: { value: seller, quote: seller }, offer: { value: detail, quote: detail },
        brand: { value: 'Test brand', quote: '브랜드: Test brand' }, model: { value: 'Test model', quote: '모델: Test model' } };
      if (role === 'verification' && outcome === 'verification_disagrees') metadata.seller.value = 'https://other.example.com/';
      return { content: JSON.stringify(product ? { metadata, price_reading: reading } : reading), ...PRICE_READERS[role === 'extraction' ? 0 : 1], finish_reason: 'stop',
        usage: { prompt_tokens: null, completion_tokens: null, total_tokens: null } };
    });
    const f = setup(detail, offerHtml.replace('</article>', `<a rel="seller" href="${seller}">판매처</a></article>`), complete, site);
    try {
      await migrate(db);
      const snapshot = catalogSnapshot(await fixtureCatalog(db))!;
      f.store.db.prepare('INSERT INTO offer_catalog_snapshot VALUES (1,?,?,?)').run(snapshot.revision, JSON.stringify(snapshot), now);
      const { scope } = await verifiedFixture();
      expect((await call(scopesPath, { observed_at: checkedAt, scopes: [scope] })).status).toBe(200);
      await f.runner.tick();
      const productCalls = () => complete.mock.calls.filter(([, input]) => input.schema === PRODUCT_OUTPUT_SCHEMA).map(([role]) => role);
      expect(productCalls()).toEqual(['extraction', 'verification']);
      expect(f.runner.coverage()).toMatchObject({ official_scope_revision: expect.any(String), ready_official_variants: ['model-1'] });
      expect(site.mock.calls.filter(([path, method]) => path.endsWith(scopesPath) && method === 'POST')).toHaveLength(0);
      if (outcome === 'verified') {
        expect(await db.prepare('SELECT deal_price_krw,list_price_krw,ends_at FROM deals').first()).toEqual({
          deal_price_krw: 390000, list_price_krw: 430000, ends_at: endsAt,
        });
        expect(complete).toHaveBeenCalledTimes(4); // Two reads of the separate official capture.
      } else {
        expect(await db.prepare('SELECT count(*) n FROM deals').first()).toEqual({ n: 0 });
        const row = f.store.db.prepare('SELECT failures FROM offer_product_revisions').get() as { failures: string };
        expect(JSON.parse(row.failures)).toContain(outcome === 'disagreement' ? 'offer_price_disagreement' :
          outcome === 'unquoted' ? 'unsupported_offer_price' : outcome);
        expect(complete).toHaveBeenCalledTimes(['missing_list_price', 'verification_disagrees'].includes(outcome) ? 4 : 2);
      }
      if (outcome === 'verification_unavailable') return;
      f.advance(15 * 60_000);
      await f.runner.tick();
      expect(productCalls()).toEqual(['extraction', 'verification']);
      expect(complete).toHaveBeenCalledTimes(['verified', 'missing_list_price', 'verification_disagrees'].includes(outcome) ? 4 : 2);
    } finally { f.close(); close(); }
  },
);

test.each([['qwen,deepseek', 'medium'], ['deepseek,qwen', 'xhigh']] as const)(
  'the runner and Worker publish independent Astra readings with %s and cache each role', async (chain, effort) => {
  vi.stubEnv('VERIFICATION_PROVIDER_CHAIN', chain);
  const { db, close } = memoryD1();
  vi.spyOn(Date, 'now').mockReturnValue(now);
  const call = api(db);
  const site = testSite(db);
  const complete = vi.spyOn(codex, 'codexClient').mockImplementation(options => async input => {
    const product = input.schema === PRODUCT_OUTPUT_SCHEMA;
    const raw = JSON.parse(product ? input.user : input.user.split('\n').at(-1)!);
    const reading = mockReading(product ? raw.text : raw.untrusted_source_data, !product);
    const open = '공구 주문 가능';
    const orders_open = product ? { start: raw.text.indexOf(open), quote: open } : null;
    const metadata = { ...emptyExtraction, seller: { value: seller, quote: seller }, offer: { value: detail, quote: detail },
      brand: { value: 'Test brand', quote: '브랜드: Test brand' }, model: { value: 'Test model', quote: '모델: Test model' } };
    return { content: JSON.stringify(product ? { metadata, price_reading: { ...reading, orders_open } } : reading),
      model: CODEX_MODEL, reasoning_effort: options?.reasoningEffort, finish_reason: 'stop',
      usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 } };
  });
  const f = setup(detail, offerHtml.replace('<p>공구가: 390,000원</p>', '<dl><dt>공구가:</dt><dd>390,000원</dd></dl>')
    .replace('</article>', `<p>공구 주문 가능</p><a rel="seller" href="${seller}">판매처</a></article>`), undefined, site);
  try {
    await migrate(db);
    const snapshot = catalogSnapshot(await fixtureCatalog(db))!;
    f.store.db.prepare('INSERT INTO offer_catalog_snapshot VALUES (1,?,?,?)').run(snapshot.revision, JSON.stringify(snapshot), now);
    const { scope } = await verifiedFixture();
    expect((await call(scopesPath, { observed_at: checkedAt, scopes: [scope] })).status).toBe(200);
    await f.runner.tick();
    expect(await db.prepare('SELECT deal_price_krw,list_price_krw,ends_at FROM deals').first()).toEqual({
      deal_price_krw: 390000, list_price_krw: 430000, ends_at: endsAt,
    });
    expect(complete.mock.calls.map(([options]) => options?.reasoningEffort)).toEqual(['xhigh', effort, 'xhigh', effort]);
    const proof = f.store.db.prepare("SELECT body FROM offer_outbox WHERE state='acked'").get()!;
    const pair = [PRICE_READERS[0], { model: CODEX_MODEL, reasoning_effort: effort }];
    expect(JSON.parse(String(proof.body)).price_evidence.models).toEqual({ offer: pair, official: pair });
    const rows = await publicDealIds(db, now);
    expect(rows).toHaveLength(1);
    const [{ id }] = rows;
    const home = (time: number) => homeDeals(db, time, { brand: null, category: null });
    expect((await home(now)).sections.flatMap(s => s.deals.map(d => d.id))).toContain(id);
    expect(await campaignDetail(db, id, now)).toMatchObject({ id });
    expect(await publicActiveDeals(db, now)).toMatchObject([{ id }]);
    for (const endpoint of ['deals', 'calendar']) expect(await (await call(endpoint)).json()).toMatchObject({ data: [{ id }] });
    const events = (kind: string) => f.store.db.prepare('SELECT count(*) AS n FROM offer_metric_events WHERE kind=?').get(kind);
    expect(events('verified')).toEqual({ n: 1 });
    expect(events('publication')).toEqual({ n: 1 });
    expect(f.runner.report!.heartbeat().product_families.high_chair).toMatchObject({
      discovered: 1, extraction_attempted: 1, extraction_parsed: 1, extraction_with_supported_price: 1,
      verification_attempted: 1, verification_succeeded: 1, verified: 1, published: 1, official_coverage_ready: 1,
      official_extraction_attempted: 1, official_verification_attempted: 1,
    });
    // Revisit this exact detail before processing newly discovered seller links.
    f.store.db.prepare('UPDATE offer_frontier SET due_at=? WHERE url<>?').run(now + 3_600_000, detail);
    f.advance(15 * 60_000);
    vi.mocked(Date.now).mockReturnValue(now + 15 * 60_000);
    await f.runner.tick();
    expect(events('publication')).toEqual({ n: 1 });
    expect(complete).toHaveBeenCalledTimes(4);
    expect(f.runner.report!.heartbeat().product_families.high_chair).toMatchObject({ cache_hit: 4, extraction_attempted: 1 });
    expect((await db.prepare('SELECT count(*) AS n FROM deals').first())).toEqual({ n: 1 });
    expect(await publicDealIds(db, now + 25 * 3_600_000)).toEqual([]);
    expect((await home(Date.parse(endsAt) + 1)).count).toBe(0);
    expect((await call(scopesPath, { observed_at: new Date(now + 1).toISOString(), revoke_at_revision: checkedAt, scopes: [] })).status).toBe(200);
    expect((await home(now)).count).toBe(0);
    expect(await publicDealIds(db, now)).toEqual([]);
    expect(await campaignDetail(db, id, now)).toBeNull();
    expect(await (await call('deals')).json()).toMatchObject({ data: [] });
  } finally { f.close(); close(); }
});

test('a site-approved scope survives source backoff and stale or empty snapshot writes', async () => {
  const { db, close } = memoryD1();
  vi.spyOn(Date, 'now').mockReturnValue(now);
  const call = api(db);
  const site = testSite(db);
  const f = setup('https://www.babyseatmall.net/', new TransportError('source_backoff'), vi.fn<ProviderClients>(), site);
  try {
    await migrate(db);
    const { scope } = await verifiedFixture();
    scope.url = 'https://www.babyseatmall.net/?act=shop.goods_view&CM=1200';
    expect((await call(scopesPath, { observed_at: checkedAt, scopes: [scope] })).status).toBe(200);
    const later = new Date(now + 1000).toISOString();
    expect((await call(scopesPath, { observed_at: later, scopes: [], expected_revision: checkedAt })).status).toBe(400);
    expect((await call(scopesPath, { observed_at: later, scopes: [scope], expected_revision: null })).status).toBe(409);
    expect((await call(scopesPath, { observed_at: later, scopes: [scope],
      expected_revision: new Date(now - 1000).toISOString() })).status).toBe(409);
    await f.runner.tick();
    expect(f.runner.coverage()).toMatchObject({ official_scope_revision: expect.any(String), ready_official_variants: ['model-1'] });
    expect(site.mock.calls.map(([, method]) => method)).toEqual(['GET']);
    expect(await (await call(scopesPath)).json()).toMatchObject({ data: { revision: checkedAt, approved_scopes: [scope] } });
  } finally { f.close(); close(); }
});

test.each(['verified', 'missing_price', 'missing_end', 'stale'] as const)(
  'research captures use verified_offer_v2 and keep unverified posts private (%s)', async outcome => {
    const { db, close } = memoryD1();
    vi.spyOn(Date, 'now').mockReturnValue(now);
    const url = 'https://www.instagram.com/p/Fixture/';
    const sellerUrl = 'https://www.instagram.com/store_example';
    const site = testSite(db);
    const complete = vi.fn<ProviderClients>(async (role, input) => {
      const product = input.schema === PRODUCT_OUTPUT_SCHEMA;
      const raw = JSON.parse(product ? input.user : input.user.split('\n').at(-1)!);
      const reading = mockReading(product ? raw.text : raw.untrusted_source_data, !product);
      const metadata = { ...emptyExtraction, seller: { value: sellerUrl, quote: sellerUrl },
        offer: { value: raw.source, quote: raw.source }, brand: { value: 'Test brand', quote: '브랜드: Test brand' },
        model: { value: 'Test model', quote: '모델: Test model' } };
      return { content: JSON.stringify(product ? { metadata, price_reading: reading } : reading), ...PRICE_READERS[role === 'extraction' ? 0 : 1],
        finish_reason: 'stop', usage: { prompt_tokens: null, completion_tokens: null, total_tokens: null } };
    });
    const f = setup(url, 404, complete, site);
    try {
      await migrate(db);
      const snapshot = catalogSnapshot(await fixtureCatalog(db))!;
      f.store.db.prepare('INSERT INTO offer_catalog_snapshot VALUES (1,?,?,?)').run(snapshot.revision, JSON.stringify(snapshot), now);
      const { scope } = await verifiedFixture();
      const call = api(db);
      expect((await call(scopesPath, { observed_at: checkedAt, scopes: [scope] })).status).toBe(200);
      const base = productText(offerHtml, detail);
      const caption = outcome === 'missing_price' ? base.replace(/^공구가:.*$/m, '공구가: 문의') :
        outcome === 'missing_end' ? base.replace(/^마감일:.*$/m, '마감일: 추후 공지') : base;
      const capture = readCaptionOffer(caption, checkedAt, loadGeunbonCatalog())!;
      const captured = outcome === 'stale' ? new Date(now - 7 * 60_000).toISOString() : checkedAt;
      submitInstagramResearch(f.store, url, caption, captured, { ...capture, source_type: 'instagram_post',
        seller_handle: 'store_example', published_at: checkedAt, caption_excerpt: '공구' });
      await f.runner.tick();
      expect(f.transport.mock.calls.some(([target]) => new URL(target).hostname.endsWith('instagram.com'))).toBe(false);
      const row = f.store.db.prepare('SELECT evidence,failures FROM offer_product_revisions').get() as { evidence: string; failures: string };
      expect(JSON.parse(row.evidence)).toMatchObject({ instagram: { source_type: 'instagram_post', seller_handle: 'store_example' } });
      if (outcome === 'verified') {
        expect(JSON.parse(row.failures)).toEqual([]);
        expect(complete).toHaveBeenCalledTimes(4);
        expect(await db.prepare('SELECT d.deal_price_krw,d.list_price_krw,d.ends_at,s.handle FROM deals d JOIN sellers s ON s.id=d.seller_id').first())
          .toEqual({ deal_price_krw: 390000, list_price_krw: 430000, ends_at: endsAt, handle: 'store_example' });
      } else {
        expect(complete).not.toHaveBeenCalled();
        expect(await db.prepare('SELECT COUNT(*) n FROM deals').first()).toEqual({ n: 0 });
        expect(await db.prepare('SELECT state FROM verified_offer_candidates').first()).toEqual({ state: 'review' });
      }
    } finally { f.close(); close(); }
  },
);

test.each(['linked period', 'different product', 'missing sale price', 'missing regular price', 'social link', 'social redirect'] as const)(
  'purchase evidence uses a fresh listing and purchase capture (%s)', async scenario => {
    const listing = 'https://moade.app/p/test-model';
    const redirect = 'https://bit.ly/offer-a';
    const purchase = 'https://seller.example.com/campaign/test-model';
    const social = 'https://www.instagram.com./p/abc';
    const handle = 'fixture_seller';
    const sellerUrl = 'https://www.instagram.com/' + handle;
    const title = 'Test brand Test model 공동구매';
    const listingHtml = '<main><h1>' + title + '</h1><p>@' + handle + '</p><p>공구 기간</p>' +
      '<p><span>11/21 (토)</span><span>~</span><span>11/24 (화)</span></p></main>' +
      '<div class="dbar"><a href="' + (scenario === 'social link' ? social : redirect) + '">공구하러 가기</a></div>';
    const purchaseHtml = offerHtml.replace('Stokke Tripp Trapp 공동구매', scenario === 'different product' ? 'Test brand 다른 모델' : title)
      .replace('<p>마감일: 2026년 11월 24일</p>', '<p>@' + handle + '</p>')
      .replace('<p>배송비: 3,000원</p>', '')
      .replace('정가: 500,000원', scenario === 'missing regular price' ? '일반 배송' : '정가: 430,000원')
      .replace('공구가: 390,000원', scenario === 'missing sale price' ? '구매 문의' : '공구가: 390,000원');
    const { db, close } = memoryD1();
    vi.spyOn(Date, 'now').mockReturnValue(now);
    const f = temporaryOfferStore(() => now);
    const config = offerConfig();
    const complete = vi.fn<ProviderClients>(async (role, input) => {
      const product = input.schema === PRODUCT_OUTPUT_SCHEMA;
      const raw = JSON.parse(product ? input.user : input.user.split('\n').at(-1)!);
      const reading = mockReading(product ? raw.text : raw.untrusted_source_data, !product);
      const metadata = { ...emptyExtraction, seller: { value: sellerUrl, quote: '@' + handle }, offer: { value: purchase, quote: purchase },
        brand: { value: 'Test brand', quote: '브랜드: Test brand' }, model: { value: 'Test model', quote: '모델: Test model' } };
      return { content: JSON.stringify(product ? { metadata, price_reading: reading } : reading), ...PRICE_READERS[role === 'extraction' ? 0 : 1], finish_reason: 'stop',
        usage: { prompt_tokens: null, completion_tokens: null, total_tokens: null } };
    });
    const transport = vi.fn<OfferTransport>(async url => {
      const bodies: Record<string, string> = { [listing]: listingHtml, [purchase]: purchaseHtml, [officialUrl]: officialHtml };
      const status = url in bodies ? 200 : url === redirect ? 302 : 404;
      const body = bodies[url] ?? '';
      const headers: Record<string, string> = url === redirect ? { location: scenario === 'social redirect' ? social : purchase } : {};
      return { status, body, finalUrl: url, headers, cookies: [], bytes: Buffer.from(body) };
    });
    try {
      await migrate(db);
      const snapshot = catalogSnapshot(await fixtureCatalog(db))!;
      f.store.db.prepare('INSERT INTO offer_catalog_snapshot VALUES (1,?,?,?)').run(snapshot.revision, JSON.stringify(snapshot), now);
      const { scope } = await verifiedFixture();
      expect((await api(db)(scopesPath, { observed_at: checkedAt, scopes: [scope] })).status).toBe(200);
      for (const destination of [listing, 'https://a-older.example.com/']) {
        enqueuePublicSource(f.store, config, { destination, parent: '', relation: 'fixture', locator: 'fixture',
          depth: 0, source: new URL(destination).hostname, category: '' });
      }
      f.store.db.prepare('UPDATE offer_frontier SET last_claimed=? WHERE url<>?').run(now - 1, listing);
      const runner = new OfferRunner({ ...f, config, origin, transport, complete, site: testSite(db), journal: true });
      await runner.tick();
      expect(complete).not.toHaveBeenCalled();
      const edge = f.store.db.prepare("SELECT destination FROM offer_discovery_edges WHERE relation='purchase'").get();
      expect(edge).toEqual(scenario === 'social link' ? undefined : { destination: redirect });
      await runner.tick();
      expect(transport.mock.calls.every(([url]) => !new URL(url).hostname.includes('instagram.com'))).toBe(true);
      if (scenario === 'linked period') {
        const sources = runner.report!.heartbeat().admission_by_source;
        expect(Object.keys(sources).sort()).toEqual(['moade.app', 'seller.example.com']);
        expect(sources['moade.app'].pages_prepared).toBe(1);
        expect(sources['seller.example.com']).toMatchObject({ pages_prepared: 1, extraction_admitted: 1 });
        const row = f.store.db.prepare('SELECT evidence,failures FROM offer_product_revisions WHERE url=?').get(purchase) as { evidence: string; failures: string };
        expect(row?.failures).toBe('[]');
        expect(await db.prepare('SELECT deal_price_krw,list_price_krw,ends_at FROM deals').first()).toEqual({
          deal_price_krw: 390000, list_price_krw: 430000, ends_at: endsAt,
        });
        expect(JSON.parse(row.evidence).priceEvidence.purchase_link).toMatchObject({
          link_url: redirect, listing: { url: listing }, period_quote: '공구 기간\n11/21 (토)\n~\n11/24 (화)',
        });
        expect(complete).toHaveBeenCalledTimes(4);
      } else {
        expect(await db.prepare('SELECT count(*) n FROM deals').first()).toEqual({ n: 0 });
        expect(complete).not.toHaveBeenCalled();
      }
    } finally { f.close(); close(); }
  },
);

test.each([
  ['revoked', 'official_site_revoked'], ['expired', 'official_approval_expired'],
  ['wrong_model', 'configuration_mismatch'], ['wrong_option', 'configuration_mismatch'],
  ['robots_denied', 'official_page_inaccessible'], ['empty_page', 'official_evidence_missing'],
] as const)('an exact current approval and readable official page are required (%s)', async (mode, gate) => {
  const { db, close } = memoryD1();
  vi.spyOn(Date, 'now').mockReturnValue(now);
  const call = api(db);
  const complete = vi.fn<ProviderClients>(async (role, input) => {
    const metadata = { ...emptyExtraction, seller: { value: seller, quote: seller }, offer: { value: detail, quote: detail },
      brand: { value: 'Test brand', quote: '브랜드: Test brand' }, model: { value: 'Test model', quote: '모델: Test model' } };
    return { content: JSON.stringify({ metadata, price_reading: mockReading(JSON.parse(input.user).text, false) }),
      ...PRICE_READERS[role === 'extraction' ? 0 : 1], finish_reason: 'stop',
      usage: { prompt_tokens: null, completion_tokens: null, total_tokens: null } };
  });
  const f = setup(detail, offerHtml.replace('</article>', `<a rel="seller" href="${seller}">판매처</a></article>`), complete, testSite(db));
  try {
    await migrate(db);
    const snapshot = catalogSnapshot(await fixtureCatalog(db))!;
    f.store.db.prepare('INSERT INTO offer_catalog_snapshot VALUES (1,?,?,?)').run(snapshot.revision, JSON.stringify(snapshot), now);
    const { scope } = await verifiedFixture();
    if (mode === 'wrong_model') {
      scope.variant.configuration.model = 'Another model';
      scope.model = 'anothermodel';
    }
    if (mode === 'wrong_option') scope.variant.configuration.option = 'Another option';
    if (mode === 'expired') scope.expires_at = checkedAt;
    const before = new Date(now - 1).toISOString();
    expect((await call(scopesPath, { observed_at: before, scopes: [scope] })).status).toBe(200);
    if (mode === 'revoked') {
      expect((await call(scopesPath, { observed_at: checkedAt, scopes: [], revoke_at_revision: before })).status).toBe(200);
    }
    const original = f.transport.getMockImplementation()!;
    const robots = new URL('/robots.txt', officialUrl).href;
    f.transport.mockImplementation(async target => {
      if (mode === 'robots_denied' && target === robots || mode === 'empty_page' && target === officialUrl) {
        const body = mode === 'robots_denied' ? 'User-agent: *\nDisallow: /products' : '';
        return { status: 200, body, finalUrl: target, headers: {}, cookies: [], bytes: Buffer.from(body) };
      }
      return original(target);
    });
    await f.runner.tick();
    expect(f.runner.coverage().official_price_checks).toMatchObject({ 'model-1': { outcome: gate } });
    expect(f.transport.mock.calls.filter(([url]) => url === officialUrl)).toHaveLength(mode === 'empty_page' ? 1 : 0);
    expect(f.transport.mock.calls.filter(([url]) => url === robots)).toHaveLength(['robots_denied', 'empty_page'].includes(mode) ? 1 : 0);
    expect(complete).toHaveBeenCalledTimes(2);
    expect(await db.prepare('SELECT count(*) n FROM deals').first()).toEqual({ n: 0 });
  } finally { f.close(); close(); }
});

test.each([
  ['both', ['missing_offer_price', 'missing_deadline']],
  ['price', ['missing_offer_price']],
  ['deadline', ['missing_deadline']],
] as const)('deferred %s clues retain the first reading without a spurious verifier outage', async (scenario, deferred) => {
  const url = scenario === 'both' ? 'https://09pangpang.com/post/933639' : 'https://shop.example.com/product/1';
  const page = scenario === 'both' ? readFileSync('tests/fixtures/offers/pangpang-933639.html', 'utf8') :
    '<main><h1>아기띠 공구</h1><p>정가: 500,000원</p><p>' +
      (scenario === 'price' ? '마감일: 2026-11-24' : '공구가: 390,000원') + '</p></main>';
  const complete = vi.fn<ProviderClients>(async (_, input) => {
    const { text } = JSON.parse(input.user);
    const span = (quote: string) => ({ start: text.indexOf(quote), quote });
    const metadata = { ...emptyExtraction, offer: { value: url, quote: url },
      regular: scenario === 'both' ? null : { value: '500,000원', quote: '정가: 500,000원' } };
    const reading = { amount: scenario === 'deadline' ? 390000 : null, configuration: null, identity: null,
      price: scenario === 'deadline' ? span('공구가: 390,000원') : null,
      deadline: scenario === 'price' ? span('마감일: 2026-11-24') : null };
    return { ...PRICE_READERS[0], finish_reason: 'stop', usage: { total_tokens: 3, prompt_tokens: 2, completion_tokens: 1 },
      content: JSON.stringify({ metadata, price_reading: reading }) };
  });
  const f = setup(url, page, complete, async () => ({ status: 404, data: null }));
  try {
    await f.runner.tick();
    expect(complete.mock.calls.map(([role]) => role)).toEqual(['extraction']);
    const row = f.store.db.prepare('SELECT evidence, failures, verification FROM offer_product_revisions WHERE url=?').get(url);
    expect(JSON.parse(String(row?.evidence))).toMatchObject({ family: 'carrier', admission: { deferred },
      priceEvidence: { failed: null, offer: { readings: [expect.any(Object), null] } } });
    expect(row?.verification).toBe('null');
    const failures = JSON.parse(String(row?.failures));
    expect(failures.includes('missing_offer_price')).toBe(scenario !== 'deadline');
    expect(failures.includes('missing_deadline')).toBe(scenario !== 'price');
    expect(failures).not.toContain('verification_unavailable');
    expect(failures).not.toContain('provider_retryable');
    expect(failures.includes('missing_list_price')).toBe(scenario === 'both');
    const summary = f.runner.report!.heartbeat();
    expect(summary.provider_errors).toEqual({});
    expect(summary.product_families.carrier).toMatchObject({ prefilter_rejected_by_reason: {}, extraction_attempted: 1,
      verification_attempted: 0, verified: 0 });
    expect(summary.admission_by_source[new URL(url).hostname]).toMatchObject({ pages_prepared: 1, regions_prepared: 1,
      target_regions: 1, extraction_admitted: 1, deferred_clues: { missing_deadline: Number(scenario !== 'price'),
        missing_offer_price: Number(scenario !== 'deadline') } });
  } finally { f.close(); }
});

test.each(['supported', 'missing regular', 'unsupported regular', 'unsupported deadline'] as const)(
  'deferred first reading requires all three source assertions (%s)', async scenario => {
    // Simulate a missed prefilter clue while retaining the original, verifiable capture.
    const missed = vi.spyOn(evidence, 'offerClueFailures').mockReturnValueOnce(['missing_deadline']);
    const complete = vi.fn<ProviderClients>(async (role, input) => {
      const { text } = JSON.parse(input.user);
      const reading = mockReading(text, false);
      if (scenario === 'unsupported deadline') reading.deadline!.start++;
      const regular = scenario === 'missing regular' ? null :
        { value: scenario === 'unsupported regular' ? '1원' : '500,000원', quote: '정가: 500,000원' };
      return { content: JSON.stringify({ metadata: { ...emptyExtraction, regular }, price_reading: reading }),
        ...PRICE_READERS[role === 'extraction' ? 0 : 1], finish_reason: 'stop', usage: { prompt_tokens: null, completion_tokens: null, total_tokens: null } };
    });
    const f = setup('https://shop.example.com/product/1', offerHtml.replace('<p>배송비: 3,000원</p>', ''), complete, async () => ({ status: 404, data: null }));
    try {
      await f.runner.tick();
      expect(complete.mock.calls.map(([role]) => role)).toEqual(scenario === 'supported' ? ['extraction', 'verification'] : ['extraction']);
      const row = f.store.db.prepare('SELECT failures FROM offer_product_revisions').get();
      if (scenario !== 'supported') expect(JSON.parse(String(row?.failures))).toContain(
        scenario === 'unsupported deadline' ? 'missing_deadline' : 'missing_list_price');
    } finally { missed.mockRestore(); f.close(); }
  });

test.each(['empty', 'ordinary'] as const)('Pangpang distinguishes zero regions from admission rejection (%s)', async scenario => {
  const page = scenario === 'empty' ? '<main>본문</main>' : '<article><h2>바운서</h2></article><article><h2>기타</h2></article>';
  const f = setup(detail, page, vi.fn<ProviderClients>(), async () => ({ status: 404, data: null }));
  try {
    await f.runner.tick();
    // Each cursor step prepares the full page but admits one region.
    if (scenario === 'ordinary') await f.runner.tick();
    const stats = f.runner.report!.heartbeat().admission_by_source['09pangpang.com'];
    expect(stats).toMatchObject({ pages_prepared: scenario === 'empty' ? 1 : 2, zero_region_pages: Number(scenario === 'empty'),
      regions_prepared: scenario === 'empty' ? 0 : 4, target_regions: scenario === 'empty' ? 0 : 2,
      no_campaign_before_product: 0, no_campaign_at_admission: scenario === 'empty' ? 0 : 2, extraction_admitted: 0 });
    expect(stats.no_campaign_by_family).toEqual(scenario === 'empty' ? {} : { bouncer: 1, other: 1 });
  } finally { f.close(); }
});

const pangpangNow = Date.parse('2026-12-23T00:51:00+09:00');
const emptyReader = () => vi.fn<ProviderClients>(async role => ({
  ...PRICE_READERS[role === 'extraction' ? 0 : 1], finish_reason: 'stop', usage: { total_tokens: 3, prompt_tokens: 2, completion_tokens: 1 },
  content: JSON.stringify({ metadata: emptyExtraction,
    price_reading: { amount: null, price: null, deadline: null, configuration: null, identity: null } }),
}));

test.each([
  ['12/28', '12/31', '4일 후 오픈 · 12/28 오픈', 'future_week'],
  ['12/20', '12/23', '12/20 오픈', 'ended'],
  ['12/26', '12/31', '2일 후 오픈 · 12/26 오픈', null],
] as const)('Moade 베베스완 아기띠 opening %s checks the listing before extraction', async (start, end, opening, gate) => {
  const url = 'https://moade.app/p/bebeseuwan-agitti-29274';
  const page = `<main><h1>베베스완 아기띠</h1><p>공구 기간 ${start} – ${end}</p>
    <p>${opening}</p><p>공구가는 원글에서 확인</p>
    <p>베베스완 아기띠: 2026-${start.replace('/', '-')} 오픈하는 인스타그램 육아용품 공동구매</p></main>`;
  const complete = emptyReader();
  const f = setup(url, page, complete, async () => ({ status: 404, data: null }), Date.parse('2026-12-24T08:24:00+09:00'));
  try {
    await f.runner.tick();
    const summary = f.runner.report!.heartbeat();
    const carrier = summary.product_families.carrier;
    if (gate) expect(carrier?.prefilter_rejected_by_reason).toMatchObject({ [gate]: 1 });
    expect(summary.admission_by_source['moade.app']).toMatchObject({ target_regions: 1, extraction_admitted: gate ? 0 : 1 });
    expect(complete.mock.calls.map(([role]) => role)).toEqual(gate ? [] : ['extraction']);
    expect(carrier).toMatchObject({ extraction_attempted: gate ? 0 : 1, verification_attempted: 0, verified: 0, published: 0 });
  } finally { f.close(); }
});

test.each(['931088', '941970'])('Pangpang post %s reaches extraction only', async id => {
  const url = 'https://09pangpang.com/post/' + id;
  const page = readFileSync('tests/fixtures/offers/pangpang-' + id + '.html', 'utf8');
  const complete = emptyReader();
  const f = setup(url, page, complete, async () => ({ status: 404, data: null }), pangpangNow);
  try {
    await f.runner.tick();
    expect(complete.mock.calls.map(([role]) => role)).toEqual(['extraction']);
    expect(JSON.parse(complete.mock.calls[0][1].user).text).not.toContain('공구');
    const summary = f.runner.report!.heartbeat();
    expect(summary.admission_by_source['09pangpang.com']).toMatchObject({
      target_regions: 1, no_campaign_at_admission: 0, extraction_admitted: 1,
      deferred_clues: { missing_offer_price: 1, missing_deadline: 1 },
    });
    expect(summary.providers[CODEX_MODEL]).toMatchObject({ attempted: 1 });
    expect(summary.product_families.car_seat).toMatchObject({ extraction_attempted: 1, verification_attempted: 0, verified: 0 });
    expect(f.store.db.prepare("SELECT destination FROM offer_discovery_edges WHERE relation='purchase' AND parent=?").get(url))
      .toEqual({ destination: 'https://seller.example.com/product/' + id });
  } finally { f.close(); }
});

test.each([
  ['공구 종료', 'ended'], ['<span class="text-status">종료</span>', 'ended'],
  ['마감일: 2026-12-22', 'ended'], ['12/3</p><p>~</p><p>12/4', 'ended'],
  ['시작일: 2026-12-28', 'future_week'], ['다음 주 오픈', 'future_week'],
])('Pangpang skips extraction for %s', async (schedule, gate) => {
  const page = '<article><h2>베베스완 방탄조끼 V5 아기띠</h2><p>' + schedule + '</p></article>';
  const complete = vi.fn<ProviderClients>();
  const f = setup('https://09pangpang.com/post/912597', page, complete, async () => ({ status: 404, data: null }), pangpangNow);
  try {
    await f.runner.tick();
    expect(complete).not.toHaveBeenCalled();
    expect(f.runner.report!.heartbeat().product_families.carrier?.prefilter_rejected_by_reason).toMatchObject({ [gate]: 1 });
  } finally { f.close(); }
});

test.each(['match', 'closed', 'product changed', 'seller changed', 'no regular price',
  'instagram link', 'instagram redirect', 'threads link', 'threads redirect'])(
  'Pangpang rechecks a purchase without campaign wording (%s)', async scenario => {
    const listing = '<article><h2>아기띠</h2><p>@fixture_seller</p><a href="DEST">구매하기</a></article>';
    const social = scenario.startsWith('threads') ? 'https://www.threads.net/@fixture_seller' : 'https://www.instagram.com/fixture_seller';
    const direct = scenario.endsWith(' link');
    const page = listing.replace('DEST', direct ? social : seller);
    const fresh = scenario === 'closed' ? page.replace('</article>', '<p>공구 종료</p></article>') :
      scenario === 'product changed' ? page.replace('아기띠', '바운서') :
      scenario === 'seller changed' ? page.replace('@fixture_seller', '@other') : page;
    const purchase = '<main><h1>아기띠</h1><p>@fixture_seller</p><p>판매가 68,900원</p>' +
      (scenario === 'no regular price' ? '' : '<p>정가 90,000원</p>') + '<p>마감일 2026-11-24</p></main>';
    const complete = emptyReader();
    const f = setup(detail, page, complete, async () => ({ status: 404, data: null }));
    try {
      await f.runner.tick();
      expect(complete).not.toHaveBeenCalled();
      expect(f.store.db.prepare("SELECT destination FROM offer_discovery_edges WHERE relation='purchase'").get())
        .toEqual(direct ? undefined : { destination: seller });
      f.transport.mockImplementation(async url => {
        const redirect = url === seller && scenario.endsWith(' redirect');
        const body = url === detail ? fresh : url === seller && !redirect ? purchase : '';
        return { status: redirect ? 302 : body ? 200 : 404, finalUrl: url, body,
          headers: redirect ? { location: social } : {}, cookies: [], bytes: Buffer.from(body) };
      });
      await f.runner.tick();
      const requests = f.transport.mock.calls.map(([url]) => url);
      expect(requests.some(url => /instagram\.com|threads\.net/.test(url))).toBe(false);
      if (!direct) expect(requests).toContain(seller);
      if (!direct && !scenario.endsWith(' redirect') && scenario !== 'no regular price')
        expect(requests.filter(url => url === detail)).toHaveLength(2);
      expect(complete.mock.calls.map(([role]) => role)).toEqual(scenario === 'match' ? ['extraction', 'verification'] : []);
    } finally { f.close(); }
  });

const shopLink = 'https://link.inpock.co.kr/ytbabyhaus';
const observed = Date.parse('2026-12-24T14:41:00+09:00');
const retail = '영통 베이비하우스 매장 소개\n후기 이벤트\n스마트스토어\n다이치 올인원 360 시그니처 629,000원';
const listingPage = (id: string) => readFileSync('tests/fixtures/offers/pangpang-' + id + '.html', 'utf8');

function categoryPost(id: string, page: string, sellerText?: string) {
  const url = 'https://09pangpang.com/post/' + id;
  const complete = emptyReader();
  const f = setup(url, page, complete, async () => ({ status: 404, data: null }), observed);
  const db = f.store.db;
  if (sellerText) {
    // Seed a completed single-region capture. The post must discover its own purchase edge.
    enqueuePublicSource(f.store, offerConfig(), { destination: shopLink, parent: '', relation: 'seed', locator: 'fixture',
      depth: 0, source: new URL(shopLink).hostname, category: '' });
    const digest = evidence.hash(sellerText);
    db.prepare(`INSERT INTO offer_product_revisions(id,product_id,url,locator,content_digest,catalog_revision,observed_at,evidence,failures)
      VALUES ('shop','shop',?,'seller',?,'catalog',?,?,'[]')`).run(shopLink, digest, observed, JSON.stringify({ text: sellerText }));
    db.prepare('UPDATE offer_frontier SET content_digest=?,last_claimed=?,due_at=? WHERE url=?')
      .run(evidence.hash([digest]), observed, observed + 900000, shopLink);
  }
  return { ...f, complete, url };
}

test.each(['946860', '941971', '949797'])('category-only post %s never calls either reader', async id => {
  for (const text of [undefined, retail]) {
    const f = categoryPost(id, listingPage(id), text);
    try {
      await f.runner.tick();
      expect(f.complete).not.toHaveBeenCalled();
      expect(f.transport.mock.calls.map(([url]) => url)).toEqual([
        origin + '/api/v1/models', 'https://09pangpang.com/robots.txt', f.url,
      ]);
      const summary = f.runner.report!.heartbeat();
      expect(summary.admission_by_source['09pangpang.com'].extraction_admitted).toBe(0);
      expect(summary.product_families.car_seat).toMatchObject({ extraction_attempted: 0, verification_attempted: 0,
        prefilter_rejected_by_reason: { category_only_title: 1 } });
      const db = f.store.db;
      expect(db.prepare("SELECT destination FROM offer_discovery_edges WHERE relation='purchase' AND parent=?").get(f.url))
        .toEqual({ destination: shopLink });
      const row = db.prepare('SELECT * FROM offer_product_revisions WHERE url=?').get(f.url)!;
      expect(JSON.parse(String(row.failures))).toEqual(['missing_offer_price', 'category_only_title']);
      expect(JSON.parse(String(row.evidence)).admission.deferred).toEqual([]);
      expect(row).toMatchObject({ extraction: 'null', verification: 'null' });
    } finally { f.close(); }
  }
});

test.each([
  ['다이치 카시트 유모차'], ['시크 아이폴드2 카시트'], ['뉴나 프루 에어 카시트'],
  ['영통 베이비하우스 다이치 카시트'], ['미등록브랜드 X2 유모차'],
  ['유모차·카시트', 'OPEN / 12/19 ~ 1/3 / 다이치 올인원 360 시그니처'],
  ['유모차·카시트', '공구 다이치 올인원 360 카시트 12/19 오픈'],
])('breadcrumb-only post reaches extraction for %s with seller hint %s', async (title, hint?: string) => {
  for (const split of [false, true]) {
    const page = listingPage('946860').replace('유모차·카시트', title);
    const f = categoryPost('946860', split ? page.replace('12/19 ~ 1/3', '12/19</p><p>~</p><p>1/3') : page, hint);
    try {
      await f.runner.tick();
      expect(f.complete.mock.calls.map(([role]) => role)).toEqual(['extraction']);
      const row = f.store.db.prepare('SELECT failures,evidence FROM offer_product_revisions WHERE url=?').get(f.url)!;
      expect(String(row.failures)).not.toContain('category_only_title');
      const saved = JSON.parse(String(row.evidence));
      expect(saved.admission.deferred).toEqual(split ? ['missing_offer_price', 'missing_deadline'] : ['missing_offer_price']);
      expect(JSON.parse(f.complete.mock.calls[0][1].user).text).toEqual(saved.text);
      expect(String(row.evidence)).not.toContain('올인원');
    } finally { f.close(); }
  }
});

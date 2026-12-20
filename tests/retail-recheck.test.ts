import { expect, test, vi } from 'vitest';
import { retailCampaign, retailDocument, retailOffer, retailPrices } from '../crawler/src/deal-prices/retail-capture';
import { runRetailRecheck } from '../crawler/src/deal-prices/retail-recheck';
import { offerConfig } from '../crawler/src/offers/config';
import type { SiteClient } from '../crawler/src/offers/delivery';
import type { OfferTransport } from '../crawler/src/offers/transport';
import { activeDealCount, dealSelect } from '../lib/deals';
import { syncOfficialPriceScopes } from '../lib/official-price-sources';
import { ingestVerifiedOffer, mutateVerifiedOffer } from '../lib/verified-offers';
import { digest, OFFICIAL_PRICE_MAX_AGE_MS } from '../shared/deal-price-evidence';
import { offerCandidateId, offerHash, offerKeyFields, offerRegionDigest, sellerHandle } from '../shared/verified-offer';
import { api, migrate } from './helpers/deal-timestamps';
import { temporaryOfferStore } from './helpers/offer-store';
import { memoryD1 } from './helpers/sqlite';
import { checkedAt } from './helpers/verified-deal-prices';
import { fixtureCatalog, requestClaim, seal, verifiedFixture } from './helpers/verified-offer';

const source = 'https://www.ssg.com/item/dealItemView.ssg?itemId=1000886333521&salestrNo=1002&siteNo=6009';
const official = 'https://www.babyseatmall.net/?act=shop.goods_view&CM=11205';
const seller = 'https://department.ssg.com/';
const sku = '1000893096271';
const opening = '2026-11-20T15:00:00.000Z';
const at = Date.parse(checkedAt);
const title = '[11/21~11/26] Test brand event';
const storefrontHtml = (period: string, price: string) => `
  <nav class="gnb_mall_list"><a class="gnb_mall_link" href="${seller}">신세계백화점</a></nav>
  <div class="cdtl_prd_info"><span class="cdtl_ico_item">신세계백화점</span><h1 class="cdtl_info_tit_txt">${period}</h1></div>
  <ul><li data-deal-option="${sku}">
    <span class="ssgitem_tit_name">Test model</span><span class="ssgitem_tit_brand">Test brand</span>
    <div class="ssgitem_price ty_new"><p>할인율</p><p>판매가격 ${price}원</p></div><span class="ssgitem_mall_text">신세계백화점</span>
  </li></ul>`;
const officialHtml = (price: string) => `
  <head><title>Test brand official</title><meta property="og:url" content="${official.replace('&', '&amp;')}"></head>
  <form><div id="infoArea"><h3 class="title">Test model</h3><table><tr class="retail"><td>소비자가</td><td>${price}원</td></tr></table></div></form>`;

async function original(db: D1Database) {
  const { offer, scope } = await verifiedFixture();
  const configuration = { brand: 'Test brand', model: 'Test model', generation: '', option: '', quantity: '', bundle: '' };
  const approval = { id: scope.id, revision: scope.revision, variant: { ...scope.variant, configuration } };
  const locator = 'product:' + (await offerHash(sku)).slice(0, 16) + ':1';
  const old = { ...offer, locator, facts: { ...offer.facts, seller_url: seller, seller_handle: sellerHandle(seller)!,
    source_url: source, list_price_source_url: official, starts_at: opening, image_url: null } };
  const offerText = '[상품] Test brand Test model';
  const officialText = 'Test brand official\n' + offerText;
  old.price_evidence = { ...old.price_evidence, offer_url: source, official_approval: approval,
    offer: { ...old.price_evidence.offer!, source: { url: source, text: offerText, hash: await digest(offerText), observed_at: checkedAt } },
    official: { ...old.price_evidence.official!, source: { url: official, text: officialText, hash: await digest(officialText), observed_at: checkedAt } } };
  const page = await retailCampaign(retailDocument(storefrontHtml(title, '390,000')));
  const captured = await retailOffer(page, old, checkedAt);
  expect(captured).toHaveProperty('offer');
  const price = (await retailPrices(retailDocument(officialHtml('430,000'), true), captured!.offer!, old, checkedAt))!;
  const { offer: offerKey, campaign } = offerKeyFields(seller, old.facts.model_id, configuration, source, locator, opening);
  const region = { url: source, seller_url: seller, locator, availability_badge: null };
  const content_digest = await offerRegionDigest(captured!.offer!.source.text, region, null);
  const reading = { ...old.metadata[0], brand: { value: 'Test brand', quote: 'Test brand' }, model: { value: 'Test model', quote: 'Test model' }, seller: { value: seller, quote: '신세계백화점' }, offer: { value: source, quote: source },
    start: { value: opening, quote: title } };
  const initial = await seal({ ...old, offer_key: await offerHash(offerKey), campaign_key: await offerHash(campaign),
    price_evidence: price.evidence, content_digest, metadata: [reading, reading] as typeof old.metadata,
    facts: { ...old.facts, ...price.facts, deadline_precision: price.deadline_precision },
    liveness: { ...region, checked_at: checkedAt, product_digest: content_digest } });
  expect(await syncOfficialPriceScopes(db, { observed_at: checkedAt, scopes: [{ ...scope, ...approval, url: official }] })).toBeNull();
  const candidate = offerCandidateId(initial.offer_id);
  const intake = await ingestVerifiedOffer(db, initial, at);
  expect(intake.status, await intake.text()).toBe(202);
  const commit = await mutateVerifiedOffer(db, candidate, await requestClaim(initial), false, at);
  expect(commit.status, await commit.text()).toBe(200);
  return candidate;
}

test.each(['renew', 'change', 'press_denied', 'retail_denied', 'official_denied', 'retail_403', 'expired_failure', 'redirect', 'closed', 'clock_lag'] as const)('rechecks a site-owned verified offer (%s)', async scenario => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(at);
  const { db, close } = memoryD1();
  const clockLag = scenario === 'clock_lag' ? 100 : 0;
  let collectorBase = at;
  let clockStartedAt = performance.now();
  const collector = temporaryOfferStore(() => clockLag ? collectorBase + Math.floor(performance.now() - clockStartedAt) : Date.now());
  try {
    await migrate(db);
    const id = await original(db);
    const request = api(db);
    const site: SiteClient = async (path, method, input) => {
      if (clockLag) vi.setSystemTime(collector.store.now() - clockLag);
      const result = await request(path.replace('/api/v1/', ''), method === 'POST' ? input : undefined);
      return { status: result.status, data: (await result.json<{ data: unknown }>()).data,
        date: clockLag ? new Date().toISOString() : undefined };
    };
    const catalog = JSON.stringify({ data: await fixtureCatalog(db) });
    const fetched: string[] = [];
    const sourceStatus: Partial<Record<typeof scenario, number>> = { retail_403: 403, expired_failure: 429, redirect: 302 };
    const transport: OfferTransport = async (url, options) => {
      expect(options.userAgent).toBe('Mozilla/5.0 (compatible; AgamajungCollector/1.0; +https://agamajoong.soulbound.co.kr)');
      expect(options.paceHost).toBe(options.lane === 'public');
      fetched.push(url);
      const robots = url.endsWith('/robots.txt');
      const changed = scenario === 'change';
      const denied = ['press_denied', 'retail_denied'].includes(scenario) || scenario === 'official_denied' && url.startsWith(new URL(official).origin);
      const text = robots ? (denied ? 'User-agent: *\nDisallow: /' : '') : url.endsWith('/api/v1/models') ? catalog :
        url === source ? storefrontHtml(scenario === 'closed' ? '판매 종료' : changed ? '[11/21~11/27] Test brand event' : title,
          changed ? '375,000' : '390,000') : officialHtml(changed ? '440,000' : '430,000');
      const status = url === source ? sourceStatus[scenario] ?? 200 : 200;
      const headers: Record<string, string> = status === 302 ? { location: 'https://news.example.kr/story' } : {};
      return { status, headers, body: text, bytes: Buffer.from(text), cookies: [], finalUrl: url };
    };
    const config = offerConfig();
    if (scenario === 'press_denied') config.press[new URL(source).hostname] = { interval_ms: 5000 };
    const run = () => runRetailRecheck({ store: collector.store, config, origin: 'https://example.com', site, transport });
    expect(await activeDealCount(db, at)).toBe(1);
    if (scenario === 'renew') {
      vi.setSystemTime(at + 60 * 60_000);
      expect(await run()).toEqual([]);
      expect(fetched).toEqual([]);
    }
    const expiry = at + OFFICIAL_PRICE_MAX_AGE_MS;
    const failed = ['press_denied', 'retail_denied', 'official_denied', 'retail_403', 'expired_failure', 'redirect'].includes(scenario);
    vi.setSystemTime(expiry + (scenario === 'expired_failure' || scenario === 'closed' ? 1000 : -1000));
    collectorBase = Date.now();
    clockStartedAt = performance.now();
    const expected = { renew: 'verified', change: 'updated', press_denied: 'robots_denied', retail_denied: 'robots_denied',
      official_denied: 'robots_denied', retail_403: 'http_403',
      expired_failure: 'http_429', redirect: 'unsafe_redirect', closed: 'source_ended', clock_lag: 'verified' };
    expect(await run()).toMatchObject([{ id, outcome: expected[scenario] }]);
    if (failed && scenario !== 'expired_failure') expect(await activeDealCount(db, Date.now())).toBe(0);
    vi.setSystemTime(expiry + 1001);
    expect(await activeDealCount(db, Date.now())).toBe(failed || scenario === 'closed' ? 0 : 1);
    const expectedRequests = ['https://www.ssg.com/robots.txt'];
    if (!['press_denied', 'retail_denied'].includes(scenario)) expectedRequests.push(source);
    if (!failed && scenario !== 'closed' || scenario === 'official_denied') expectedRequests.push('https://www.babyseatmall.net/robots.txt');
    if (!failed && scenario !== 'closed') expectedRequests.push(official);
    expect(fetched).toEqual(['https://example.com/api/v1/models', ...expectedRequests]);
    if (scenario === 'closed') {
      expect(await db.prepare('SELECT source_ended,price_checked_at FROM deals').first()).toEqual({ source_ended: 1, price_checked_at: checkedAt });
    }
    if (!failed && scenario !== 'closed') expect(await db.prepare(dealSelect(Date.now())).first()).toMatchObject(
      scenario === 'change' ? { price: 375000, deal_price_krw: 375000, list_price_krw: 440000, ends_at: '2026-11-27T14:59:59.999Z' }
        : { deal_price_krw: 390000, list_price_krw: 430000, ends_at: '2026-11-26T14:59:59.999Z' });
  } finally {
    collector.close();
    close();
    vi.useRealTimers();
  }
});

test.each(['revoked', 'expired'] as const)('force cannot revisit a %s retail authority', async mode => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(at);
  const { db, close } = memoryD1();
  const collector = temporaryOfferStore(() => Date.now());
  try {
    await migrate(db);
    await original(db);
    const request = api(db);
    const url = 'admin/price-sources';
    const { data } = await (await request(url)).json<{ data: { approved_scopes: Record<string, unknown>[] } }>();
    const observed_at = new Date(at + 1).toISOString();
    const body = mode === 'revoked' ? { observed_at, revoke_at_revision: checkedAt, scopes: [] } :
      { observed_at, scopes: [{ ...data.approved_scopes[0], expires_at: new Date(at + 2).toISOString() }] };
    expect((await request(url, body)).status).toBe(200);
    vi.setSystemTime(at + 2);
    const site: SiteClient = async path => {
      const response = await request(path.replace('/api/v1/', ''));
      return { status: response.status, data: (await response.json<{ data: unknown }>()).data };
    };
    const transport = vi.fn<OfferTransport>();
    expect(await runRetailRecheck({ store: collector.store, config: offerConfig(), origin: 'https://example.com',
      force: true, site, transport })).toEqual([]);
    expect(transport).not.toHaveBeenCalled();
  } finally { collector.close(); close(); vi.useRealTimers(); }
});

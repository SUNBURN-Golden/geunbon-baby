import { readFileSync } from 'node:fs';
import { expect, test, vi } from 'vitest';
import raw from '../crawler/deepseek-web/offers.json';
import { parseOfferConfig } from '../crawler/src/offers/config';
import { enqueueConfigured, enqueueSource, publicReader } from '../crawler/src/offers/frontier';
import { OfferRunner } from '../crawler/src/offers/runner';
import { sourceLane, type OfferTransport } from '../crawler/src/offers/transport';
import { temporaryOfferStore } from './helpers/offer-store';
import { catalogMatch, catalogSnapshot, discoveryLinks, emptyExtraction, prepareProductRegions } from '../crawler/src/offers/evidence';
import { loadGeunbonCatalog } from '../crawler/src/deepseek-web/catalog';
import { offerUrl } from '../shared/verified-offer';
import { models } from '../seed/models.json';

test('public discovery retains product query identity and seller links across discovery sources', () => {
  const tag = 'https://www.threads.net/search?q=육아공구';
  const links = discoveryLinks(`<main><a href="/@seller">브랜드 멘션</a>
    <a href="https://linktr.ee/seller">공구 모음</a><a href="https://pf.kakao.com/seller">카카오</a>
    <a href="https://smartstore.naver.com/seller/products/100">스마트스토어</a>
    <a href="https://gonggumoa.com/product?product_no=42">판매처</a>
    <a href="https://momcalendar.com/product?product_no=43">판매처</a>
    <a href="https://www.stokke.com/notice">공식 공구</a></main>`, tag);
  expect(links.map(link => link.destination)).toEqual([
    'https://www.threads.net/@seller','https://linktr.ee/seller','https://pf.kakao.com/seller',
    'https://smartstore.naver.com/seller/products/100','https://gonggumoa.com/product?product_no=42',
    'https://momcalendar.com/product?product_no=43','https://www.stokke.com/notice',
  ]);
  expect(offerUrl(tag)).toContain('q=');
  expect(offerUrl('https://seller.example.com/?token=fixture')).toBeNull();
  expect(offerUrl('https://seller.example.com/?product_no=42')).not.toBe(offerUrl('https://seller.example.com/?product_no=43'));
});

test('keeps each sibling image and scope beyond the previous eight items and matches a production play gym', () => {
  const url = 'https://seller.example.com/round';
  const markup = Array.from({ length: 12 }, (_, i) => `<section data-product>
    <h2>${i === 9 ? 'Lovevery The Play Gym' : 'Stokke 모델 ' + i}</h2>
    <p>공구가: ${i + 1}0000원</p><img src="/offers/${i}.jpg">
    <a href="/shop" rel="seller">판매처</a>
    </section>`).join('');
  const regions = prepareProductRegions('<main>' + markup + '<p data-scope="all-products">마감일: 2026-10-28까지</p></main>', url);
  expect(regions).toHaveLength(12);
  expect(new Set(regions.map(row => row.locator)).size).toBe(12);
  const tenth = regions[9];
  expect(tenth).toMatchObject({ image: 'https://seller.example.com/offers/9.jpg',
    sellers: ['https://seller.example.com/shop'], source: url });
  expect(tenth.text).toContain('마감일: 2026-10-28까지');
  expect(tenth.text).not.toContain('Stokke');
  const catalog = catalogSnapshot(models.map((m, i) => ({ ...m, id: 'model-' + (i + 1), name: m.model })));
  const metadata = { ...emptyExtraction, brand: { value: 'Lovevery', quote: 'Lovevery The Play Gym' },
    model: { value: 'The Play Gym', quote: 'Lovevery The Play Gym' } };
  expect(catalogMatch(metadata, tenth, catalog, loadGeunbonCatalog()).model?.id).toBe('model-43');
});

test('Threads exact post uses only the author-bound visible post region', () => {
  const same = `<article data-post-id="135" data-author="seller"><section data-post-body><p>공구가: 390,000원</p></section></article>`;
  const different = same.replace('135', '999').replace('390,000', '100,000');
  const [region] = prepareProductRegions(same + different, 'https://www.threads.net/@seller/post/135');
  expect(region.text).toContain('390,000');
  expect(region.text).not.toContain('100,000');
  expect(region.sellers).toEqual(['https://www.threads.net/@seller']);
});

test('configured storefront seeds have unique, public frontier identities', () => {
  const normalized = raw.seed_urls.map(offerUrl);
  expect(normalized).not.toContain(null);
  expect(new Set(normalized).size).toBe(raw.seed_urls.length);
  expect(normalized.every(url => url && sourceLane(url) === 'public')).toBe(true);
  expect(normalized).toContain('https://09pangpang.com/');
  expect(normalized).toContain('https://www.ssg.com/plan/index.ssg?dispCtgId=6000161218&dispCtgZoneId=5410000004');
  expect(normalized).toContain('https://m-shinsegaemall.ssg.com/plan/planShop.ssg?dispCmptId=6000503177');
  expect(offerUrl('https://shop.example.com/plan/planShop.ssg?dispCmptId=6000503177')).toBeNull();
  expect(offerUrl('https://m-shinsegaemall.ssg.com/item/itemView.ssg?dispCmptId=6000503177')).toBeNull();
  expect(offerUrl('https://m-shinsegaemall.ssg.com/plan/planShop.ssg?dispCmptId=6000503177&token=private')).toBeNull();
  const f = temporaryOfferStore(() => 0);
  try {
    enqueueConfigured(f.store, parseOfferConfig(raw));
    const active = f.store.db.prepare("SELECT url FROM offer_frontier WHERE lane='public' AND gone=0").all();
    expect(new Set(active.map(row => row.url))).toEqual(new Set(normalized));
  } finally { f.close(); }
});

test('Shinsegae Mall campaign links keep their identifiers and drop tracking', () => {
  const index = 'https://shinsegaemall.ssg.com/plan/index.ssg?dispCtgId=6000163569&dispCtgZoneId=1000015806';
  const plan = '/plan/planShop.ssg?dispCmptId=6000501324';
  const destination = 'https://shinsegaemall.ssg.com' + plan;
  expect(offerUrl(index + '&utm_source=fixture')).toBe(index);
  expect(discoveryLinks(`<main><a href="${plan}&amp;fbclid=fixture">유모차 기획전</a></main>`, index))
    .toMatchObject([{ destination }]);
  expect(offerUrl(destination + '&dispCmptId=6000501325')).toBeNull();
  expect(offerUrl(destination + '&token=fixture')).toBeNull();
  expect(offerUrl(destination.replace('/plan/', '/item/'))).toBeNull();
  expect(offerUrl(destination.replace('shinsegaemall.ssg.com', 'shop.example.com'))).toBeNull();
});

test('public runner seeds and scheduled sources keep social jobs retired and preserve official and search seeds', async () => {
  const f = temporaryOfferStore(() => Date.parse('2026-12-03T00:00:00Z'));
  try {
    const instagram = 'https://www.instagram.com/existing';
    const threads = 'https://www.threads.net/@existing';
    const slipped = 'https://www.instagram.com/slipped';
    const momcalendar = 'https://www.momcalendar.com/event/1';
    const blockedSeed = 'https://momcalendar.com/';
    const official = 'https://manufacturer.example.com/products/model';
    const config = parseOfferConfig({ ...raw, seed_urls: ['https://09pangpang.com/', instagram, slipped, blockedSeed] });
    for (const url of [instagram, threads]) {
      enqueueSource(f.store, config, { destination: url, locator: 'old', parent: '', relation: 'seed', depth: 3,
        source: new URL(url).hostname, category: '' });
    }
    f.store.db.prepare("INSERT INTO offer_frontier(url,source,lane,category,depth,due_at,gone) VALUES (?,?,'public','',3,0,2)")
      .run(momcalendar, 'momcalendar.com');
    f.store.db.prepare('UPDATE offer_frontier SET gone=2 WHERE url=?').run(threads);
    const transport = vi.fn(async (url: string) => ({ status: 200, finalUrl: url, headers: {},
      body: url.endsWith('/api/v1/models') ? JSON.stringify({ data: [{ id: 'model-1', brand: '스토케', name: '트립트랩',
        category: 'high_chair', source_url: official }] }) : '<main></main>' })) as unknown as OfferTransport;
    const runner = new OfferRunner({ store: f.store, config, dir: f.dir, origin: 'https://example.com', transport, site: vi.fn() });
    runner.seed();
    enqueueConfigured(f.store, config, [threads, 'https://www.threads.com/@new', blockedSeed]);
    await runner.tick();
    const rows = f.store.db.prepare('SELECT url,gone,depth FROM offer_frontier WHERE lane<>? ORDER BY url').all('public');
    expect(rows).toEqual([{ url: instagram, gone: 1, depth: 3 }, { url: threads, gone: 1, depth: 3 }]);
    expect(f.store.db.prepare('SELECT gone FROM offer_frontier WHERE url=?').get(momcalendar)).toEqual({ gone: 1 });
    expect(f.store.db.prepare('SELECT gone FROM offer_frontier WHERE url=?').get(blockedSeed)).toBeUndefined();
    expect(f.store.db.prepare("SELECT * FROM offer_work_counters WHERE source LIKE '%momcalendar.com'").all()).toEqual([]);
    const active = f.store.db.prepare('SELECT url FROM offer_frontier WHERE gone=0').all().map(row => row.url);
    expect(active).toContain(official);
    expect(active).toContain('https://09pangpang.com/search/r/' + encodeURIComponent('스토케 트립트랩'));
  } finally { f.close(); }
});

test('same-identity slash redirect uses the directory for relative links and retains the canonical source', async () => {
  const f = temporaryOfferStore(() => 0);
  try {
    const source = 'https://shop.example.com/catalog/child';
    const page = source + '/';
    const html = '<main><h1>트립트랩</h1><a href="seller" rel="seller">판매처</a></main>';
    const transport = vi.fn(async (url: string) => url.endsWith('/robots.txt') ? { finalUrl: url, status: 404 }
      : url === source
      ? { finalUrl: url, status: 301, headers: { location: page } }
      : { finalUrl: url, status: 200, headers: {}, body: html }) as unknown as OfferTransport;
    const reader = publicReader(f.store, parseOfferConfig(raw), transport);
    const result = await reader({ url: source, lane: 'public' }, undefined, url => url === source);
    expect(result).toMatchObject({ pageUrl: page, response: { finalUrl: source, status: 200 } });
    expect(vi.mocked(transport).mock.calls.map(([url]) => url)).toEqual(['https://shop.example.com/robots.txt', source, page]);
    expect(prepareProductRegions(html, source, result.pageUrl)[0]).toMatchObject({ source, sellers: [page + 'seller'] });
  } finally { f.close(); }
});

test('offer discovery accepts the common storefront doctype and bounded inline icons', () => {
  const source = 'https://shop.example.com/';
  const html = '<!DOCTYPE HTML PUBLIC "-//W3C//DTD HTML 4.01 Transitional//EN" "http://www.w3.org/TR/html4/loose.dtd">' +
    '<svg><path d="' + 'M0 0 '.repeat(4500) + '"/></svg><main><a href="/products">유아용품</a></main>';
  expect(discoveryLinks(html, source)).toMatchObject([{ destination: source + 'products' }]);
  expect(() => discoveryLinks(html.replace('loose.dtd', 'unexpected.dtd'), source)).toThrow('unsupported_xml');
});

test('overflow containers keep only the visible product and its purchase link', () => {
  const html = readFileSync('tests/fixtures/offers/hidden-and-recommendations.html', 'utf8');
  const source = 'https://09pangpang.com/post/933639';
  const url = 'https://shop.example.com/product/1';
  const items = prepareProductRegions(html, source);
  expect(items).toMatchObject([{ purchaseLinks: [url] }]);
  expect(items[0].text).not.toMatch(/추천|비공개|고객센터|사업자정보/);
  expect(discoveryLinks(html, source).map(link => link.destination)).toEqual([url]);
});

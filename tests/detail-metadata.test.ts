import { expect, test, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { DealCard, DealDetail } from '../app/deals/_components';
import { GET as rss } from '../app/rss.xml/route';
import { campaignDetail } from '../lib/deals';
import { generateMetadata as dealPage } from '../app/deals/[id]/page';
import { generateMetadata as modelPage } from '../app/models/[id]/page';
import { generateMetadata as sellerPage } from '../app/sellers/[handle]/page';
import { GET as sitemap } from '../app/sitemap.xml/route';
import { dealMetadata, modelMetadata, sellerMetadata } from '../lib/detail-metadata';
import { siteOrigin } from '../lib/public-xml';
import { legacy, migrate } from './helpers/deal-timestamps';
import { seedPublicPrice } from './helpers/public-deal-fixture';
import { memoryD1 } from './helpers/sqlite';

const context = vi.hoisted(() => ({ db: undefined as D1Database | undefined }));
vi.mock('../lib/db', async importOriginal => ({
  ...await importOriginal<typeof import('../lib/db')>(),
  environment: () => ({ DB: context.db }),
}));

const now = Date.parse('2026-10-21T00:00:00Z');
const deal = {
  id: 'a/b', title: '아기 의자 #특가', deal_price_krw: 123000,
  starts_at: '2026-10-20T00:00:00Z', ends_at: '2026-10-22T00:00:00Z',
};

test('detail titles, descriptions and social cards use only public data', () => {
  const model = { id: 'm&1', name: '아기 의자', official_price: 200000, verify_level: 'manual' };
  const metadata = modelMetadata(model);
  expect(metadata.title).toEqual({ absolute: '아기 의자 공구 가격·가격 기록 | 아가마중' });
  expect(metadata.description).toContain('알림');
  expect(metadata.description).not.toMatch(/200,000|진행 중/);
  expect(modelMetadata({ ...model, verify_level: 'page_body' }).description).toContain('200,000원');
  const seller = sellerMetadata({ seller: { id: 's', handle: 'shop&1', name: '대표자 홍길동' }, total: 0 });
  expect(seller.description).toContain('기록이 없어요');
  expect(JSON.stringify(modelMetadata({ ...model, name: '#대표자 홍길동' }))).not.toContain('홍길동');
  const active = dealMetadata(deal, now);
  expect(active.description).toContain('123,000원');
  for (const [result, path] of [[metadata, '/models/m%261'], [seller, '/sellers/shop%261'], [active, '/deals/a%2Fb']] as const) {
    const url = siteOrigin + path;
    expect(result.alternates?.canonical).toBe(url);
    expect(result.openGraph).toMatchObject({ url, locale: 'ko_KR', description: result.description });
    expect(result.twitter).toMatchObject({ card: 'summary', title: result.openGraph?.title, description: result.description });
    expect(JSON.stringify(result)).not.toMatch(/검수|게시|목록|사업자번호|대표자|홍길동|[#＃]/u);
  }
});

test('missing and inactive items reveal no details', () => {
  for (const result of [modelMetadata(null), sellerMetadata(null), dealMetadata(null, now),
    dealMetadata({ ...deal, source_ended: 1 }, now), dealMetadata({ ...deal, ends_at: null }, now),
    dealMetadata(deal, now - 2 * 86400000), dealMetadata(deal, now + 2 * 86400000)]) {
    expect(result.robots).toMatchObject({ index: false });
    expect(JSON.stringify(result)).not.toMatch(/아기 의자|123,000|a%2Fb/);
  }
});

test('sitemap and metadata use canonical public profiles and the detail page eligibility query', async () => {
  const memory = memoryD1();
  const db = context.db = memory.db;
  vi.spyOn(Date, 'now').mockReturnValue(now);
  try {
    await migrate(db);
    await db.prepare("UPDATE sellers SET handle='shop&1' WHERE id='seller-1'").run();
    await db.prepare(`INSERT INTO sellers (id,name,source_url,handle) VALUES
      ('alias','Alias','https://example.com/alias','alias'),
      ('ext-unresolved-shop','Unknown','https://example.com/unknown','unknown')`).run();
    await db.prepare("INSERT INTO seller_identity_redirects VALUES ('alias','seller-1')").run();
    await db.prepare("INSERT INTO models SELECT 'm/2',brand,name,category,importer,NULL,source_url,'unknown',verify_level,note FROM models WHERE id='model-1'").run();
    for (const id of ['live', 'hidden']) await legacy(db, id, deal.starts_at, deal.ends_at);
    await seedPublicPrice(db, 'live', 123000);
    await legacy(db, 'future', '2026-10-21T01:00:00Z', deal.ends_at);
    await seedPublicPrice(db, 'future', 123000);
    await legacy(db, 'finished', deal.starts_at, '2026-10-20T18:00:00Z');
    await seedPublicPrice(db, 'finished', 123000);
    const xml = await (await sitemap()).text();
    expect(xml).toContain('/deals/live');
    expect(xml).not.toMatch(/deals\/(future|finished)/);
    expect(xml).toContain(`<loc>${siteOrigin}/models/model-1</loc><lastmod>2026-10-20</lastmod>`);
    expect(xml).toContain(`<loc>${siteOrigin}/models/m%2F2</loc></url>`);
    expect(xml).toContain(`<loc>${siteOrigin}/sellers/shop%261</loc>`);
    expect(xml).not.toMatch(/sellers\/(alias|unknown|id-)|deals\/hidden/);
    expect((await sellerPage({ params: Promise.resolve({ handle: 'alias' }) })).alternates?.canonical)
      .toBe(siteOrigin + '/sellers/shop%261');
    const props = (id: string) => ({ params: Promise.resolve({ id }) });
    expect((await modelPage(props('model-1'))).description).toContain('Test model');
    expect((await dealPage(props('live'))).description).toContain('123,000원');
    expect(await dealPage(props('hidden'))).toEqual(dealMetadata(null, now));
  } finally {
    context.db = undefined;
    memory.close();
  }
});

test('the feed, card, detail, image alt and metadata share safe public names', async () => {
  const memory = memoryD1();
  const db = context.db = memory.db;
  vi.spyOn(Date, 'now').mockReturnValue(now);
  try {
    await migrate(db);
    await legacy(db, 'safe', deal.starts_at, deal.ends_at);
    await seedPublicPrice(db, 'safe', 123000);
    const title = '유아 의자 #한정 ＃할인';
    await db.prepare("UPDATE deals SET title=? WHERE id='safe'").bind(title).run();
    const row = await campaignDetail(db, 'safe', now);
    expect(row?.title).toBe('유아 의자');
    const unsafe = { ...row!, title, seller_name: '대표자 홍길동 123-45-67890', model_name: '검수 게시 목록 #특가' };
    const html = [await (await rss()).text(), JSON.stringify(dealMetadata(unsafe, now)),
      ...[DealCard, DealDetail].map(component => renderToStaticMarkup(createElement(component, { deal: unsafe, nowMs: now })))];
    for (const output of html) {
      expect(output).toContain('유아 의자');
      expect(output).not.toMatch(/검수|게시|목록|대표자|홍길동|123-45-67890|한정|＃할인|#특가/u);
    }
  } finally {
    context.db = undefined;
    memory.close();
  }
});

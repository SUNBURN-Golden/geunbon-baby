import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test, vi } from 'vitest';
import InfluencersPage, { metadata } from '../app/influencers/page';
import InfluencerDetailPage, { generateMetadata } from '../app/influencers/[handle]/page';
import { discountText, noInfluencerDeals } from '../app/influencers/_components';
import { GET as sitemap } from '../app/sitemap.xml/route';
import publicData from '../data/influencer-tiers.json';
import { activeDealsForInstagram } from '../lib/deals';
import { followerBand, followersFootnote, influencerBands, influencerHref, influencers } from '../lib/influencers';
import { assertPublicInfluencers, buildPublicInfluencers } from '../scripts/sync-influencers.mjs';
import { legacy, migrate } from './helpers/deal-timestamps';
import { seedPublicPrice } from './helpers/public-deal-fixture';
import { memoryD1 } from './helpers/sqlite';

const context = vi.hoisted(() => ({ db: undefined as D1Database | undefined }));
vi.mock('../lib/db', async importOriginal => ({
  ...await importOriginal<typeof import('../lib/db')>(),
  environment: () => ({ DB: context.db }),
}));
vi.mock('next/navigation', () => ({ notFound: () => { throw new Error('NEXT_NOT_FOUND'); } }));

const forbidden = /검수|게시|목록|사업자\s*(?:등록|번호)|대표자/u;
const pageProps = (handle: string) => ({ params: Promise.resolve({ handle }) });

test('follower counts go in descending bands and missing counts go last', () => {
  expect([1_000_000, 999_999, 500_000, 499_999, 300_000, 299_999, 200_000, 199_999, 150_000, 149_999,
    100_000, 99_999, 70_000, 69_999, 50_000, 49_999, 30_000, 29_999, 20_000, 19_999, 10_000, 9_999, 0, null]
    .map(count => followerBand(count).label)).toEqual([
    '100만+', '50만+', '50만+', '30만+', '30만+', '20만+', '20만+', '15만+', '15만+', '10만+',
    '10만+', '7만+', '7만+', '5만+', '5만+', '3만+', '3만+', '2만+', '2만+', '1만+', '1만+', '1만 미만', '1만 미만', '구간만 확인',
  ]);

  const bands = influencerBands(influencers);
  expect(bands.length).toBeGreaterThan(5);
  expect(bands.flatMap(band => band.accounts.map(account => account.handle)).sort())
    .toEqual(influencers.map(account => account.handle).sort());
  expect(bands.at(-1)?.accounts.every(account => account.followers === null)).toBe(true);
});

test('the public snapshot and regenerated data exclude private fields and text', () => {
  expect(() => assertPublicInfluencers(publicData)).not.toThrow();
  expect(JSON.stringify(publicData)).not.toMatch(/business|company_name|대표자|사업자|[#＃]/u);

  const input = {
    tiers: [{ tier: 2, key: 'large', label: '대형', note: '내부 전용' }],
    accounts: [{
      handle: '@Example_Parent',
      display_name: '육아맘 #육아',
      tier: 2,
      followers: 40_000,
      followers_label: '약 4만',
      follower_source: '공구팡팡 인스타 공개 게시',
      follower_date: '2026-12-01',
      ig_crawl_followers: 123_000,
      ig_crawl_date: '2026-12-04',
      categories: ['유모차 #나들이', '비공개상점', '사업자번호 123-45-67890'],
      gonggu_verified: true,
      public_description: '대표자 홍길동',
      business: { business_reg_no: '123-45-67890', company_name: '비공개상점', representative_name: '홍길동' },
      sources: ['숨겨진 출처'],
    }],
  };
  expect(buildPublicInfluencers(input)).toEqual({
    tiers: [{ tier: 2, key: 'large', label: '대형' }],
    accounts: [{
      handle: 'example_parent',
      display_name: '육아맘',
      tier: 2,
      followers: 123_000,
      followers_label: '약 12.3만',
      follower_source: 'Instagram',
      follower_date: '2026-12-04',
      categories: ['유모차'],
      gonggu_verified: true,
      public_description: '',
    }],
  });
  const [account] = input.accounts;
  const fallback = buildPublicInfluencers({ ...input, accounts: [{ ...account, ig_crawl_date: '2026-02-30' }] });
  expect(fallback.accounts[0]).toMatchObject({ followers: 40_000, follower_source: '공구팡팡', follower_date: '2026-12-01' });
  expect(() => assertPublicInfluencers({ ...publicData, business: {} })).toThrow('Unexpected fields');
});

test('the rendered pyramid links to every profile and public metadata avoids forbidden copy', async () => {
  const html = renderToStaticMarkup(createElement(InfluencersPage));
  expect(html).toContain('<h1>육아용품 인플루언서 계급도</h1>');
  expect(html).toContain('팔로워 약 12.3만 · <time dateTime="2026-12-04">12/4</time> 기준');
  expect(html).toContain(followersFootnote);
  expect(html).not.toMatch(forbidden);
  expect(JSON.stringify(metadata)).not.toMatch(forbidden);
  for (const { handle } of influencers) {
    expect(html).toContain(`href="${influencerHref(handle)}"`);
    expect(JSON.stringify(await generateMetadata(pageProps(handle)))).not.toMatch(forbidden);
  }
});

test('live deals join via Instagram ownership, with friendly empty results and linkable profiles', async () => {
  const memory = memoryD1();
  context.db = memory.db;
  const now = Date.parse('2026-12-04T03:00:00Z');
  vi.spyOn(Date, 'now').mockReturnValue(now);
  const start = '2026-12-01T00:00:00Z';
  const end = '2026-12-05T00:00:00Z';
  try {
    await migrate(memory.db);
    await memory.db.prepare(`INSERT INTO sellers (id,name,source_url,handle) VALUES
      ('seller-alias','Alias','https://example.com/alias','alias'),
      ('seller-threads','Threads','https://www.threads.com/@oxo._.dduddu','oxo._.dduddu')`).run();
    await memory.db.prepare("INSERT INTO seller_identity_redirects VALUES ('seller-alias','seller-1')").run();
    await memory.db.prepare(`INSERT INTO seller_identity_aliases VALUES
      ('instagram','@OXO._.DDUDDU','seller-alias','https://www.instagram.com/oxo._.dduddu/','fixture'),
      ('threads','oxo._.dduddu','seller-threads','https://www.threads.com/@oxo._.dduddu','fixture')`).run();
    await memory.db.prepare("INSERT INTO seller_accounts VALUES ('@MAYBE_YEON','seller-1',?)").bind(start).run();

    await legacy(memory.db, 'live', start, end);
    await memory.db.prepare("UPDATE deals SET title='아기 의자 #공구' WHERE id='live'").run();
    await legacy(memory.db, 'ended', start, '2026-12-03T00:00:00Z');
    await legacy(memory.db, 'future', '2026-12-04T06:00:00Z', end);
    await legacy(memory.db, 'unverified', start, end);
    await legacy(memory.db, 'threads', start, end);
    await memory.db.prepare("UPDATE deals SET seller_id='seller-threads' WHERE id='threads'").run();
    for (const id of ['live', 'ended', 'future', 'threads']) await seedPublicPrice(memory.db, id, 320_000, 400_000);

    const deals = await activeDealsForInstagram(memory.db, ' @OXO._.DDUDDU ', now);
    expect(deals.map(deal => deal.id)).toEqual(['live']);
    expect((await activeDealsForInstagram(memory.db, 'maybe_yeon', now)).map(deal => deal.id)).toEqual(['live']);
    const page = renderToStaticMarkup(await InfluencerDetailPage(pageProps('oxo._.dduddu')));
    expect(page).toContain('href="https://www.instagram.com/oxo._.dduddu/"');
    expect(page).toContain('출처 모아공구');
    expect(page).toContain('아기 의자</h3>');
    expect(page).toContain('320,000원');
    expect(page).toContain('400,000원');
    expect(page).toContain('정가보다 20% 싸요');
    expect(page).toContain('2026.12.01 09:00</time> ~ <time');
    expect(page).toContain('2026.12.05 09:00</time>');
    expect(page).toContain('href="https://www.instagram.com/p/live/" target="_blank" rel="nofollow noopener"');
    expect(page).not.toMatch(forbidden);
    expect(page).not.toContain('#공구');

    const empty = renderToStaticMarkup(await InfluencerDetailPage(pageProps('diaryrang')));
    expect(empty).toContain(noInfluencerDeals);
    expect(empty).not.toMatch(forbidden);
    const unconfirmed = renderToStaticMarkup(await InfluencerDetailPage(pageProps('maybe_yeon')));
    expect(unconfirmed).toContain('지금 연결된 상품이 없어요.');
    expect(unconfirmed).not.toMatch(/공구|공동구매|아기 의자/u);
    await expect(InfluencerDetailPage(pageProps('unknown'))).rejects.toThrow('NEXT_NOT_FOUND');

    const xml = await (await sitemap()).text();
    expect(xml).toContain('<loc>https://agamajoong.soulbound.co.kr/influencers</loc>');
    expect(xml).toContain('<loc>https://agamajoong.soulbound.co.kr/influencers/oxo._.dduddu</loc>');

    expect(await activeDealsForInstagram(memory.db, 'oxo._.dduddu', now + 86_400_001)).toEqual([]);
  } finally {
    context.db = undefined;
    memory.close();
  }
});

test('discount text uses the comparable regular price', () => {
  expect(discountText(30_000, 40_000)).toBe('정가보다 25% 싸요');
  expect(discountText(34_444, 40_000)).toBe('정가보다 13.9% 싸요');
  expect(discountText(39_999, 40_000)).toBe('정가보다 0.1% 미만 저렴해요');
  expect(discountText(40_000, 40_000)).toBeNull();
  expect(discountText(45_000, 40_000)).toBeNull();
});

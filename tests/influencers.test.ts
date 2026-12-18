import { readFileSync } from 'node:fs';
import Link from 'next/link';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test, vi } from 'vitest';
import InfluencersPage, { metadata } from '../app/influencers/page';
import InfluencerDetailPage, { generateMetadata } from '../app/influencers/[handle]/page';
import { InfluencerChip, InfluencerDeals, discountText, noInfluencerDeals } from '../app/influencers/_components';
import { NavLinks } from '../app/nav';
import { GET as sitemap } from '../app/sitemap.xml/route';
import publicData from '../data/influencer-tiers.json';
import styles from '../app/influencers/influencers.module.css';
import { dealsCopy } from '../lib/deals-copy';
import { activeDealsForInstagram, type InfluencerDeal } from '../lib/deals';
import {
  followersLabel, influencerBandLabels, influencerInstagramLabel, influencerProfileLabel,
  influencersBackLabel, influencersDescription, influencersNavLabel, influencersTitle,
} from '../lib/influencer-labels';
import {
  compactFollowers, followerBand, influencerBands, influencerHref,
  influencers, influencerShortName, influencersTitle as compatibilityTitle, tierBandKey,
} from '../lib/influencers';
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

// Unicode escapes keep the retired wording out of source text as well as public copy.
const legacyNaming = /\uacc4\uae09/u;
const forbidden = /검수|게시|목록|\uacc4\uae09|사업자|대표자/u;
const pageProps = (handle: string) => ({ params: Promise.resolve({ handle }) });

const decodeText = (markup: string) => markup.replace(/&#(?:x([a-f0-9]+)|([0-9]+));/giu, (_, hex, decimal) =>
  String.fromCodePoint(parseInt(hex ?? decimal, hex ? 16 : 10)))
  .replace(/&quot;/gu, '"').replace(/&amp;/gu, '&').replace(/&lt;/gu, '<').replace(/&gt;/gu, '>');
const markupText = (markup: string) => decodeText(markup.replace(/<[^>]*>/gu, ''))
  .replace(/\s+/gu, ' ').trim();
const visibleText = (markup: string) => markupText(markup.replace(
  new RegExp('<(h2|p|dt|span)\\b[^>]*\\bclass="' + styles.srOnly + '"[^>]*>[\\s\\S]*?<\\/\\1>', 'gu'), ' ',
));

function expectPublicCopy(html: string) {
  expect(html).not.toMatch(forbidden);
  const labels = [...html.matchAll(/(?:aria-label|alt|title)="([^"]*)"/gu)].map(match => match[1]).join(' ');
  const accessible = markupText(html.replace(/></gu, '> <')) + ' ' + decodeText(labels);
  expect(accessible).not.toMatch(forbidden);
  expect(accessible).not.toMatch(/[#＃]|인공지능|\bAI\b/iu);
}

// Link names come from their contents: visible text stays in order and hidden context only adds words.
function expectLinkName(html: string, href: string, visible: string, accessible: string) {
  const links = [...html.matchAll(/<a\b[^>]*>[\s\S]*?<\/a>/gu)]
    .map(match => match[0]).filter(link => link.includes(`href="${href}"`));
  expect(links).toHaveLength(1);
  const link = links[0];
  expect(link).not.toContain('aria-label=');
  const contents = link.replace(/<span[^>]*aria-hidden="true"[^>]*>[\s\S]*?<\/span>/gu, '');
  expect(visibleText(contents)).toBe(visible);
  expect(markupText(contents)).toBe(accessible);
  return link;
}

test('follower counts go in descending bands and missing counts go last', () => {
  expect([1_000_000, 999_999, 500_000, 499_999, 300_000, 299_999, 200_000, 199_999, 150_000, 149_999,
    100_000, 99_999, 70_000, 69_999, 50_000, 49_999, 30_000, 29_999, 20_000, 19_999, 10_000, 9_999, 0, null]
    .map(count => followerBand(count).label)).toEqual([
    '100만+', '50만+', '50만+', '30만+', '30만+', '20만+', '20만+', '15만+', '15만+', '10만+',
    '10만+', '7만+', '7만+', '5만+', '5만+', '3만+', '3만+', '2만+', '2만+', '1만+', '1만+', '1만 미만', '1만 미만', '구간만 확인',
  ]);

  const bands = influencerBands(influencers);
  expect(bands).toHaveLength(13);
  expect(bands.flatMap(band => band.accounts.map(account => account.handle)).sort())
    .toEqual(influencers.map(account => account.handle).sort());
  expect(bands.at(-1)?.accounts.every(account => account.followers === null)).toBe(true);
});

test('the public snapshot and regenerated data exclude private fields and text', () => {
  expect(() => assertPublicInfluencers(publicData)).not.toThrow();
  expect(JSON.stringify(publicData)).not.toMatch(/business|company_name|대표자|사업자|[#＃]/u);

  const input = {
    tiers: [{ tier: 2, key: 'large', label: '샘플', note: '내부 전용' }],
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
    tiers: [{ tier: 2, key: 'large', label: '샘플' }],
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
  expect(html).toContain(`<h1>${influencersTitle}</h1>`);
  expect(compatibilityTitle).toBe(influencersTitle);
  expect(Object.keys(influencerBandLabels)).toHaveLength(13);
  const visible = visibleText(html);
  for (const band of influencerBands(influencers)) {
    const { label, name } = influencerBandLabels[String(band.minimum ?? 'range')];
    expect(band).toMatchObject({ label, name });
    expect(visible).not.toContain(label);
    if (name) expect(visible).not.toContain(name);
    if (!band.accounts.length) continue;
    const id = `followers-${band.minimum ?? 'range'}`;
    const heading = band.minimum === null ? label : `${followersLabel} ${label}`;
    expect(html).toContain(`<section aria-labelledby="${id}"`);
    expect(html).toContain(`<h2 id="${id}" class="${styles.srOnly}">${name ? `${heading} ${name}` : heading}</h2>`);
  }
  expectLinkName(html, influencerHref('oxo._.dduddu'), '주원맘 12.3만 @oxo._.dduddu', '주원맘 팔로워 12.3만 @oxo._.dduddu');
  expectLinkName(html, influencerHref('lovemomo0209'), '러브모모 66.5만 @lovemomo0209', '러브모모 팔로워 66.5만 @lovemomo0209');
  expect(html).toContain('>12.3만</span>');
  expect(html).not.toMatch(/<time|<img|aria-hidden="true"|약 |2,331,200|\(ok myeongji\)/u);
  expect(visible).not.toMatch(/4명|궁금한 얼굴을 눌러 봐요\.|팔로워 수는 확인한 날 기준이에요\.|구매하기|광고|[#＃]|인공지능|\bAI\b/iu);
  expect(visible).not.toContain('구간만');
  expect(visible.replace(/\s/gu, '').length).toBeLessThanOrEqual(1100);
  expect((html.match(/<a /gu) ?? []).length).toBe(60);
  expect((html.match(/<section /gu) ?? []).length).toBe(influencerBands(influencers).filter(band => band.accounts.length).length);
  expectPublicCopy(html);
  expect(metadata).toMatchObject({
    title: influencersTitle, description: influencersDescription,
    openGraph: { title: influencersTitle, description: influencersDescription },
    twitter: { title: influencersTitle, description: influencersDescription },
  });
  expectPublicCopy(JSON.stringify(metadata));
  for (const account of influencers) {
    const name = influencerShortName(account);
    const handle = `@${account.handle}`;
    const nameIsHandle = [account.handle.toLowerCase(), handle.toLowerCase()].includes(name.toLowerCase());
    const chipName = nameIsHandle ? handle : name;
    const followers = account.followers === null ? null : compactFollowers(account);
    const handleSuffix = nameIsHandle ? '' : ` ${handle}`;
    const href = influencerHref(account.handle);
    const link = InfluencerChip({ account });
    expect(link.type).toBe(Link);
    expect(link.props.href).toBe(href);
    expect(link.props.prefetch).toBe(false);
    expect(link.props.title).toBe(chipName);
    const anchor = expectLinkName(html, href,
      `${chipName}${followers === null ? '' : ` ${followers}`}${handleSuffix}`,
      `${chipName}${followers === null ? '' : ` ${followersLabel} ${followers}`}${handleSuffix}`);
    expect(html).toContain(`<li>${anchor}</li>`);
    const detailMetadata = await generateMetadata(pageProps(account.handle));
    const title = `${name} · ${influencersTitle}`;
    expect(detailMetadata).toMatchObject({ title, openGraph: { title }, twitter: { title } });
    expectPublicCopy(JSON.stringify(detailMetadata));
  }
});

test('pages, navigation, sitemap and metadata exclude the retired naming', async () => {
  const memory = memoryD1();
  context.db = memory.db;
  try {
    await migrate(memory.db);
    const html = renderToStaticMarkup(createElement(InfluencersPage));
    const nav = renderToStaticMarkup(createElement(NavLinks, { activeHref: '/influencers' }));
    expect(nav).toMatch(new RegExp(`href="/influencers"[^>]*>[\\s\\S]*?<span>${influencersNavLabel}</span>`, 'u'));
    expectPublicCopy(nav);
    for (const output of [html, nav, JSON.stringify(metadata), await (await sitemap()).text()]) {
      expect(output).not.toMatch(legacyNaming);
    }
    // Cover connected, unconfirmed and unknown-follower profiles, including every metadata surface.
    for (const handle of ['oxo._.dduddu', 'maybe_yeon', 'diaryrang', 'lovemomo0209']) {
      const profile = renderToStaticMarkup(await InfluencerDetailPage(pageProps(handle)));
      const detailMetadata = await generateMetadata(pageProps(handle));
      const account = influencers.find(account => account.handle === handle)!;
      const title = `${influencerShortName(account)} · ${influencersTitle}`;
      expect(profile).toMatch(new RegExp(`<a(?=[^>]*href="/influencers")(?=[^>]*aria-label="${influencersBackLabel}")[^>]*><span aria-hidden="true">←</span></a>`, 'u'));
      expect(detailMetadata).toMatchObject({ title, openGraph: { title }, twitter: { title } });
      expect(profile).not.toMatch(legacyNaming);
      expect(JSON.stringify(detailMetadata)).not.toMatch(legacyNaming);
      expect(profile).toContain(`href="https://www.instagram.com/${handle}/" target="_blank" rel="noopener" aria-label="${influencerInstagramLabel}"><svg aria-hidden="true"`);
      expect(visibleText(profile)).not.toContain(`@${handle}`);
      expect(profile).not.toMatch(/출처|기준|Adit Lens|모아공구|\(ok myeongji\)/u);
      expect(visibleText(profile)).not.toContain(followersLabel);
      expect(profile).toContain(`<span class="${styles.srOnly}">${followersLabel} </span>`);
      expectPublicCopy(profile);
    }
    expect(renderToStaticMarkup(await InfluencerDetailPage(pageProps('lovemomo0209')))).toContain('<h1>러브모모</h1>');
    expect(influencerProfileLabel('샘플', '12.3만')).toBe(`샘플, ${followersLabel} 12.3만`);
  } finally {
    context.db = undefined;
    memory.close();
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
    expect(page).not.toMatch(/출처|기준|Adit Lens|모아공구/u);
    expect(page).toContain(`<h2 id="influencer-deals" class="${styles.srOnly}">진행 중인 공동구매</h2>`);
    expect(page).toContain('아기 의자</h3>');
    expect(page).toContain('320,000원');
    expect(page).toContain('400,000원');
    // Public queries normalize ISO timestamps; preserve those instants and full KST information for assistive tech.
    expect(page).toContain(`<p class="${styles.srOnly}"><time dateTime="${new Date(start).toISOString()}">2026.12.01 09:00, 한국 시간</time> ~ `
      + `<time dateTime="${new Date(end).toISOString()}">2026.12.05 09:00, 한국 시간</time></p>`);
    expect(visibleText(page)).not.toMatch(/진행 중인 공동구매|공구가|정가|싸요/u);
    expect(visibleText(page)).toContain('2026.12.01 ~ 2026.12.05');
    expect(page).toContain('<h1>주원맘</h1>');
    expect(page).toContain(`<dt class="${styles.srOnly}">공구가</dt><dd class="${styles.offerPrice}">320,000원</dd>`);
    expect(page).toContain(`<dt class="${styles.srOnly}">정가</dt><dd><s>400,000원</s></dd>`);
    expect(page).toContain(`<span class="${styles.srOnly}">정가보다 20% 싸요</span><strong aria-hidden="true">20%</strong>`);
    expect(page.match(/정가보다 20% 싸요/gu)).toHaveLength(1);
    expectLinkName(page, 'https://www.instagram.com/p/live/', '구매하기', '구매하기 · 아기 의자, 새 창에서 열려요');
    expect(page).toContain(`<small>${dealsCopy.ad}</small>`);
    expect(page).toContain('href="https://www.instagram.com/p/live/" target="_blank" rel="nofollow noopener"');
    expectPublicCopy(page);
    expect(page).not.toContain('#공구');

    for (const account of influencers) {
      const profile = renderToStaticMarkup(await InfluencerDetailPage(pageProps(account.handle)));
      const heading = profile.match(/<h1>(.*?)<\/h1>/u)?.[1];
      expect(heading).toBe(influencerShortName(account));
      expect(heading).not.toMatch(/\([^()]*\p{Script=Latin}[^()]*\)$/u);
      expect(profile).toContain(`data-band="${tierBandKey(account)}"`);
      expectPublicCopy(profile);
      expect(visibleText(profile)).not.toMatch(/팔로워|출처|기준|Adit Lens|모아공구/u);
    }
    const empty = renderToStaticMarkup(await InfluencerDetailPage(pageProps('diaryrang')));
    expect(visibleText(empty)).toContain(noInfluencerDeals);
    expect(empty).toContain('data-uncounted="true">구간만</strong>');
    expectPublicCopy(empty);
    const unconfirmed = renderToStaticMarkup(await InfluencerDetailPage(pageProps('maybe_yeon')));
    expect(visibleText(unconfirmed)).toContain('지금 연결된 상품이 없어요.');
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

const presentationDeal: InfluencerDeal = {
  id: 'presentation', title: '아기 의자', source_url: 'https://example.com/buy',
  deal_price_krw: 30_000, list_price_krw: 40_000,
  starts_at: '2026-12-01T00:00:00Z', ends_at: '2026-12-05T00:00:00Z',
};
const renderDeal = (overrides: Partial<InfluencerDeal> = {}) => renderToStaticMarkup(createElement(InfluencerDeals, {
  deals: [{ ...presentationDeal, ...overrides }],
}));

test.each(['유모차 계급도', 'AI가 추천하는 아기 의자', '인공지능 아기 의자', 'ai 생성 아기 의자', '사업자 아기 의자', 'ＡＩ 수면등', 'AI_추천 아기 의자'])(
  'deal title %s uses safe copy in the heading and purchase label', title => {
    const html = renderDeal({ title });
    expect(html).toContain('<h3>육아용품</h3>');
    expectLinkName(html, presentationDeal.source_url, '구매하기', '구매하기 · 육아용품, 새 창에서 열려요');
    expectPublicCopy(html);
  },
);

test.each([
  ['아기 의자', '아기 의자'], ['Baby chair', 'Baby chair'], ['Air 유모차', 'Air 유모차'],
  ['아기 의자 (Agi Uija)', '아기 의자'],
])(
  'deal title %s remains intact in the heading and purchase label', (title, visible) => {
    const html = renderDeal({ title });
    expect(html).toContain(`<h3>${visible}</h3>`);
    expectLinkName(html, presentationDeal.source_url, '구매하기', `구매하기 · ${visible}, 새 창에서 열려요`);
    expectPublicCopy(html);
  },
);

test('display names prefer short names and remove trailing romanizations', () => {
  const sample = influencers[0];
  const eunwoo = influencers.find(account => account.handle === 'maybe_yeon')!;
  expect(influencerShortName(eunwoo)).toBe('유은우');
  const lovemomo = influencers.find(account => account.handle === 'lovemomo0209')!;
  expect(influencerShortName(lovemomo)).toBe('러브모모');
  for (const [display_name, expected] of [
    ['러브모모 (ok myeongji)', '러브모모'], ['하봄(HABOM) ', '하봄'], ['한나 (Hànna)', '한나'],
    ['강윤맘 (권예진)', '강윤맘 (권예진)'], ['이름 (Name)·가족', '이름 (Name)·가족'],
    ['English 이름', 'English 이름'], ['', '@example'], ['(example)', '@example'],
    ['(표기명 미확인)', '@example'], ['이름 (표기명 미확인)', '@example'],
    ['사업자 육아맘', '@example'], ['AI_추천맘', '@example'],
  ]) expect(influencerShortName({ ...sample, handle: 'example', display_name })).toBe(expected);
  expect(influencerShortName(influencers.find(account => account.handle === 'jaejunkang')!)).toBe('@jaejunkang');
  expect(compactFollowers({ ...sample, followers: 950_000, followers_label: '약 95.0만' })).toBe('95.0만');
  expect(compactFollowers({ ...sample, followers: null })).toBe('구간만');
});

test.each(['(표기명 미확인)', 'JaeJunKang', '@JaeJunKang'])('a chip shows the handle once for the name %s', display_name => {
  const account = { ...influencers.find(account => account.handle === 'jaejunkang')!, display_name };
  const href = influencerHref(account.handle);
  expectLinkName(renderToStaticMarkup(createElement(InfluencerChip, { account })),
    href, '@jaejunkang 26.3만', '@jaejunkang 팔로워 26.3만');
  expectLinkName(renderToStaticMarkup(createElement(InfluencerChip, { account: { ...account, followers: null } })),
    href, '@jaejunkang', '@jaejunkang');
});

test('unconfirmed profiles render without a database connection', async () => {
  // An unconfirmed profile must not need a database connection at all.
  for (const account of influencers.filter(account => account.tier === 1 && !account.gonggu_verified)) {
    const profile = renderToStaticMarkup(await InfluencerDetailPage(pageProps(account.handle)));
    expect(profile).toContain(`<h1>${influencerShortName(account)}</h1>`);
    expect(profile).toContain(`data-band="${tierBandKey(account)}"`);
    expect(profile).not.toContain('id="influencer-deals"');
  }
});

test('deal presentation keeps discounts accessible once, including fractional and missing discounts', () => {
  const fractional = renderDeal({ deal_price_krw: 39_999 });
  expect(fractional.match(/정가보다 0.1% 미만 저렴해요/gu)).toHaveLength(1);
  expect(fractional).toContain(`<span class="${styles.srOnly}">정가보다 0.1% 미만 저렴해요</span><strong aria-hidden="true">0.1% 미만</strong>`);
  expect(visibleText(fractional)).not.toContain('저렴해요');
  for (const deal_price_krw of [40_000, 45_000]) {
    const html = renderDeal({ deal_price_krw });
    expect(html).not.toMatch(/정가보다|싸요|저렴해요/u);
    expectLinkName(html, presentationDeal.source_url, '구매하기', '구매하기 · 아기 의자, 새 창에서 열려요');
  }
  expect(renderDeal({ title: '대표자 홍길동 #공구' })).not.toMatch(forbidden);
  expect(renderDeal({ title: '' })).toContain('<h3>육아용품</h3>');
});

test('screen-reader periods use KST, retain both instants, and disambiguate cross-year dates', () => {
  const midnight = renderDeal({ starts_at: '2026-12-01T15:00:00Z' });
  expect(midnight).toContain(`<p class="${styles.srOnly}"><time dateTime="2026-12-01T15:00:00Z">2026.12.02 00:00, 한국 시간</time>`);
  const crossYear = renderDeal({ starts_at: '2026-12-31T14:00:00Z', ends_at: '2026-12-31T15:00:00Z' });
  expect(crossYear).toContain(`<p class="${styles.srOnly}"><time dateTime="2026-12-31T14:00:00Z">2026.12.31 23:00, 한국 시간</time> ~ `
    + '<time dateTime="2026-12-31T15:00:00Z">2027.01.01 00:00, 한국 시간</time></p>');
  const missing = renderDeal({ starts_at: null });
  expect(missing).toContain(`<p class="${styles.srOnly}">시작일 미확인 ~ <time dateTime="2026-12-05T00:00:00Z">2026.12.05 09:00, 한국 시간</time></p>`);
  for (const [html, period] of [
    [midnight, '2026.12.02 ~ 2026.12.05'],
    [crossYear, '2026.12.31 ~ 2027.01.01'],
    [missing, '~ 2026.12.05'],
  ]) {
    expect(html).toContain(`<p class="${styles.period}" aria-hidden="true">${period}</p>`);
    expect(visibleText(html.replace(/></gu, '> <'))).toBe(`아기 의자 25% 30,000원 40,000원 ${period} 구매하기 ${dealsCopy.ad}`);
  }
});

test('all thirteen bands have stable distinct colors with AA contrast in both schemes', () => {
  const css = readFileSync(new URL('../app/influencers/influencers.module.css', import.meta.url), 'utf8');
  const globals = readFileSync(new URL('../app/globals.css', import.meta.url), 'utf8');
  const token = (name: string, source = css) => {
    const hex = source.match(new RegExp(`${name}: #([a-f0-9]+);`, 'u'))?.[1];
    if (!hex) throw new Error(`Missing ${name}`);
    return (hex.length === 3 ? [...hex].map(char => char + char).join('') : hex).match(/../gu)!.map(byte => parseInt(byte, 16));
  };
  const luminance = (rgb: number[]) => rgb.map(byte => {
    const value = byte / 255;
    return value <= .04045 ? value / 12.92 : ((value + .055) / 1.055) ** 2.4;
  }).reduce((sum, value, index) => sum + value * [.2126, .7152, .0722][index], 0);
  const contrast = (a: number[], b: number[]) => {
    const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x);
    return (light + .05) / (dark + .05);
  };
  const bands = [
    [1_000_000, 'clay'], [500_000, 'terracotta'], [300_000, 'ochre'], [200_000, 'olive'],
    [150_000, 'moss'], [100_000, 'sage'], [70_000, 'forest'], [50_000, 'teal'],
    [30_000, 'petrol'], [20_000, 'slate'], [10_000, 'steel'], [0, 'rust'], [null, 'stone'],
  ] as const;
  const weights = (name: string) => [...css.matchAll(new RegExp(name + ': (\\d+)%;', 'gu'))]
    .map(match => Number(match[1]) / 100);
  const bandWeights = weights('--tier-tint-weight');
  const chipWeights = weights('--chip-tint-weight');
  expect(bandWeights).toHaveLength(2);
  expect(chipWeights).toHaveLength(2);
  expect(css).toContain('background: color-mix(in srgb, var(--tier-fill) var(--chip-tint-weight), var(--bg));');
  expect(css).toMatch(/\.followers, \.handle \{[^}]*color: var\(--text\);/u);
  const bandColors = { light: new Set<string>(), dark: new Set<string>() };
  for (const [followers, key] of bands) {
    const account = { ...influencers[0], followers };
    const minimum = followers ?? 'range';
    expect(tierBandKey(account)).toBe(String(minimum));
    expect(css).toContain(`[data-band="${minimum}"] { --tier-fill: var(--tier-${key}); }`);
    expect(css).toContain(`--tier-${key}: var(--dark-tier-${key});`);
    expect(InfluencerChip({ account }).props['data-band']).toBe(String(minimum));
    for (const [index, scheme] of (['light', 'dark'] as const).entries()) {
      const prefix = scheme === 'dark' ? '--dark-' : '--';
      const fill = token(`${prefix}tier-${key}`);
      const bg = token(`${prefix}bg`, globals);
      const text = token(`${prefix}text`, globals);
      const muted = token(`${prefix}muted`, globals);
      const tint = (weight: number) => bg.map((value, channel) => value * (1 - weight) + fill[channel] * weight);
      const bandTint = tint(bandWeights[index]);
      const chipTint = tint(chipWeights[index]);
      expect(contrast(chipTint, text), `${key} chip name, count and handle in ${scheme}`).toBeGreaterThanOrEqual(7);
      expect(contrast(bandTint, muted), `${key} band tint in ${scheme}`).toBeGreaterThanOrEqual(4.5);
      expect(contrast(bandTint, fill), `${key} chip border in ${scheme}`).toBeGreaterThanOrEqual(3);
      bandColors[scheme].add(bandTint.map(Math.round).join(','));
    }
  }
  expect(bandColors.light.size).toBe(13);
  expect(bandColors.dark.size).toBe(13);
});

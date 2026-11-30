import { seedPublicPrice } from './helpers/public-deal-fixture';
import { migrationStatements } from './helpers/migrations';
import { readdir, readFile } from 'node:fs/promises';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, beforeAll, beforeEach, expect, test, vi } from 'vitest';
import Home from '../app/page';
import Layout, { metadata } from '../app/layout';
import Models from '../app/models/page';
import Detail from '../app/models/[id]/page';
import Calendar from '../app/calendar/page';
import DealsPage from '../app/deals/page';
import Nav, { NavLinks } from '../app/nav';
import { usePathname } from 'next/navigation';
import { siteCopy } from '../lib/site-copy';
import { dealsCopy } from '../lib/deals-copy';
import { memoryD1 } from './helpers/sqlite';

const context = vi.hoisted(() => ({ db: undefined as D1Database | undefined }));
vi.mock('../lib/db', async importOriginal => ({
  ...await importOriginal<typeof import('../lib/db')>(),
  environment: () => ({ DB: context.db }),
}));
vi.mock('next/navigation', () => ({
  notFound: () => { throw new Error('NEXT_NOT_FOUND'); },
  usePathname: vi.fn(() => '/models'),
  useSearchParams: () => new URLSearchParams(),
}));
const memory = memoryD1();
const note = 'Other retailer 123,456 KRW; overseas 234,567 KRW; used 98,765 KRW';
beforeAll(async () => {
  context.db = memory.db;
  const dir = new URL('../migrations/', import.meta.url);
  for (const file of (await readdir(dir)).filter(f => f.endsWith('.sql')).sort()) {
    const schema = await readFile(new URL(file, dir), 'utf8');
    for (const sql of migrationStatements(schema)) await memory.db.prepare(sql).run();
  }
  await memory.db.prepare('INSERT INTO models VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .bind('model-1', 'Stokke', 'Example model', 'high_chair', 'Importer', 430000, 'https://example.com/model', '2026-10-18', 'page_body', note).run();
  await memory.db.prepare("INSERT INTO sellers (id, name, source_url) VALUES ('seller-1', 'Seller', 'https://example.com/seller')").run();
  await memory.db.prepare("INSERT INTO ingested_items (id, source_url, account, text, kind, captured_at) VALUES ('deal-1', 'https://example.com/deal', 'example', 'Example', 'post', '2026-10-20')").run();
  await memory.db.prepare("INSERT INTO deals (id, model_id, seller_id, title, price, source_url, verify_level, checked, starts_at, ends_at) VALUES ('deal-1', 'model-1', 'seller-1', 'Example deal', 390000, 'https://example.com/deal', 'manual', '2026-10-20', '2026-10-21T00:00:00Z', '2026-10-22T00:00:00Z')").run();
  await seedPublicPrice(memory.db, 'deal-1', 390000);
});
beforeEach(() => { vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-10-21T03:00:00Z')); });
afterAll(() => { vi.restoreAllMocks(); memory.close(); });

test('model list, detail and calendar show only supported prices with explicit labels', async () => {
  const list = renderToStaticMarkup(await Models({ searchParams: Promise.resolve({}) }));
  const detail = renderToStaticMarkup(await Detail({ params: Promise.resolve({ id: 'model-1' }) }));
  const calendar = renderToStaticMarkup(await Calendar());
  expect(calendar).toContain('href="/sellers#trust-seller-1"');
  expect(list).toContain(siteCopy.officialLabel);
  expect(list).toContain('430,000');
  expect(detail.match(/<section>/g)).toHaveLength(2);
  expect(detail).toContain(siteCopy.officialPrice);
  expect(detail).toContain('430,000');
  for (const html of [detail, calendar]) {
    expect(html).toContain('rel="sponsored noopener noreferrer"');
    expect(html).toContain('class="deal-card"');
    expect(html).toContain(dealsCopy.groupBuyPrice);
    expect(html).toContain('390,000');
    expect(html).toContain(dealsCopy.disclaimer);
  }
  for (const html of [list, detail, calendar]) {
    for (const forbidden of [note, '123,456', '234,567', '98,765', '해외가', '환율', '중고', '기준가']) expect(html).not.toContain(forbidden);
  }
});

test('home has the verified-products description and no deleted phrases or empty note block', async () => {
  const html = renderToStaticMarkup(await Home());
  expect(html).toContain('class="deal-card"');
  expect(html).toContain(dealsCopy.disclaimer);
  expect(html).toContain('href="/sellers#trust-seller-1"');
  expect(siteCopy.heroHeadline).toBe('너는 건강하게만 와 주렴. 좋은 것은 우리가 골라 둘게.');
  expect(html).toContain(`<h1>${siteCopy.heroHeadline}</h1>`);
  expect(html).toContain(siteCopy.heroLead);
  expect(html).toContain('href="/deals"');
  for (const forbidden of ['모르', '모릅', '해외가', '중고', 'class="note"']) expect(html).not.toContain(forbidden);
});

test('home manifesto keeps its heading visible and its explanation collapsed', async () => {
  const html = renderToStaticMarkup(await Home());
  expect(html).toContain(
    `<h2>많이 고르기보다, 제대로 고르는 일.</h2><details class="copy-details"><summary>${siteCopy.manifestoSummary}</summary>` +
    '<p>유모차부터 첫 의자까지. 브랜드의 이름보다 아이와 함께할 시간을 먼저 생각합니다.</p>' +
    `<p>${siteCopy.pricePromise}</p></details>`,
  );
});

test('footer folds subscription and transaction explanations and keeps the newsletter action visible', () => {
  const html = renderToStaticMarkup(createElement(Layout, null, createElement('main')));
  expect(html).toContain(
    `<p>${siteCopy.newsletterLead}</p><a class="button" href="/login">${siteCopy.newsletterCta}</a>` +
    `<details class="copy-details"><summary>${siteCopy.newsletterSummary}</summary><p>${siteCopy.newsletterHow}</p></details>`,
  );
  expect(html).toContain(
    `<details class="copy-details"><summary>${siteCopy.transactionSummary}</summary>` +
    `<p>${siteCopy.transactionNotice}</p><p>${siteCopy.transactionTerms}</p><small>${siteCopy.priceNotice}</small></details>`,
  );
});

test('the header account link and disclosure summaries use at least 44px tap targets', async () => {
  const html = renderToStaticMarkup(createElement(Layout, null, createElement('main')));
  expect(html).toContain('<a class="account-link" href="/me">내 계정</a></header>');
  const css = await readFile(new URL('../app/globals.css', import.meta.url), 'utf8');
  expect(css).toMatch(/--control-height:\s*44px\s*;/);
  const account = css.match(/\.account-link\s*\{([^}]*)\}/)?.[1];
  const summary = css.match(/\.copy-details > summary\s*\{([^}]*)\}/)?.[1];
  for (const rule of [account, summary]) {
    expect(rule).toMatch(/min-width:\s*var\(--control-height\)\s*;/);
    expect(rule).toMatch(/min-height:\s*var\(--control-height\)\s*;/);
  }
  expect(account).toMatch(/display:\s*inline-flex\s*;/);
});

test('layout, metadata and sharing use the 아가마중 brand and new description, retaining wordmark and nav hrefs', () => {
  const html = renderToStaticMarkup(createElement(Layout, null, createElement('main')));
  expect(siteCopy.brand).toBe('아가마중');
  expect(html).toContain('아가마중');
  expect(html).not.toContain('아가 마중');
  expect(html).toContain('AGAMAJUNG');
  expect(html).toContain(`aria-label="${siteCopy.homeLabel}"`);
  expect(html).toContain(siteCopy.tagline);
  expect(html).toMatch(/<a(?=[^>]*href="\/models")(?=[^>]*aria-current="page")[^>]*>/);
  expect(html).toContain('href="/models?by=brand"');
  expect(html).toContain(siteCopy.modelsNav);
  const primaryNav = html.match(/<nav[^>]*aria-label="주요 메뉴"[\s\S]*?<\/nav>/)?.[0];
  expect(primaryNav).toContain('href="/calendar"');
  const footerNav = html.match(/<nav[^>]*aria-label="사이트 안내"[\s\S]*?<\/nav>/)?.[0];
  expect(footerNav).toContain('href="/calendar"');
  expect(footerNav).toContain('href="/sellers"');
  expect(html).not.toContain('기준가');
  expect(metadata.title).toEqual({ default: siteCopy.title, template: siteCopy.titleTemplate });
  expect(metadata.description).toBe(siteCopy.description);
  expect(metadata.openGraph).toMatchObject({ title: siteCopy.title, siteName: '아가마중', description: siteCopy.description });
  expect(metadata.twitter).toMatchObject({ title: siteCopy.title, description: siteCopy.description });
});

test('calendar alone is current on its route and the server fallback has all five links', () => {
  vi.mocked(usePathname).mockReturnValueOnce('/calendar');
  const html = renderToStaticMarkup(createElement(Nav));
  expect(html.match(/aria-current="page"/g)).toHaveLength(1);
  expect(html).toMatch(/<a(?=[^>]*href="\/calendar")(?=[^>]*aria-current="page")[^>]*>/);
  const fallback = renderToStaticMarkup(createElement(NavLinks));
  expect(fallback.match(/<a /g)).toHaveLength(5);
  expect(fallback).toContain('href="/calendar"');
});

test('the same deal with a seller renders an identical card on all four routes', async () => {
  const cards = [];
  for (const page of [await Home(), await DealsPage(), await Calendar(), await Detail({ params: Promise.resolve({ id: 'model-1' }) })]) {
    const html = renderToStaticMarkup(page);
    const card = html.match(/<article class="deal-card">[\s\S]*?<\/article>/)?.[0];
    expect(card).toBeDefined();
    expect(card).toContain('href="/deals/deal-1"');
    expect(card).toContain('href="/sellers#trust-seller-1"');
    cards.push(card);
  }
  expect(new Set(cards).size).toBe(1);
});

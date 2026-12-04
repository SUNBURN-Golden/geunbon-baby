import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Browser, Page } from 'playwright';
import { expect, test, vi } from 'vitest';
import { assertHuman } from '../crawler/lib/browser';
import { loadGeunbonCatalog } from '../crawler/src/deepseek-web/catalog';
import { assertEgress, chromiumProxy, researchUser, serialInstagram } from '../crawler/src/ig-research/browser';
import { counters, DailyBudget, recordHalt, type RunReport } from '../crawler/src/ig-research/local';
import { externalLink, followerCount, parseBusiness, priorityHashtags, profileFollowers, readCaptionOffer, retierAccount } from '../crawler/src/ig-research/parse';
import { mockPage } from './helpers/page';

const instagram = 'https://www.instagram.com';
const date = '2026-12-04T00:00:00.000Z';
const catalog = loadGeunbonCatalog();

test.each([
  ['/checkpoint/sensitive?token=secret', '', 'checkpoint'],
  ['/accounts/login/two_factor/?auth=secret', '', 'two_factor'],
  ['/', 'CAPTCHA verification', 'captcha'],
  ['/', 'Suspicious login attempt', 'suspicious_login'],
  ['/', 'Try again later', 'rate_limited'],
  ['/', 'Your account has been disabled', 'account_disabled'],
  ['/accounts/login/?next=secret', '', 'login_wall'],
  ['/', 'Log in to continue', 'login_wall'],
])('mocked Instagram security surfaces stop the run (%s %s)', async (path, text, reason) => {
  const mock = mockPage(selector => selector === 'text' ? [{ text }] : []);
  mock.setUrl(instagram + path);
  const error = await assertHuman(mock.page, { allowLogin: reason !== 'login_wall' }).catch(error => error);
  expect(error).toMatchObject({ detail: reason });
  const report: RunReport = { command: 'hashtags', started_at: date, completed_at: null, status: 'complete', counts: { ...counters } };
  recordHalt(report, error, mock.page.url());
  expect(report).toMatchObject({ status: 'halted', halt: { reason: reason === 'login_wall' ? 'login' : reason, detail: reason } });
  expect(JSON.stringify(report)).not.toMatch(/secret|sensitive|[?]/);
  expect(mock.goto).not.toHaveBeenCalled();
});

test('normal initial login is allowed and the prohibited account is rejected before browser access', async () => {
  const mock = mockPage(selector => selector === 'input[name="username"]' ? [{}] : []);
  mock.setUrl(instagram + '/accounts/login/');
  await expect(assertHuman(mock.page, { allowLogin: true })).resolves.toBeUndefined();
  await expect(assertHuman(mock.page)).rejects.toMatchObject({ detail: 'login_wall' });
  expect(researchUser(undefined)).toBe('agamajung');
  expect(() => researchUser(' @Hanset.Mag ')).toThrow('forbidden_instagram_account');
});

test('the configured SOCKS proxy is required and the one egress check fails closed', async () => {
  expect(chromiumProxy('socks5h://127.0.0.1:1080')).toBe('socks5://127.0.0.1:1080');
  for (const invalid of [undefined, 'http://example.test:1080', 'socks5://user:pass@example.test:1080', 'socks5://example.test:1080?x=1']) {
    expect(() => chromiumProxy(invalid)).toThrow('invalid_or_missing_socks_proxy');
  }
  const context = { route: vi.fn(), newPage: vi.fn(), close: vi.fn() };
  const browser = { newContext: vi.fn(async () => context) } as unknown as Browser;
  const page = { goto: vi.fn().mockResolvedValue({ ok: () => true }), url: () => 'https://api.ipify.org/',
    locator: () => ({ innerText: async () => '203.0.113.3\n' }) };
  context.newPage.mockResolvedValue(page);
  const log = vi.fn();
  await expect(assertEgress(browser, '203.0.113.4', log)).rejects.toThrow('proxy_egress_mismatch');
  expect(page.goto).toHaveBeenCalledOnce();
  expect(context.close).toHaveBeenCalledOnce();
  expect(log).toHaveBeenCalledWith('203.0.113.3');
  page.goto.mockRejectedValueOnce(new Error('sensitive connection details'));
  await expect(assertEgress(browser, undefined, log)).rejects.toThrow(/^proxy_egress_unavailable$/);
  expect(log).toHaveBeenCalledOnce();
});

test('the browser serializes requests and redirects and rejects write traffic and any read after an Instagram 429', async () => {
  const events = new EventEmitter();
  const send = vi.fn(async () => {});
  const page = { context: () => ({
    newCDPSession: async () => ({ on: events.on.bind(events), send }),
    routeWebSocket: vi.fn(),
  }) } as unknown as Page;
  const network = await serialInstagram(page);
  network.authenticated();
  const request = (requestId: string, networkId: string, url: string, method = 'GET', resourceType = 'XHR') =>
    events.emit('Fetch.requestPaused', { requestId, networkId, resourceType, request: { method, url } });
  expect(send).toHaveBeenCalledWith('Fetch.enable', { patterns: [{ urlPattern: '*' }] });
  send.mockClear();
  request('a', '1', instagram + '/');
  request('b', '2', 'https://static.cdninstagram.com/rsrc.php/v4/example.js', 'GET', 'Script');
  request('c', '1', instagram + '/redirect/');
  request('d', '3', instagram + '/api/v1/media/42/like/', 'POST');
  expect(send.mock.calls).toEqual([
    ['Fetch.continueRequest', { requestId: 'a' }], ['Fetch.continueRequest', { requestId: 'c' }],
    ['Fetch.failRequest', { requestId: 'd', errorReason: 'BlockedByClient' }],
  ]);
  events.emit('Network.loadingFinished', { requestId: '1' });
  expect(send).toHaveBeenLastCalledWith('Fetch.continueRequest', { requestId: 'b' });
  request('e', '4', instagram + '/another/');
  events.emit('Network.responseReceived', { response: { status: 429, url: instagram + '/reader/?token=secret' }, type: 'XHR' });
  expect(() => network.check()).toThrow('halt:blocked');
  expect(send).toHaveBeenLastCalledWith('Fetch.failRequest', { requestId: 'e', errorReason: 'BlockedByClient' });
  events.emit('Network.loadingFinished', { requestId: '2' });
  expect(send).toHaveBeenCalledTimes(5);
});

test('a login checkpoint response halts before the next request is sent', async () => {
  const events = new EventEmitter();
  const send = vi.fn(async (method: string) => method === 'Network.getResponseBody' ?
    { body: '{"message":"checkpoint_required","test_secret":"hidden"}', base64Encoded: false } : undefined);
  const page = { context: () => ({
    newCDPSession: async () => ({ on: events.on.bind(events), send }), routeWebSocket: vi.fn(),
  }) } as unknown as Page;
  const network = await serialInstagram(page);
  events.emit('Fetch.requestPaused', { requestId: 'login', networkId: '1', resourceType: 'XHR',
    request: { url: instagram + '/api/v1/web/accounts/login/ajax/', method: 'POST' } });
  events.emit('Fetch.requestPaused', { requestId: 'queued', networkId: '2', resourceType: 'Document',
    request: { url: instagram + '/', method: 'GET' } });
  events.emit('Network.loadingFinished', { requestId: '1' });
  await vi.waitFor(() => expect(() => network.check()).toThrow('halt:challenge'));
  expect(send).toHaveBeenCalledWith('Fetch.continueRequest', { requestId: 'login' });
  expect(send).toHaveBeenLastCalledWith('Fetch.failRequest', { requestId: 'queued', errorReason: 'BlockedByClient' });
});

test('hashtags are ordered by the numbered priority table alone', () => {
  const md = [
    '# 문서', '| 1 | #skip |', '## 크롤 우선순위 (초안)', '| 순위 | 해시태그 | 메모 |', '| --- | --- | --- |',
    '| 2 | **#육아공구** | 설명 |', '| 1 | #아기_옷 |', '| 14 | #한글 |', '| 15 | #한도밖 |', '## 다른 표', '| 3 | #skip |',
  ].join('\n');
  expect(priorityHashtags(md)).toEqual(['아기_옷', '육아공구', '한글']);
});

test.each([['12.3만', 123_000], ['1.2M', 1_200_000], ['8,421', 8_421], ['2.4천', 2400], ['23K', 23_000], ['12.3', null]])(
  'reads follower count %s as %s', (raw, count) => expect(followerCount(raw)).toBe(count),
);

test('exact Instagram counts take precedence over abbreviated displays', () => {
  expect(profileFollowers(['12.3만', '123,489'], ['123K Followers, 100 Following'])).toBe(123_489);
  expect(profileFollowers([], ['8,421 Followers, 121 Following, 12 Posts'])).toBe(8421);
  expect(profileFollowers([], ['팔로워 12.3만명, 팔로잉 15명'])).toBe(123_000);
  expect(profileFollowers([], ['123 posts, 45 following'])).toBeNull();
});

test('extracts labeled 공구 amounts, KST schedule, product identity and the purchase URL', () => {
  const caption = [
    '공동구매 오픈', '브랜드: 예시브랜드', '상품명: 예시상품',
    '공구가: 39만 원', '정가: 430,000원', '공구 기간: 2026.12.04 ~ 2026.12.10',
    '구매 https://store.example.com/products/example?utm_source=instagram',
  ].join('\n');
  expect(readCaptionOffer(caption, date, catalog)).toEqual({
    brand: '예시브랜드', product: '예시상품', gonggu_price: 390_000, regular_price: 430_000,
    starts_at: '2026-12-03T15:00:00.000Z', ends_at: '2026-12-10T14:59:59.999Z', purchase_link: 'https://store.example.com/products/example',
  });
  expect(readCaptionOffer('상품 공구 오픈\n마감일: 12/10\n가격 문의', date, catalog)).toMatchObject({ gonggu_price: null, ends_at: '2026-12-10T14:59:59.999Z' });
  expect(readCaptionOffer('상품 공구 소식\n공구가: 39,000원\n마감 추후 공지', date, catalog)).toMatchObject({ gonggu_price: 39_000, ends_at: null });
  expect(readCaptionOffer('상품 공구\n공구가: 10,000원~20,000원\n마감일: 12/10', null, catalog)).toMatchObject({
    gonggu_price: null, ends_at: null,
  });
  expect(readCaptionOffer('아기와 12월 4일 산책', date, catalog)).toBeNull();
  expect(externalLink('https://l.instagram.com/?u=' + encodeURIComponent('http://store.example.com/launch'))).toBe('http://store.example.com/launch');
  expect(externalLink('javascript:alert(1)')).toBeNull();
});

test('extracts the seller footer and grade from SmartStore even when the page has a platform notice', () => {
  const html = '<main><span class="storeGrade">빅파워</span></main><footer>' +
    '<div class="sellerInfo"><span>상호명</span><span>예시스토어</span><span>사업자등록번호</span><span>123-45-67890</span>' +
    '<span>통신판매업 신고번호</span><span>제2026-서울강남-1234호</span></div><p>네이버 주식회사는 통신판매중개자입니다.</p></footer>';
  expect(parseBusiness(html, 'https://smartstore.naver.com/example/products/123')).toEqual({
    verification_status: 'confirmed', name: '예시스토어', registration_number: '123-45-67890',
    mail_order_number: '제2026-서울강남-1234호', smartstore_grade: '빅파워',
  });
});

test('reads a Cafe24 store footer and keeps platform and access-blocked pages distinct', () => {
  const cafe24 = '<div id="footer" class="xans-layout-footer"><ul><li>상호: 우리몰</li><li>대표자: 테스트</li>' +
    '<li>사업자등록번호: 123-45-67890</li><li>통신판매업 신고번호: 2026-서울중구-1001</li></ul></div>';
  expect(parseBusiness(cafe24, 'https://store.example.com')).toEqual({ verification_status: 'confirmed', name: '우리몰',
    registration_number: '123-45-67890', mail_order_number: '2026-서울중구-1001', smartstore_grade: null });
  const platform = '<footer><p>상호: (주)코지로지</p><p>사업자등록번호: 111-22-33333</p></footer>';
  expect(parseBusiness(platform, 'https://example.com/seller')).toMatchObject({ verification_status: 'platform_footer_only', registration_number: '111-22-33333' });
  expect(parseBusiness('<main>보안 확인: 로봇이 아닙니다</main>', 'https://smartstore.naver.com/example')).toMatchObject({ verification_status: 'blocked' });
  expect(parseBusiness(cafe24.replace(' class="xans-layout-footer"', ''), 'https://example.com/link-page')).toMatchObject({ verification_status: 'unverified' });
});

test.each([[1_000_000, 1], [999_999, 2], [200_000, 2], [199_999, 3], [100_000, 3], [99_999, 4], [50_000, 4], [49_999, 5], [0, 5]])(
  'retier uses crawled followers first and records the previous tier (%i)', (followers, tier) => {
    expect(retierAccount({ handle: 'test', tier: 4, followers: 1000, ig_crawl_followers: followers })).toMatchObject({ tier, previous_tier: 4 });
  },
);
test('retier falls back to the input count and retains the input tier type', () => {
  expect(retierAccount({ handle: 'test', tier: 'T5', followers: '1.2M', ig_crawl_followers: null })).toMatchObject({ tier: 'T1', previous_tier: 'T5' });
  expect(retierAccount({ handle: 'test', tier: 3, followers: null })).toEqual({ handle: 'test', tier: 3, followers: null });
});

test('daily caps apply across commands and reset at Korean midnight', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ig-daily-'));
  try {
    let now = Date.parse('2026-12-04T14:59:59Z');
    const open = () => new DailyBudget(join(dir, 'day.json'), { hashtags: 1, posts: 1, profiles: 1, bio_pages: 1 }, () => now);
    expect(await open().reserve('profiles')).toBe(true);
    expect(await open().reserve('profiles')).toBe(false);
    expect(await open().reserve('posts', '육아')).toBe(true);
    expect(await open().reserve('posts', '육아')).toBe(false);
    expect(await open().reserve('posts', '공구')).toBe(true);
    now += 1000;
    expect(await open().reserve('profiles')).toBe(true);
    expect(await open().postsRemaining('육아')).toBe(1);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

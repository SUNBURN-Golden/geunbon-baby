import { expect, test } from 'vitest';
import { capturedRound } from '../shared/offer-round';

const source = 'https://www.ssg.com/item/dealItemView.ssg?itemId=1000886333521&salestrNo=1002&siteNo=6009';
const title = '[11/27~12/06] 다이치 카시트/유모차/아기침대 특가전';
const locator = 'campaign';

test('uses the quoted SSG title as an edition across captures with repeated headings', () => {
  const proof = capturedRound(`신세계백화점\n${title}\n${title.replace('~12/06', ' – 12/6')}`, source, locator);
  expect(proof).toEqual({ key: JSON.stringify(['edition', source, title]), url: source, locator, quote: title });
});

test.each([
  title.replace('12/06', '12/07'),
  title.replace('특가전', '기획전'),
])('rejects conflicting period titles even with explicit round evidence', other => {
  expect(capturedRound(`${title}\n${other}`, source, locator)).toBeNull();
  expect(capturedRound(`공구 회차: 1\n${title}\n${other}`, source, locator)).toBeNull();
});

test.each([
  '[11/27~12/06]', '판매 기간: 11/27~12/06', '마감: 2026-12-06',
  title.replace('11/27', '11/31'), title.replace('12/06', '13/06'), `[상품] ${title}`,
])('does not use %s alone as an edition', text => {
  expect(capturedRound(text, source, locator)).toBeNull();
});

test.each([
  ['공구 회차: 2', 'edition', '2'],
  ['공구 오픈: 2026-11-27', 'opening', '2026-11-27'],
  ['공구 행사 번호: DAIICHI-2', 'event', 'daiichi-2'],
])('preserves explicit evidence %s alongside a period title', (quote, kind, value) => {
  const url = 'https://www.ssg.com/event';
  const keySource = kind === 'event' ? new URL(url).origin : url;
  expect(capturedRound(`${title}\n${quote}\n공구 원문: ${url}`, source, locator)).toEqual({
    key: JSON.stringify([kind, keySource, value]), url, locator, quote,
  });
});

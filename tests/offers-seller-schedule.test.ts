import { expect, test } from 'vitest';
import { blockEndedAdmission, type AdmissionDecision } from '../crawler/src/offers/admission';
import { offerConfig } from '../crawler/src/offers/config';
import { hash, prepareProductRegions } from '../crawler/src/offers/evidence';
import { claimSource, enqueuePublicSource, finishSource, sellerScheduleKey } from '../crawler/src/offers/frontier';
import { sellerSchedule, storedSellerSchedule } from '../crawler/src/offers/seller-schedule';
import { temporaryOfferStore } from './helpers/offer-store';

const productTitle = '허그파파 다이얼핏 PRO 아기띠';
const period = '12.20 15시 ~ 12.23 14:59';
const carrier = '허그 파파 아기띠';
const ended = 'OPEN / ' + period + ' / ' + carrier;
const adjacent = 'SOON / 12.23 15시 ~ 12.26 14:59 / 푸른들';
const at = Date.parse('2026-12-23T23:29:00+09:00');
const end = Date.parse('2026-12-23T14:59:00+09:00');
const check = (sellerTexts: string[], nowMs = at, sellerObservedAtMs = nowMs, productText = '') =>
  sellerSchedule({ productTitle, sellerTexts, nowMs, sellerObservedAtMs, productText });

test('only ended becomes blocking and the initial decision remains unchanged', () => {
  const initial: AdmissionDecision = { reasons: ['missing_offer_price', 'missing_deadline'], blocking: [],
    deferred: ['missing_offer_price', 'missing_deadline'], allowExtraction: true };
  const result = blockEndedAdmission(initial);
  expect(result).toEqual({ reasons: [...initial.reasons, 'ended'], blocking: ['ended'], deferred: [], allowExtraction: false });
  expect(initial.reasons).toEqual(initial.deferred);
  expect(blockEndedAdmission({ ...result, blocking: ['future_week', 'ended'] })).toEqual({ ...result, blocking: ['future_week', 'ended'] });
});

test('only the adjacent complete interval counts, with KST second and calendar boundaries', () => {
  expect(check([ended + ' / ' + adjacent])).toBe('ended');
  expect(check([ended.replace(carrier, '푸른들') + ' / ' + adjacent.replace('푸른들', carrier)])).toBe('not_ended');
  expect(check([ended], end - 1000)).toBe('not_ended');
  expect(check([ended], end)).toBe('not_ended');
  expect(check([ended], end + 1000)).toBe('ended');
  expect(check(['OPEN\n2026/12/20 15:00 — 2026/12/23 14:59\n허그파파 다이얼핏 pro 아기띠'])).toBe('ended');
  expect(check(['OPEN 12/31 15:00 - 1/1 14:59 ' + carrier], Date.parse('2027-01-01T15:00:00+09:00'))).toBe('ended');
  expect(check([ended], at, at, '12/23 (수) 15시 오픈')).toBe('ambiguous');
  expect(check([ended], at, at, '12/24 오픈')).toBe('ambiguous');
  expect(check([ended], at, at, '마감일: 2026년 12월 25일')).toBe('ambiguous');
  expect(sellerSchedule({ productTitle: '스토케 트립트랩', sellerTexts: ['OPEN ' + period + ' STOKKE 트립 트랩'],
    nowMs: at, sellerObservedAtMs: at })).toBe('ended');
});

test('rejects ambiguous assignments even across regions, incomplete schedules and unrelated product lines', () => {
  for (const texts of [[ended, ended], [ended + ' SOON ' + productTitle], [ended, '소개 ' + carrier], [ended, 'SOON 다이얼핏 PRO 아기띠'],
    [ended.replace(period, period + ' ' + period)], ['OPEN ' + period, carrier], [carrier + '\nOPEN ' + period + ' 푸른들'],
    ...['아기띠', '허그파파', '허그파파 다른 아기띠', '허그파파 다이얼핏 2 아기띠', carrier + ' 커버', carrier + ' 세트',
      carrier + ' + 유모차', '푸른들\n' + carrier].map(name => [ended.replace(carrier, name)]),
    ...['12.31 15시 ~ 12.23 14:59', '12.20 24시 ~ 12.23 14:59', '12.20 15시 ~ 12.23 14:60',
      '11.31 15시 ~ 12.23 14:59', '10.20 15시 ~ 10.23 14:59', '12.20 15시 ~ 12.23'].map(range => [ended.replace(period, range)])])
    expect(check(texts), texts.join(' ')).toBe('ambiguous');
  expect(sellerSchedule({ productTitle: productTitle + ' + 유모차', sellerTexts: [ended], nowMs: at, sellerObservedAtMs: at })).toBe('ambiguous');
});

test('seller freshness is inclusive through 60 minutes and excludes future or invalid observations', () => {
  for (const age of [8, 38, 60]) expect(check([ended], at, at - age * 60_000)).toBe('ended');
  for (const time of [at - 3600001, at + 1, NaN, Infinity]) expect(check([ended], at, time)).toBe('unavailable');
});

const direct = 'https://link.inpock.co.kr/ddari__ddari';
const short = 'https://inpk.link/ddari';
const source = 'https://09pangpang.com/post/946361';

function legacy(url = direct) {
  const f = temporaryOfferStore(() => at);
  const { store } = f;
  const { db } = store;
  const config = offerConfig();
  const [region] = prepareProductRegions('<article><h2>' + productTitle + '</h2><p>12/21 오픈</p></article>', source);
  region.purchaseLinks = [url];
  enqueuePublicSource(store, config, { destination: url, parent: source, relation: 'purchase', locator: region.locator,
    depth: 1, source: new URL(url).hostname, category: '' });
  const insert = (text: string) => {
    db.prepare(`INSERT INTO offer_product_revisions(id,product_id,url,locator,content_digest,catalog_revision,observed_at,evidence,failures)
      VALUES (?,'item',?,'seller',?,'catalog',?,?,?)`).run(hash(text), url, hash(text), at, JSON.stringify({ text, family: 'other' }), '["non_target_product"]');
    db.prepare('UPDATE offer_frontier SET content_digest=?,last_claimed=?').run(hash([hash(text)]), at);
  };
  insert(ended);
  return { ...f, db, insert, region, config, result: () => storedSellerSchedule(store, config, region, at) };
}

test.each([direct, short])('legacy lookup binds only the latest exact single-region capture at %s', url => {
  const f = legacy(url);
  try {
    expect(f.result()).toBe('ended');
    f.insert(ended.replace('12.23', '12.24'));
    expect(f.result()).toBe('not_ended');
    f.db.exec("UPDATE offer_product_revisions SET evidence='oops' WHERE rowid=2");
    expect(f.result()).toBe('unavailable');
  } finally { f.close(); }
});

test('legacy lookup rejects incomplete, stale, unapproved or differently linked data', () => {
  const f = legacy();
  try {
    for (const mutation of [
      "INSERT INTO offer_network_stops(host,reason) VALUES ('link.inpock.co.kr','access_restricted')",
      "UPDATE offer_product_revisions SET failures='[\"capture_truncated\"]'", "UPDATE offer_product_revisions SET failures='{}'",
      "UPDATE offer_product_revisions SET url='https://inpk.link/ddari'", "UPDATE offer_frontier SET content_digest='wrong'",
      "UPDATE offer_frontier SET content_digest='" + hash([hash(ended), hash(adjacent)]) + "'",
      "UPDATE offer_frontier SET last_claimed=last_claimed+1", "UPDATE offer_frontier SET lease='busy'",
      'UPDATE offer_frontier SET cursor=1', 'UPDATE offer_frontier SET gone=1', 'UPDATE offer_frontier SET gone=2',
      "UPDATE offer_discovery_edges SET relation='purchase_discovery'", "UPDATE offer_discovery_edges SET locator='other'",
    ]) {
      f.store.transaction(() => {
        f.db.exec('SAVEPOINT scenario; ' + mutation);
        expect(f.result(), mutation).toBe('unavailable');
        f.db.exec('ROLLBACK TO scenario; RELEASE scenario');
      });
    }
    for (const links of [[], [short], [direct, short], ['https://instagram.com/test'], ['https://threads.net/@test']]) {
      f.region.purchaseLinks = links;
      expect(f.result()).toBe('unavailable');
    }
    f.region.purchaseLinks = [direct];
    f.config.source_limits['link.inpock.co.kr'] = { max_pages: 0 };
    expect(f.result()).toBe('unavailable');
    delete f.config.source_limits['link.inpock.co.kr'];
    f.db.prepare(`INSERT INTO source_registry_revisions(source_id,revision,content_hash,created_at,data)
      VALUES ('revoked',1,'hash','2026-12-23',?)`).run(JSON.stringify({ source_id: 'revoked', revision: 1, status: 'excluded',
      origin: new URL(direct).origin, scope_hosts: ['link.inpock.co.kr'], allowed_path_prefixes: ['/'] }));
    expect(f.result()).toBe('unavailable');
  } finally { f.close(); }
});

test('a new claim immediately supersedes legacy data and stale leases cannot finish it', () => {
  const f = legacy();
  try {
    const first = claimSource(f.store, 'web', f.config)!;
    f.db.exec('UPDATE offer_frontier SET lease_until=0');
    const second = claimSource(f.store, 'web', f.config)!;
    expect(finishSource(f.store, first, { delay: 0 })).toBe(false);
    expect(finishSource(f.store, second, { delay: 0 })).toBe(true);
    expect(f.db.prepare('SELECT value FROM offer_runtime WHERE key=?').get(sellerScheduleKey(direct)!)).toBeDefined();
    expect(f.result()).toBe('unavailable');
  } finally { f.close(); }
});

import { identityToken, purchaseListingPeriod, writtenOfferTiming } from '../../../shared/deal-price-evidence';
import { offerUrl } from '../../../shared/verified-offer';
import { pangpangPost } from '../../lib/external/pangpang';
import { KST_OFFSET, kstDate, kstDay } from '../../lib/kst';
import { isGlobalEmergencyStop, isHostDomainStopped } from '../deepseek-web/domain-policy';
import type { CollectorStore } from '../store';
import { admissionAliasIndex, type SellerProductEvidence } from './admission';
import type { OfferConfig } from './config';
import { hash, type ProductRegion } from './evidence';
import { deferredSource, publicTargetAllowed, registryAllows, sellerScheduleKey } from './frontier';
import { sourceIdentity } from './source-identity';
import { isAccessPath, sourceLane } from './transport';

type Result = 'ended' | 'not_ended' | 'ambiguous' | 'unavailable';
type ScheduleInput = {
  productTitle: string; productText?: string; sellerTexts: readonly string[];
  sellerObservedAtMs: number; nowMs: number;
};
const SELLER_SCHEDULE_MAX_AGE_MS = 60 * 60_000;
const fresh = (at: number, now: number) => Number.isSafeInteger(at) && at > 0 && at <= now &&
  now < 8.64e15 - KST_OFFSET && now - at <= SELLER_SCHEDULE_MAX_AGE_MS;
const stamp = String.raw`(?:(\d{4})[./])?(\d{1,2})[./](\d{1,2})\s+(\d{1,2})(?:시|:(\d{2}))`;
const block = new RegExp(String.raw`^[\s/|:]*${stamp}\s*[~〜–—−-]\s*${stamp}[\s/|]+([^\n/|]+?)\s*$`);

function instant(year: number, month: number, day: number, hour: number, minute = 0) {
  const date = new Date(Date.UTC(year, month - 1, day, hour, minute));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day ||
      hour > 23 || minute > 59) return NaN;
  return date.getTime() - KST_OFFSET;
}

function period(match: RegExpExecArray, observed: number, maxDays = 31) {
  const [from, m, d, h, min, to, endMonth, endDay, endHour, endMin] = match.slice(1, 11).map(v => v === undefined ? 0 : Number(v));
  if (match[1] === '0000' || match[6] === '0000') return null;
  const year = Number(kstDate(observed).slice(0, 4));
  const choices = [];
  for (const y of from ? [from] : [year - 1, year, year + 1]) {
    const next = y + Number(m === 12 && endMonth === 1);
    const start = instant(y, m, d, h, min);
    const end = instant(to || next, endMonth, endDay, endHour, endMin);
    if (!(start < end)) continue;
    if ((!from || !to) && [start, end].some(at => Math.abs(kstDay(at) - kstDay(observed)) > maxDays)) continue;
    choices.push({ start, end });
  }
  return choices.length === 1 ? choices[0] : null;
}

// The post can announce an opening inside the seller's period (12/21 vs 12/20).
function compatible(text: string, start: number, end: number, now: number) {
  const timing = writtenOfferTiming(text, new Date(now).toISOString());
  if (timing.ends.some(at => Date.parse(at) !== end)) return false;
  const dates = /(?<!\d)(?:(\d{4})[./-])?(\d{1,2})[./-](\d{1,2})(?!\d)(?:\s*\([월화수목금토일](?:요일)?\))?(?:\s+(\d{1,2})(?:시|:(\d{2})))?/g;
  for (const [, year, month, day, hour, minute] of text.normalize('NFKC').matchAll(dates)) {
    const years = year ? [Number(year)] : [start, end].map(at => Number(kstDate(at).slice(0, 4)));
    if (!years.some(y => {
      const date = instant(y, Number(month), Number(day), Number(hour ?? 0), Number(minute ?? 0));
      if (hour !== undefined) return start <= date && date <= end;
      return kstDay(start) <= kstDay(date) && kstDay(date) <= kstDay(end);
    })) return false;
  }
  return timing.starts.every(at => kstDay(Date.parse(at)) >= kstDay(start) && Date.parse(at) <= end);
}

const brands = [...new Set(admissionAliasIndex().values()), { aliases: ['허그파파', 'hugpapa'] }];
const compound = /[+&/,|\n]|세트|번들|패키지|구성|옵션|커버|액세서리|악세서리|포함|\s(?:및|외|또는|and)\s/i;
const kinds = /아기띠|힙시트|유모차|유아차|카시트|바운서|하이체어|체육관|플레이짐|모빌/g;

function productIdentity(title: string) {
  if (compound.test(title)) return;
  const token = identityToken(title);
  const owners = brands.filter(group => group.aliases.some(alias => token.includes(alias)));
  if (owners.length !== 1 || (token.match(kinds)?.length ?? 0) > 1) return;
  const aliases = owners[0].aliases;
  const prefix = aliases.filter(alias => token.startsWith(alias)).sort((a, b) => b.length - a.length)[0];
  if (!prefix) return;
  const model = token.slice(prefix.length);
  if (!model.replace(kinds, '')) return;
  // Only the reported single carrier identity permits a missing model.
  const abbreviated = aliases.includes('허그파파') && model === '다이얼핏pro아기띠';
  return { aliases, model, abbreviated };
}

export function sellerSchedule({ productTitle, productText = '', sellerTexts, sellerObservedAtMs, nowMs }: ScheduleInput): Result {
  if (!fresh(sellerObservedAtMs, nowMs)) return 'unavailable';
  const product = productIdentity(productTitle.normalize('NFKC'));
  if (!product) return 'ambiguous';
  const { aliases, model, abbreviated } = product;
  const modelOnly = model.replace(kinds, '');
  const brand = new RegExp(aliases.slice().sort((a, b) => b.length - a.length).join('|'), 'g');
  let found = null;
  let mentions = 0;
  let modelMentions = 0;
  for (const raw of sellerTexts) {
    const text = raw.normalize('NFKC').replace(/[^\S\n]+/g, ' ').trim();
    const token = identityToken(text);
    mentions += token.match(brand)?.length ?? 0;
    modelMentions += token.split(modelOnly).length - 1;
    if (mentions > 1) return 'ambiguous';
    for (const part of text.split(/(?<![\p{L}\p{N}_])(?:OPEN|SOON)(?![\p{L}\p{N}_])/iu).slice(1)) {
      const match = block.exec(part.trim().replace(/[/|]$/, ''));
      if (!match || compound.test(match[11])) continue;
      const name = identityToken(match[11]);
      if (!aliases.some(alias => name === alias + model || name === alias + modelOnly || abbreviated && name === alias + '아기띠')) continue;
      found = period(match, sellerObservedAtMs);
      if (name.includes(modelOnly)) modelMentions--;
    }
  }
  if (!found || modelMentions > 0 || !compatible(productText, found.start, found.end, nowMs)) return 'ambiguous';
  return found.end < nowMs ? 'ended' : 'not_ended';
}

export type SellerRegion = { revisionId: string; locator: string; contentDigest: string; truncated: boolean };
type Snapshot = {
  version: 1; requestedUrl: string; finalUrl: string; observedAtMs: number; pageDigest: string; regions: SellerRegion[];
};
type Revision = {
  url: string; locator: string; content_digest: string; observed_at: number; evidence: string; failures: string;
};
export const SELLER_BATCH = 16;

function allowed(store: CollectorStore, config: OfferConfig, url: string, now: number, approvalRequired = false) {
  if (typeof url !== 'string' || !sellerScheduleKey(url) || sourceIdentity(url)?.url !== url ||
      isAccessPath(url) || sourceLane(url) !== 'public') return false;
  const target = new URL(url);
  if (isGlobalEmergencyStop(store) || isHostDomainStopped(store, target.hostname) ||
      store.db.prepare('SELECT 1 FROM offer_network_stops WHERE host=? AND (until IS NULL OR until>?)').get(target.hostname, now)) return false;
  return publicTargetAllowed(config, target) && registryAllows(store, target, approvalRequired || deferredSource(store, url));
}

function parse(raw: string) {
  try { return JSON.parse(raw); } catch { return null; }
}

function revisionText(row: Revision) {
  const text = parse(row.evidence)?.text;
  const failures = parse(row.failures);
  if (typeof text !== 'string' || !text.trim() || !Array.isArray(failures) ||
      !failures.every(item => typeof item === 'string') || failures.includes('capture_truncated')) return null;
  return text;
}

function snapshotTexts(store: CollectorStore, snapshot: Snapshot, now: number) {
  const { regions, finalUrl, pageDigest, observedAtMs } = snapshot;
  if (!Array.isArray(regions) || !regions.length || regions.length > SELLER_BATCH ||
      regions.some(r => !r || typeof r.revisionId !== 'string' || r.truncated !== false) ||
      new Set(regions.map(r => r.revisionId)).size !== regions.length ||
      new Set(regions.map(r => r.locator)).size !== regions.length ||
      hash(regions.map(r => r.contentDigest)) !== pageDigest) return null;
  const query = store.db.prepare(`SELECT url,locator,content_digest,observed_at,evidence,failures
    FROM offer_product_revisions WHERE id=?`);
  const texts = [];
  for (const ref of regions) {
    const row = query.get(ref.revisionId) as Revision | undefined;
    if (!row || row.url !== finalUrl || row.locator !== ref.locator || row.content_digest !== ref.contentDigest ||
        !Number.isSafeInteger(row.observed_at) || row.observed_at < observedAtMs || row.observed_at > now) return null;
    const text = revisionText(row);
    if (!text) return null;
    texts.push(text);
  }
  return texts;
}

// Called in the same transaction as a successful lease-guarded finish.
export function saveSellerSchedule(store: CollectorStore, config: OfferConfig, snapshot: Snapshot) {
  const { requestedUrl, finalUrl } = snapshot;
  const key = sellerScheduleKey(requestedUrl);
  if (!key || !allowed(store, config, requestedUrl, store.asOf) ||
      (finalUrl !== requestedUrl && !allowed(store, config, finalUrl, store.asOf, deferredSource(store, requestedUrl))) ||
      !snapshotTexts(store, snapshot, store.asOf)) return;
  store.db.prepare('INSERT OR REPLACE INTO offer_runtime(key,value) VALUES (?,?)').run(key, JSON.stringify(snapshot));
}

type SellerCapture = Pick<ScheduleInput, 'sellerTexts' | 'sellerObservedAtMs'>;

export function storedSellerCapture(store: CollectorStore, config: OfferConfig, region: ProductRegion, nowMs: number): SellerCapture | null {
  if (!pangpangPost(region.source) || region.purchaseLinks?.length !== 1) return null;
  const url = offerUrl(region.purchaseLinks[0]);
  const key = url && sellerScheduleKey(url);
  if (!url || !key) return null;
  return store.readSnapshot<SellerCapture | null>(() => {
    if (!allowed(store, config, url, nowMs)) return null;
    const frontier = store.db.prepare(`SELECT content_digest,last_claimed FROM offer_frontier
      WHERE url=? AND lane='public' AND gone=0 AND cursor=0 AND lease IS NULL AND last_claimed IS NOT NULL
      AND EXISTS (SELECT 1 FROM offer_discovery_edges WHERE parent=? AND destination=? AND relation='purchase' AND locator=?)`)
      .get(url, region.source, url, region.locator) as { content_digest: string; last_claimed: number } | undefined;
    if (!frontier?.content_digest || !Number.isSafeInteger(frontier.last_claimed)) return null;
    const state = store.db.prepare('SELECT value FROM offer_runtime WHERE key=?').get(key);
    if (state) {
      const snapshot = parse(String(state.value)) as Snapshot | null;
      if (snapshot?.version !== 1 || 'available' in snapshot || snapshot.requestedUrl !== url || snapshot.pageDigest !== frontier.content_digest ||
          snapshot.observedAtMs < frontier.last_claimed || !fresh(snapshot.observedAtMs, nowMs) ||
          (snapshot.finalUrl !== url && !allowed(store, config, snapshot.finalUrl, nowMs, deferredSource(store, url)))) return null;
      const sellerTexts = snapshotTexts(store, snapshot, nowMs);
      return sellerTexts ? { sellerTexts, sellerObservedAtMs: snapshot.observedAtMs } : null;
    }
    // Pre-v1 records can prove only a single selected region at the exact URL.
    const row = store.db.prepare(`SELECT url,locator,content_digest,observed_at,evidence,failures
      FROM offer_product_revisions WHERE url=? ORDER BY observed_at DESC,rowid DESC LIMIT 1`).get(url) as Revision | undefined;
    if (!row?.content_digest || row.observed_at < frontier.last_claimed || hash([row.content_digest]) !== frontier.content_digest) return null;
    const text = revisionText(row);
    return text && fresh(row.observed_at, nowMs) ? { sellerTexts: [text], sellerObservedAtMs: row.observed_at } : null;
  });
}

export function storedSellerSchedule(store: CollectorStore, config: OfferConfig, region: ProductRegion, nowMs: number,
  capture = storedSellerCapture(store, config, region, nowMs)): Result {
  return capture ? sellerSchedule({ ...capture, productTitle: region.title, productText: region.text, nowMs }) : 'unavailable';
}

// Unlike closure proof, an admission hint can be a day range without times.
const dayStamp = String.raw`(?:(\d{4})[./-])?(\d{1,2})[./-](\d{1,2})(?:\s*\([월화수목금토일](?:요일)?\))?(?:\s+(\d{1,2})(?:시|:(\d{2})))?`;
const range = new RegExp(String.raw`(?<!\d)${dayStamp}\s*[~〜–—−-]\s*${dayStamp}(?!\d)`);
const campaign = /\b(?:OPEN|SOON)\b|공구(?!가)|공동구매/i;
const unrelated = /매장\s*소개|후기|이벤트|상시|일반\s*판매|스마트스토어/;

function scheduleRange(text: string, observed: number) {
  const match = range.exec(text);
  if (!match || range.test(text.slice(match.index + match[0].length))) return null;
  // Resolve distant month/day ranges too, so unrelated seasons do not count as ambiguous.
  const times = period(match, observed, 183);
  return times && { ...times, timedStart: !!match[4], timedEnd: !!match[9] };
}

function relatedProduct(title: string, name: string) {
  const normalize = (value: string) => identityToken(value).replaceAll('유아차', '유모차')
    .replaceAll('힙시트', '아기띠').replace(/(?:아기|베이비|신생아)?체육관/g, '플레이짐');
  const target = normalize(title);
  const token = normalize(name.replace(/(?:[\d,]+원|기간|오픈|마감|구매하기|베이비하우스|영통|안내|판매|상품|할인|특가)/g, ''));
  const categories = token.match(kinds);
  if (categories) return categories.some(kind => target.includes(kind)) && !!token.replace(kinds, '');
  if (token.includes('트립트랩')) return target.includes('하이체어');
  // Seller schedules often omit the category after a brand and model.
  return /^시크.+/.test(token) || brands.some(group => group.aliases.some(alias => token.startsWith(alias) && token.length > alias.length));
}

function* sellerOffers(text: string, title: string) {
  // Only associate adjacent rows within one heading and one captured region.
  for (const section of text.normalize('NFKC').split(/(?=\b(?:OPEN|SOON)\b)|\n\s*\n/i)) {
    const rows = section.split(/\n|\s+\/\s+|\|/).map(row => row.trim()).filter(Boolean);
    for (const [i, row] of rows.entries()) {
      if (unrelated.test(row)) continue;
      const name = row.replace(range, '').replace(campaign, '').replace(/\d{1,2}[./]\d{1,2}/g, '');
      if (!relatedProduct(title, name)) continue;
      if (range.test(row)) {
        yield row;
        continue;
      }
      const before = rows[i - 1] ?? '';
      const after = rows[i + 1] ?? '';
      const heading = rows[i - 2] ?? '';
      if (unrelated.test(before) || unrelated.test(heading) && range.test(before) && !campaign.test(before)) continue;
      const adjacent = [before, after].filter(line => range.test(line) &&
        !identityToken(line.replace(range, '').replace(campaign, '').replace(/기간/g, '')));
      if (adjacent.length === 1) yield adjacent[0];
      else {
        const partial = !range.test(before) && (campaign.test(before) ||
          campaign.test(heading) && /\d+[./]\d+/.test(before));
        if (adjacent.length || campaign.test(row) || partial) yield null;
      }
    }
  }
}

export function storedSellerProductEvidence(region: ProductRegion, capture: SellerCapture | null, nowMs: number): SellerProductEvidence {
  if (!capture) return 'absent';
  const listing = purchaseListingPeriod({ url: region.source, text: region.text, hash: region.digest,
    observed_at: new Date(nowMs).toISOString() });
  const post = scheduleRange((listing?.quote ?? region.text).normalize('NFKC'), nowMs);
  let result: SellerProductEvidence = 'absent';
  for (const raw of capture.sellerTexts) {
    for (const schedule of sellerOffers(raw, region.title)) {
      const seller = schedule && scheduleRange(schedule, capture.sellerObservedAtMs);
      if (!post || !seller) {
        result = 'ambiguous';
        continue;
      }
      if (kstDay(post.start) !== kstDay(seller.start) || kstDay(post.end) !== kstDay(seller.end)) continue;
      if (post.timedStart && seller.timedStart && post.start !== seller.start ||
          post.timedEnd && seller.timedEnd && post.end !== seller.end) continue;
      return 'matched';
    }
  }
  return result;
}

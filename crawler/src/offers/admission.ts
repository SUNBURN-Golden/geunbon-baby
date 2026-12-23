import { hasLabeledPrice, identityToken, isSocialOfferHost, offerSourceClosed, purchaseListingPeriod, purchaseListingUrl,
  writtenOfferTiming, type PurchaseLinkEvidence } from '../../../shared/deal-price-evidence';
import type { OfferCategory } from '../../../shared/verified-offer';
import { pangpangPost } from '../../lib/external/pangpang';
import { kstDate, kstWeek } from '../../lib/kst';
import { campaignDenied, offerCampaign, offerClueFailures, type CatalogSnapshot, type ProductRegion } from './evidence';

export type ProductFamily = OfferCategory | 'mobile' | 'bundle' | 'other';
const families: [ProductFamily, RegExp][] = [
  ['mobile', /모빌|\b(?:baby|crib|nursery|musical)\s+mobile\b/i],
  ['play_gym', /(?:아기|베이비|신생아)?\s*체육관|플레이\s*짐|\b(?:play|baby)\s*gym\b/i],
  ['carrier', /아기\s*띠|힙\s*시트|\b(?:baby\s*carrier|hip\s*seat)\b/i],
  ['bouncer', /바운서|\bbouncer\b/i],
  ['high_chair', /하이\s*체어|트립\s*트랩|\b(?:tripp\s*trapp|high\s*chair)\b/i],
  ['car_seat', /카\s*시트|\bcar\s*seat\b/i],
  ['stroller', /유모차|유아차|\b(?:stroller|pushchair|pram)\b/i],
];
const excluded = /세제|립\s*밤|클렌저|클렌져|오일|로션|물티슈|기저귀|분유|일반\s*장난감|detergent|lip\s*balm|cleanser|baby\s*oil/i;
const accessory = /커버|거치대|컵홀더|라이너|쿠션|발판|트레이|어댑터|액세서리|악세서리|전용\s*가방|장난감|완구|\b(?:covers?|holders?|liners?|toys?|accessor(?:y|ies))\b/i;
const bundle = /번들|패키지|세트|묶음|본품\s*포함|\bbundle\b|\s\+\s/i;
const productTitle = (region: ProductRegion) => (region.title || region.text.split('\n')[0]).normalize('NFKC');

// A parent's frontier category or a brand in a seller footer cannot establish
// product identity. Use the visible title, then exact catalog/model fields.
export function productFamily(region: ProductRegion, catalog: CatalogSnapshot | null): ProductFamily {
  const title = productTitle(region);
  const fields = region.text.split('\n').filter(line => /^(?:브랜드|모델명?|상품명|brand|model|product)\s*[:：]/i.test(line));
  const product = [title, ...fields].join('\n');
  const named = families.find(([, pattern]) => pattern.test(product))?.[0];
  const token = identityToken(product);
  const match = catalog?.models.find(row => token.includes(identityToken(row.brand)) && token.includes(identityToken(row.name)));
  const family = named ?? match?.category;
  if (!family) return 'other';
  return bundle.test(title) ? 'bundle' : family;
}

const titleOnly = (region: ProductRegion) => region.text.replace(/^\[상품\] /, '').trim() === productTitle(region);

export function hasCampaignContext(region: ProductRegion, family: ProductFamily) {
  if (offerCampaign(region)) return true;
  return family !== 'other' && !!pangpangPost(region.source) && purchaseListingUrl(region.source) &&
    !campaignDenied(region) && region.badge?.value !== 'closed' && !offerSourceClosed(region.text) && !titleOnly(region);
}

// An omitted year can leave the shared parser without a deadline outside
// the observed period. Compare calendar days only for rejection, never proof.
function pangpangScheduleGate(text: string, now: number) {
  const today = kstDate(now).slice(5);
  // Keep adjacent December and January in calendar order across New Year.
  const order = (date: string) => {
    const [month, day] = date.split(/[-/]/).map(Number);
    const offset = today.startsWith('12-') && month === 1 ? 12 : today.startsWith('01-') && month === 12 ? -12 : 0;
    return (month + offset) * 100 + day;
  };
  const sunday = order(kstDate(kstWeek(now).end - 1).slice(5));
  const schedule = /^(?:기간\s*:?\s*)?(\d{1,2}\/\d{1,2})(?:\s*\([월화수목금토일](?:요일)?\))?\s*(?:[~–—-]\s*(\d{1,2}\/\d{1,2})(?:\s*\([월화수목금토일](?:요일)?\))?|오픈)$/gm;
  for (const [, from, to] of text.normalize('NFKC').matchAll(schedule)) {
    const start = order(from);
    if (to && order(to) < order(today) && start <= order(to)) return 'ended';
    if (start > sunday) return 'future_week';
  }
}

export function admissionGates(region: ProductRegion, catalog: CatalogSnapshot | null, now: number,
  proof?: PurchaseLinkEvidence, purchaseFailure?: string) {
  const linked = !!proof || !!purchaseFailure;
  const family = productFamily(region, catalog);
  const title = productTitle(region);
  const gates = new Set<string>();
  if (excluded.test(title) || family === 'other') gates.add('non_target_product');
  if (accessory.test(title) && !/본품\s*포함|본품\s*\+/.test(title)) gates.add('accessory_only');
  if (family === 'bundle' && /\[항목\]|구성품\s*(?:가격|단가)/.test(region.text) &&
      !/^(?:전체|총액|세트|묶음|번들)\s*(?:공구가|판매가|공동구매가)/m.test(region.text)) gates.add('bundle_total_missing');
  if (!hasCampaignContext(region, family) && !proof) gates.add('no_campaign');
  const observed = new Date(now).toISOString();
  const timing = writtenOfferTiming(region.text, observed);
  const clues = offerClueFailures(region.text, timing);
  if (clues.includes('missing_offer_price')) gates.add('missing_offer_price');
  else if (purchaseListingUrl(region.source) && !region.sellers.some(url =>
    new URL(url).origin !== new URL(region.source).origin && !isSocialOfferHost(new URL(url).hostname))) gates.add('purchase_link_missing');
  if (linked && !hasLabeledPrice(region.text, true)) gates.add('missing_list_price');
  const deadline = proof && purchaseListingPeriod(proof.listing)?.timestamp;
  if (clues.includes('missing_deadline') && !deadline) gates.add('missing_deadline');
  if (deadline && timing.ends.some(at => at !== deadline)) gates.add('deadline_disagreement');
  if (purchaseFailure) gates.add(purchaseFailure);
  if (purchaseListingUrl(region.source) && titleOnly(region)) gates.add('title_only');
  const listing = proof?.listing.text ?? '';
  const starts = proof ? [...timing.starts, ...writtenOfferTiming(listing, observed).starts] : timing.starts;
  if (region.badge?.value === 'closed' || offerSourceClosed(region.text) || offerSourceClosed(listing) ||
    deadline && Date.parse(deadline) < now || timing.ends.some(at => Date.parse(at) < now)) gates.add('ended');
  if (starts.some(at => Date.parse(at) >= kstWeek(now).end) || /다음\s*주\s*(?:시작|오픈)/.test(region.text + '\n' + listing)) gates.add('future_week');
  const listingUrl = proof?.listing.url ?? region.source;
  if (pangpangPost(listingUrl)) {
    const gate = pangpangScheduleGate(proof?.listing.text ?? region.text, now);
    if (gate) gates.add(gate);
  }
  if (region.truncated) gates.add('capture_truncated');
  return [...gates];
}

export type DeferredClue = 'missing_offer_price' | 'missing_deadline';
type AdmissionDecision = { reasons: string[]; blocking: string[]; deferred: DeferredClue[]; allowExtraction: boolean };
const deferrable = (reason: string): reason is DeferredClue =>
  reason === 'missing_offer_price' || reason === 'missing_deadline';

function hasSubstantiveOfferBody(region: ProductRegion, now: number) {
  const normalize = (value: string) => value.normalize('NFKC').replace(/\s+/g, ' ').trim()
    .replace(/^\[(?:상품|항목|주문 가능)\]\s*/, '');
  const title = normalize(productTitle(region));
  // A forwarding listing may contain only the seller, a button and a split period.
  const period = purchaseListingUrl(region.source) ? purchaseListingPeriod({
    text: region.text, observed_at: new Date(now).toISOString(), url: region.source, hash: region.digest,
  }) : null;
  const body = period ? region.text.replace(period.quote, '') : region.text;
  return body.split('\n').some(raw => {
    const text = normalize(raw);
    if (!text || text === title) return false;
    const line = text.replace(/@[\w.]+|\[주문 가능\]|(?:공구\s*)?(?:구매|주문)하기|공구하러\s*가기/gu, '').trim();
    return line !== title && !/^판매\s*소식[.!…]*$/.test(line) && !/^https?:\/\/\S+$/i.test(line) &&
      /[\p{L}\p{N}]/u.test(line);
  });
}

export function admissionDecision(region: ProductRegion, catalog: CatalogSnapshot | null, now: number,
  proof?: PurchaseLinkEvidence, purchaseFailure?: string): AdmissionDecision {
  const reasons = admissionGates(region, catalog, now, proof, purchaseFailure);
  const blocked = { reasons, blocking: reasons, deferred: [], allowExtraction: false };
  if (!reasons.every(deferrable)) return blocked;
  if (reasons.length) {
    const family = productFamily(region, catalog);
    if (proof || purchaseFailure || region.locator === 'caption' || isSocialOfferHost(new URL(region.source).hostname) ||
        !hasCampaignContext(region, family) || family === 'other') return blocked;
    if (reasons.includes('missing_deadline') && /수량\s*소진\s*시/.test(region.text.normalize('NFKC'))) return blocked;
    if ((reasons.length === 2 || purchaseListingUrl(region.source) && reasons.includes('missing_offer_price')) &&
        !hasSubstantiveOfferBody(region, now)) return blocked;
  }
  return { reasons, blocking: [], deferred: reasons, allowExtraction: true };
}

import { hasLabeledPrice, identityToken, isSocialOfferHost, offerSourceClosed, purchaseListingPeriod, purchaseListingUrl,
  writtenOfferTiming, type PurchaseLinkEvidence } from '../../../shared/deal-price-evidence';
import type { OfferCategory } from '../../../shared/verified-offer';
import { brandAliasEntries } from '../../lib/extract';
import { pangpangPost } from '../../lib/external/pangpang';
import { kstDate, kstWeek } from '../../lib/kst';
import { campaignDenied, offerCampaign, offerClueFailures, type CatalogSnapshot, type ProductRegion } from './evidence';

export type ProductFamily = OfferCategory | 'mobile' | 'bundle' | 'other';
const families: [ProductFamily, RegExp][] = [
  ['mobile', /(?<!플레이)모빌|\b(?:baby|crib|nursery|musical)\s+mobile\b/i],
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

// Keep admission-only spellings out of caption extraction and price verification.
const extraAliases = {
  Daiichi: ['다이치'], Habebrix: ['하베브릭스'], Lovevery: ['러브에버리'], Britax: ['브라이택스'],
};
const word = String.raw`[\p{L}\p{M}\p{N}_]`;
const particle = '(?:에서|으로|은|는|이|가|을|를|과|와|도|만|의|에|로)?';
const bounded = (pattern: string) => new RegExp(`(?<!${word})(?:${pattern})(?!${word})`, 'u');
const literal = (text: string) => text.normalize('NFKC').toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

type BrandGroup = { aliases: string[]; pattern: RegExp };

export function admissionAliasIndex(
  entries: ReturnType<typeof brandAliasEntries> = [...brandAliasEntries(), ...Object.entries(extraAliases)],
) {
  const groups = new Map<string, { key: string; pattern: string }[]>();
  const owners = new Map<string, string | null>();
  for (const [brand, forms] of entries) {
    const aliases = groups.get(brand) ?? [];
    groups.set(brand, aliases);
    for (const form of [brand, ...forms]) {
      const parts = typeof form === 'string' ? [form] : form;
      const key = identityToken(parts.join(''));
      if (!key) continue;
      if (!owners.has(key)) owners.set(key, brand);
      else if (owners.get(key) !== brand) owners.set(key, null);
      const pattern = parts.map(literal).join('[ \\t]*') + (/[가-힣]/u.test(key) ? particle : '');
      aliases.push({ key, pattern });
    }
  }
  const index = new Map<string, BrandGroup>();
  for (const [brand, forms] of groups) {
    const unique = forms.filter(form => owners.get(form.key) === brand);
    const aliases = [...new Set(unique.map(form => form.key))];
    const pattern = bounded([...new Set(unique.map(form => form.pattern))].join('|'));
    const group = { aliases, pattern };
    for (const key of aliases) index.set(key, group);
  }
  return index;
}

const aliasIndex = admissionAliasIndex();
const brandGroups = [...new Set(aliasIndex.values())];

const productField = /^(?:(브랜드|brand)|(모델명?|model)|(상품명|product))\s*[:：]/i;

function* productParts(text: string) {
  for (const component of text.split(bundle)) {
    let lines: string[] = [];
    const seen = new Set<string>();
    for (const line of component.split('\n')) {
      const label = productField.exec(line);
      if (label) {
        const field = label[1] ? 'brand' : label[2] ? 'model' : 'product';
        if (seen.has(field)) {
          yield lines.join('\n');
          lines = [];
          seen.clear();
        }
        seen.add(field);
      }
      lines.push(line);
    }
    yield lines.join('\n');
  }
}

function catalogFamily(product: string, catalog: CatalogSnapshot | null): ProductFamily | undefined {
  if (!catalog) return;
  const text = product.normalize('NFKC').toLowerCase();
  const token = identityToken(text);
  const candidates = catalog.models.filter(row => token.includes(identityToken(row.name)));
  if (!candidates.length) return;
  const categories = new Set<OfferCategory>();
  // Brand and model fields may describe one product, never bridge bundle components.
  for (const part of productParts(text)) {
    const brands = brandGroups.filter(group => group.pattern.test(part));
    if (brands.length > 1) continue;
    const matchedBrands = new Set<BrandGroup | string>();
    const matches = new Set<OfferCategory>();
    for (const row of candidates) {
      const brand = identityToken(row.brand);
      const name = identityToken(row.name);
      if (!brand || !name) continue;
      const group = aliasIndex.get(brand);
      if (brands.length && brands[0] !== group) continue;
      const model = [...name].join(String.raw`[^\p{L}\p{N}\n]*`);
      const standalone = group ? brands.length === 1 : bounded(literal(row.brand)).test(part);
      // A registered name can itself contain a numbered brand (에그3 디럭스).
      const registered = row.name.normalize('NFKC').toLowerCase();
      const embedded = group?.aliases.some(alias => new RegExp(`(?<!${word})${alias}(?=\\d)`, 'u').test(registered));
      const joined = group?.aliases.some(alias => /^[가-힣]+$/u.test(alias) && bounded(alias + model).test(part));
      if (!joined && !((standalone || embedded) && bounded(model).test(part))) continue;
      matchedBrands.add(group ?? brand);
      matches.add(row.category);
    }
    if (matchedBrands.size === 1) {
      for (const category of matches) categories.add(category);
    }
  }
  if (categories.size === 1) return [...categories][0];
  if (categories.size && bundle.test(product.split('\n')[0])) return 'bundle';
}

// A parent's frontier category or a brand in a seller footer cannot establish
// product identity. Use the visible title, then exact catalog/model fields.
export function productFamily(region: ProductRegion, catalog: CatalogSnapshot | null): ProductFamily {
  const title = productTitle(region);
  const fields = region.text.split('\n').filter(line => productField.test(line));
  const product = [title, ...fields].join('\n');
  const named = families.find(([, pattern]) => pattern.test(product))?.[0];
  const family = named ?? catalogFamily(product, catalog);
  if (!family) return 'other';
  return bundle.test(title) ? 'bundle' : family;
}

const titleOnly = (region: ProductRegion) => region.text.replace(/^\[상품\] /, '').trim() === productTitle(region);

export function hasCampaignContext(region: ProductRegion, family: ProductFamily) {
  if (offerCampaign(region)) return true;
  return family !== 'other' && !!pangpangPost(region.source) && purchaseListingUrl(region.source) &&
    !campaignDenied(region) && region.badge?.value !== 'closed' && !offerSourceClosed(region.text) && !titleOnly(region);
}

const pangpangSchedule = /^(?:기간\s*:?\s*)?(\d{1,2}\/\d{1,2})(?:\s*\([월화수목금토일](?:요일)?\))?\s*(?:[~–—-]\s*(\d{1,2}\/\d{1,2})(?:\s*\([월화수목금토일](?:요일)?\))?|오픈)$/gm;
const moadeDate = String.raw`(\d{1,2}\/\d{1,2})(?:\s*\([월화수목금토일](?:요일)?\))?`;
const moadeSchedule = new RegExp(
  String.raw`공구\s*기간\s*:?\s*${moadeDate}\s*[~–—-]\s*${moadeDate}(?![\d/])` +
  String.raw`|^(?:\d+일\s*후\s*오픈\s*·\s*)?${moadeDate}\s*오픈$`, 'gm',
);

// An omitted year can leave the shared parser without a deadline outside
// the observed period. Compare calendar days only for rejection, never proof.
function listingScheduleGate(text: string, now: number, source: 'pangpang' | 'moade'): 'ended' | 'future_week' | undefined {
  const schedule = source === 'pangpang' ? pangpangSchedule : moadeSchedule;
  const current = kstDate(now);
  const today = current.slice(5);
  // Keep adjacent December and January in calendar order across New Year.
  const order = (date: string) => {
    const [month, day] = date.split(/[-/]/).map(Number);
    const offset = today.startsWith('12-') && month === 1 ? 12 : today.startsWith('01-') && month === 12 ? -12 : 0;
    if (source === 'moade') {
      const year = Number(current.slice(0, 4)) + offset / 12;
      if (month < 1 || month > 12 || day < 1 || day > new Date(Date.UTC(year, month, 0)).getUTCDate()) return NaN;
    }
    return (month + offset) * 100 + day;
  };
  const sunday = order(kstDate(kstWeek(now).end - 1).slice(5));
  for (const [, from, to, opening] of text.normalize('NFKC').matchAll(schedule)) {
    const start = order(from ?? opening);
    if (Number.isNaN(start)) continue;
    if (to) {
      const end = order(to);
      if (Number.isNaN(end)) continue;
      if (end < order(today) && start <= end) return 'ended';
    }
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
  const source = pangpangPost(listingUrl) ? 'pangpang' :
    new URL(listingUrl).hostname === 'moade.app' && purchaseListingUrl(listingUrl) ? 'moade' : undefined;
  if (source) {
    const gate = listingScheduleGate(proof?.listing.text ?? region.text, now, source);
    if (gate) gates.add(gate);
  }
  if (region.truncated) gates.add('capture_truncated');
  return [...gates];
}

export type DeferredClue = 'missing_offer_price' | 'missing_deadline';
export type AdmissionDecision = { reasons: string[]; blocking: string[]; deferred: DeferredClue[]; allowExtraction: boolean };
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

export type SellerProductEvidence = 'matched' | 'absent' | 'ambiguous';

const genericKind = /유모차|유아차|카시트|아기띠|힙시트|바운서|하이체어|플레이짐|(?:아기|베이비|신생아)?체육관|모빌/g;

export function isPangpangCategoryOnlyTitle(region: ProductRegion) {
  if (!pangpangPost(region.source) || !purchaseListingUrl(region.source)) return false;
  const title = productTitle(region).replace(/\s+/g, '').replace(/^\[상품\]/, '')
    .replace(/^(?:영통)?베이비하우스/, '');
  const rest = title.replace(genericKind, '');
  return rest !== title && /^[·ᆞ・/,|&+–—-]*$/.test(rest);
}

export function applyPangpangTitleGate(admission: AdmissionDecision, region: ProductRegion,
  evidence: SellerProductEvidence): AdmissionDecision {
  if (!admission.allowExtraction || evidence !== 'absent' || !isPangpangCategoryOnlyTitle(region)) return admission;
  return {
    reasons: [...admission.reasons, 'category_only_title'],
    blocking: ['category_only_title'],
    deferred: [],
    allowExtraction: false,
  };
}

export function blockEndedAdmission(admission: AdmissionDecision): AdmissionDecision {
  return {
    reasons: [...new Set([...admission.reasons, 'ended'])],
    blocking: [...new Set([...admission.blocking, 'ended'])],
    deferred: [],
    allowExtraction: false,
  };
}

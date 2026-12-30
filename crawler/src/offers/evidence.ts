import { threadsPost } from '../../../shared/threads-url';
import { threadsPostBody } from '../deal-prices/threads';
import { createHash } from 'node:crypto';
import { filterText } from '../../../shared/privacy-rules';
import { catalogIdentity, metadataFields, OFFER_CATEGORIES, offerImage, offerText, offerUrl, sellerHandle,
  type Availability, type MetadataReading, type OfferCategory, type OfferFacts } from '../../../shared/verified-offer';
import { offerSourceClosed, assessPriceEvidence, displayExclusion, filterOfferCapture, hasLabeledPrice, writtenOfferTiming, metadataStart, evidenceDeadlinePrecision,
  isSocialOfferHost, purchaseListingUrl, type PriceEvidence } from '../../../shared/deal-price-evidence';
import { decodeEntities, parseHtml, selectAll, type El } from '../../lib/external/parse';
import { ParseBudget } from '../../lib/external/parse-budget';
import { BUNDLE_HINT, outsideProduct, priceRegionText } from '../deepseek-web/page-content';
import type { GeunbonCatalog } from '../deepseek-web/catalog';

export const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export type CatalogRow = { id: string; brand: string; name: string; category: OfferCategory; source_url?: string };
export type CatalogSnapshot = { revision: string; models: CatalogRow[] };
export function catalogSnapshot(value: unknown): CatalogSnapshot | null {
  if (!Array.isArray(value) || !value.length) return null;
  const models: CatalogRow[] = [];
  const ids = new Set<string>();
  for (const item of value) {
    if (!item || typeof item !== 'object' || !offerText(item.id, 160) || !offerText(item.brand, 120) || !offerText(item.name, 160)
      || typeof item.category !== 'string' || ids.has(item.id)) return null;
    ids.add(item.id);
    if (OFFER_CATEGORIES.some(category => item.category === category))
      models.push({ id: item.id, brand: item.brand, name: item.name, category: item.category, source_url: offerUrl(item.source_url) ?? undefined });
  }
  models.sort((a, b) => a.id.localeCompare(b.id));
  return models.length ? { revision: hash(catalogIdentity(models)), models } : null;
}

const norm = (value: string) => value.normalize('NFKD').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
const brandNames: Record<string, string[]> = { silvercross: ['실버크로스'], stokke: ['스토케'], babybjorn: ['베이비뵨'], artipoppe: ['아티포페'], habebriks: ['하베브릭스'] };
const matching = (text: string, aliases: string[]) => aliases.some(alias => norm(alias).length >= 2 && norm(text).includes(norm(alias)));
const ENDED = /^(?:공구\s*)?(?:종료|판매\s*종료|마감|품절|closed|sold out)(?:되었습니다)?[.!]?$/i;
const SCHEDULED = /(?:오픈\s*예정|판매\s*예정|coming soon)/i;
const ONGOING = /(?:상시\s*(?:공구|판매|구매|진행)|(?:공구|판매)\s*상시|until sold out)/i;
const OPEN = /^(?:공구\s*)?(?:오픈|진행\s*중|판매\s*중|open)[.!]?$/i;
export type ProductRegion = {
  locator: string; title: string; text: string; links: string[]; sellers: string[]; source: string;
  purchaseLinks?: string[];
  badge: { value: Availability; locator: string } | null;
  digest: string; truncated: boolean; image: string | null;
};

const hidden = (node: El) => ['script', 'style', 'template', 'noscript', 'nav', 'aside', 'footer', 'form', 'head', 'header'].includes(node.tag) || outsideProduct(node)
  || 'hidden' in node.attrs || node.attrs['aria-hidden'] === 'true' || /display\s*:\s*none|visibility\s*:\s*hidden/i.test(node.attrs.style ?? '');
function visible(node: El) {
  for (let parent: El | null = node; parent; parent = parent.parent) if (hidden(parent)) return false;
  return true;
}
function textOf(node: El | string): string {
  if (typeof node === 'string') return decodeEntities(node);
  if (hidden(node)) return '';
  const text = node.children.map(textOf).join('');
  return /^(?:div|h[1-6]|ul|li|p|br|td|tr|dd|dt|section|article|time|span)$/.test(node.tag) ? `\n${text}\n` : text;
}
const clean = (text: string, limit: number) => text.split(/\r?\n/).map(line => filterText(line, limit)).filter(line => line && !line.includes('[redacted]')).join(' ');
const classify = (text: string): Availability | null => ENDED.test(text) ? 'closed' : SCHEDULED.test(text) ? 'scheduled' : ONGOING.test(text) ? 'ongoing' : OPEN.test(text) ? 'open' : null;
const heading = 'h1,h2,h3,[itemprop=name],.item_name,.product-title';
const html4Transitional = /^\s*<!DOCTYPE HTML PUBLIC\s+"-\/\/W3C\/\/DTD HTML 4\.01 Transitional\/\/EN"\s+"http:\/\/www\.w3\.org\/TR\/html4\/loose\.dtd"\s*>/i;
function parseOfferDocument(html: string) {
  // Official storefronts include inline icon paths longer than the default tag limit.
  return parseHtml(html.replace(html4Transitional, '<!doctype html>'), new ParseBudget(undefined, undefined, 32 * 1024));
}

function safeLink(value: string | undefined, base: string) {
  try { return value ? offerUrl(new URL(value, base).href) : null; } catch { return null; }
}
function sellerUrl(url: string) {
  const target = new URL(url);
  if (/(?:^|\.)instagram\.com$/.test(target.hostname) && /^\/[a-z\d._]+$/i.test(target.pathname) &&
    !/^\/(?:stories|p|reels?|accounts|explore)$/i.test(target.pathname))
    return `https://www.instagram.com${target.pathname.toLowerCase()}`;
  if (/(?:^|\.)threads\.(?:com|net)$/.test(target.hostname) && /^\/@[a-z\d._]+$/i.test(target.pathname)) return `https://www.threads.net${target.pathname.toLowerCase()}`;
  if (/^(?:m\.)?smartstore\.naver\.com$/.test(target.hostname) && /^\/[a-z\d_-]+(?:\/products\/\d+)?$/i.test(target.pathname))
    return `https://smartstore.naver.com/${target.pathname.split('/')[1].toLowerCase()}`;
  if (target.origin === 'https://09pangpang.com' && /^\/account\/\d+$/.test(target.pathname)) return url;
  return null;
}
const purchaseLabel = /^(?:공구\s*)?(?:구매\s*(?:하러\s*가기|링크|바로가기|하기)|공구\s*(?:하러\s*가기|링크|참여하기)|buy\s*now|shop\s*now)(?:\s*[↗→›>])?$/i;
function purchaseDestination(link: El, source: string, pageUrl: string) {
  if ('disabled' in link.attrs || link.attrs['aria-disabled'] === 'true' || !purchaseLabel.test(clean(textOf(link), 120))) return null;
  const url = safeLink(link.attrs.href, pageUrl);
  if (!url || new URL(url).origin === new URL(source).origin || isSocialOfferHost(new URL(url).hostname)) return null;
  return url;
}
function region(source: string, pageUrl: string, locator: string, title: string, raw: string, nodes: El[], shared: El[], image: string | null): ProductRegion {
  const all = [...nodes, ...shared];
  const links = [...new Set(all.flatMap(node => selectAll(node, 'a[href]').filter(visible).map(link => safeLink(link.attrs.href, pageUrl))).filter((link): link is string => !!link))];
  const sellerNodes = all.flatMap(node => selectAll(node, 'a[href]').filter(visible));
  const purchaseLinks = purchaseListingUrl(source)
    ? [...new Set(nodes.flatMap(node => selectAll(node, 'a[href]').filter(visible))
      .flatMap(link => purchaseDestination(link, source, pageUrl) ?? []))] : [];
  const sellers = [...new Set([sellerUrl(source), ...sellerNodes.flatMap(link => {
    const url = safeLink(link.attrs.href, pageUrl);
    if (!url) return [];
    if (/(?:^|\s)seller(?:\s|$)|publisher|merchant/i.test(`${link.attrs.rel ?? ''} ${link.attrs.itemprop ?? ''} ${link.attrs.class ?? ''}`) || 'data-seller' in link.attrs)
      return [sellerUrl(url) ?? url];
    return sellerUrl(url) ?? [];
  })].filter((seller): seller is string => !!seller))];
  const badges = all.flatMap((node, group) => selectAll(node, 'span,[data-offer-status],[itemprop=availability]').filter(item => visible(item) && (item.attrs.class?.includes('text-status') || 'data-offer-status' in item.attrs || item.attrs.itemprop === 'availability')).flatMap((item, index) => {
    const value = classify(clean(item.attrs['data-offer-status'] ?? textOf(item), 160));
    return value ? [{ value, locator: `${locator}:${group < nodes.length ? 'product' : 'shared'}:${group}:${index}` }] : [];
  }));
  const badge = badges.find(item => item.value === 'closed') ?? badges[0] ?? null;
  // Only explicitly global dates/status/seller identifiers can be shared.
  const common = shared.flatMap(node => priceRegionText(node).split('\n')).map(line => line.trim())
    .filter(line => /^(?:(?:공구|공동\s*구매|판매)\s*)?(?:마감|종료|시작|오픈|기간|deadline|ends at|offer period|@)/i.test(line));
  const lines = [...raw.split(/\r?\n/), ...common]
    .map(line => filterText(line, 3601).replace(/\s+/g, ' ')).filter(line => line && !line.includes('[redacted]') &&
      !/고객\s*센터|사업자\s*(?:등록|번호|정보)|통신판매업|대표자|공구\s*문의|\b\d{3}-\d{2}-\d{5}\b/.test(line));
  if (badge?.value === 'closed' && !lines.includes('공구 종료')) lines.unshift('공구 종료');
  const evidence = lines.join('\n');
  const text = filterOfferCapture(evidence.slice(0, 3600));
  return { locator, title, text, links, sellers, source, badge, truncated: evidence.length > 3600, image, purchaseLinks,
    digest: hash([text, locator, badge, links, sellers, image, purchaseLinks, 'product-region@3']) };
}

/** Walk explicit product containers first. A heading-delimited bundle assigns
 * each text node to exactly one region. Global facts require explicit scope. */
export function prepareProductRegions(html: string, source: string, pageUrl = source): ProductRegion[] {
  const thread = threadsPost(source);
  if (thread) {
    const text = threadsPostBody(html, thread);
    return text ? [socialRegion(source, thread.account, text, null)] : [];
  }
  const root = parseOfferDocument(html);
  const select = (node: El, query: string) => selectAll(node, query).filter(visible);
  const scopes = select(root, '[data-product],[data-product-id],[itemtype],.product-row,.product-card,.product-item,.deal-item,.xans-product-detail')
    .filter(node => 'data-product' in node.attrs || 'data-product-id' in node.attrs || /(?:^|\/)Product$/.test(node.attrs.itemtype ?? '') ||
      /(?:product-row|product-card|product-item|deal-item|xans-product-detail)/.test(node.attrs.class ?? ''));
  const articles = select(root, 'article');
  const main = select(root, 'main')[0] ?? root;
  const blocks = scopes.length ? scopes : articles;
  const regionSet = new Set(blocks);
  const parentInside = (node: El) => {
    for (let parent = node.parent; parent; parent = parent.parent) if (regionSet.has(parent)) return true;
    return false;
  };
  const shared = select(root, '[data-scope=all-products],[data-shared-offer]').filter(node => !parentInside(node));
  const result: ProductRegion[] = [];
  const occurrences = new Map<string, number>();
  const add = (title: string, raw: string, nodes: El[]) => {
    const name = clean(title, 180).slice(0, 180);
    const key = hash(name).slice(0, 16);
    const occurrence = (occurrences.get(key) ?? 0) + 1;
    occurrences.set(key, occurrence);
    const images = nodes.flatMap(node => select(node, 'img,[itemprop=image]')).map(node =>
      node.attrs['data-src'] ?? node.attrs.src ?? node.attrs.content);
    if (blocks.length <= 1 && nodes[0] === main) images.push(selectAll(root, 'meta[property="og:image"]')[0]?.attrs.content);
    const image = images.flatMap(item => {
      try { const safe = item && offerImage(new URL(item, pageUrl).href); return safe ? [safe] : []; } catch { return []; }
    })[0] ?? null;
    result.push(region(source, pageUrl, `product:${key}:${occurrence}`, name, raw, nodes, shared, image));
  };
  const ancestors = (items: El[]) => {
    const parents = new Set<El>();
    for (const item of items) for (let p = item.parent; p && !parents.has(p); p = p.parent) parents.add(p);
    return parents;
  };
  // A nested product supplies its own scope. Never combine it with the
  // enclosing product or another sibling's price/seller/buttons.
  const outer = ancestors(blocks);
  for (const block of blocks.length ? blocks.filter(item => !outer.has(item)) : [main]) {
    const found = select(block, heading);
    const headingSet = new Set(found);
    const headings = found.filter(node => {
      for (let p = node.parent; p && p !== block; p = p.parent) if (headingSet.has(p)) return false;
      return true;
    });
    const first = headings[0];
    const title = first ? clean(textOf(first), 400) : '';
    const collection = BUNDLE_HINT.test(title) && !/(?:패키지|번들|세트)/.test(title);
    const items = collection ? headings.slice(1) : headings.filter(item => item.tag === first.tag);
    if (items.length > 1 || collection && items.length === 1) {
      const cuts = new Set(items);
      const branch = ancestors(items);
      let current: El | undefined;
      // Preserve DOM parents inside each partition, so a later sibling
      // cannot donate a price or a purchase link to the previous item.
      const partition = (node: El) => {
        const pieces = new Map<El, El>();
        const append = (owner: El, child: El | string) => {
          let piece = pieces.get(owner);
          if (!piece) { piece = { ...node, children: [] }; pieces.set(owner, piece); }
          piece.children.push(child);
        };
        for (const child of node.children) {
          if (typeof child !== 'string') {
            if (hidden(child) || shared.includes(child)) continue;
            if (cuts.has(child)) current = child;
            else if (branch.has(child)) {
              for (const [owner, group] of partition(child)) append(owner, group);
              continue;
            }
          }
          if (current) append(current, child);
        }
        return pieces;
      };
      for (const [owner, part] of partition(block)) add(textOf(owner), priceRegionText(part, owner), [part]);
    } else if (first || blocks.length) {
      add(title, priceRegionText(block, first), [block]);
    }
  }
  if (result.length === 1 && new URL(source).hostname === 'moade.app' && purchaseListingUrl(source)) {
    const sticky = select(root, '.dbar a[href]').flatMap(link => purchaseDestination(link, source, pageUrl) ?? []);
    if (sticky.length === 1) {
      const item = result[0];
      item.purchaseLinks = [...new Set([...item.purchaseLinks ?? [], ...sticky])];
      item.digest = hash([item.digest, item.purchaseLinks]);
    }
  }
  // Generic discovery can still see these links. A proof edge is reserved
  // for the sole destination of a single product.
  const owners = new Map<string, number>();
  for (const item of result) for (const url of item.purchaseLinks ?? []) owners.set(url, (owners.get(url) ?? 0) + 1);
  for (const item of result) {
    if (item.purchaseLinks?.length && (item.purchaseLinks.length !== 1 || owners.get(item.purchaseLinks[0]) !== 1)) {
      item.purchaseLinks = [];
      item.digest = hash([item.digest, 'ambiguous_purchase']);
    }
  }
  return result;
}

export function socialRegion(source: string, seller: string, evidence: string, image: string | null): ProductRegion {
  const text = filterOfferCapture(evidence.slice(0, 3600));
  const thread = threadsPost(source);
  const sellers = [thread ? `https://www.threads.net/@${seller}` : `https://www.instagram.com/${seller}`];
  const badge = offerSourceClosed(text)
    ? { value: 'closed' as const, locator: 'caption:status' } : null;
  return { source, title: '', text, locator: 'caption', digest: hash([text, sellers, badge, image]), links: [], sellers, badge, truncated: evidence.length > 3600, image };
}

export function relevant(text: string, catalog: CatalogSnapshot | null, discovery: GeunbonCatalog) {
  return /공구|공동\s*구매|group\s*buy|모음전/.test(text)
    || (catalog?.models ?? []).some(row => matching(text, [row.name, row.brand, ...(brandNames[norm(row.brand)] ?? [])]))
    || discovery.products.some(row => matching(text, [...row.brand_aliases, ...row.search_terms, row.product_line]));
}

const campaignSignal = /공구(?!\s*문의)|공동\s*구매(?!\s*문의)|기획전|모음전|특가전|(?:행사|이벤트|프로모션|할인|특가)\s*기간|기간\s*(?:한정|할인)|한정\s*특가|\bgroup[\s-]*buy\b/i;
export function campaignDenied(region: ProductRegion) {
  return /(?:공구|공동\s*구매)(?:가)?\s*(?:아님|아니|없음|없다)/.test(region.text);
}
export function offerCampaign(region: ProductRegion) {
  return campaignSignal.test(region.text) && !campaignDenied(region);
}

export function offerClueFailures(text: string, timing = writtenOfferTiming(text)) {
  return [...(hasLabeledPrice(text) ? [] : ['missing_offer_price']),
    ...(timing.ends.length ? [] : ['missing_deadline'])];
}

export type Assertion = { value: string; quote: string };
const fields = metadataFields;
export type Extraction = MetadataReading;
export const PROVIDER_SCHEMA = 'offer-extraction@1';
export const METADATA_OUTPUT_SCHEMA = {
  type: 'object', additionalProperties: false, required: fields,
  properties: Object.fromEntries(fields.map(field => [field, { anyOf: [{ type: 'null' }, {
    type: 'object', additionalProperties: false, required: ['value', 'quote'],
    properties: { value: { type: 'string' }, quote: { type: 'string' } },
  }] }])),
};
export function parseExtraction(content: string): Extraction | null {
  let raw: Record<string, unknown>;
  try { raw = JSON.parse(content); } catch { return null; }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).length !== fields.length) return null;
  const facts = {} as Extraction;
  for (const field of fields) {
    const item = raw[field] as Partial<Assertion> | null | undefined;
    if (item !== null && (!item || typeof item !== 'object' || Object.keys(item).length !== 2 || !offerText(item.value, 2048) || !offerText(item.quote, 500))) return null;
    facts[field] = item === null ? null : { value: item.value!, quote: item.quote! };
  }
  return facts;
}
function grounded(field: Assertion | null, text: string) {
  return field && text.includes(field.quote) ? field.value : null;
}
function exactGrounded(field: Assertion | null, text: string) {
  const value = grounded(field, text);
  return field && value && norm(field.quote).includes(norm(value)) ? value : null;
}
export function catalogMatch(extraction: Extraction, region: ProductRegion, snapshot: CatalogSnapshot | null, discovery: GeunbonCatalog) {
  const assertedBrand = grounded(extraction.brand, region.text), assertedModel = grounded(extraction.model, region.text);
  const configuration = exactGrounded(extraction.configuration, region.text);
  if (!snapshot || !assertedBrand || !assertedModel) return { model: null, failure: 'catalog_missing' };
  const rows = snapshot.models.filter(row => {
    const brand = norm(row.brand);
    const aliases = [row.brand, ...(brandNames[brand] ?? []), ...discovery.products.filter(p => norm(p.brand) === brand).flatMap(p => p.brand_aliases)];
    if (!aliases.some(alias => norm(alias) === norm(assertedBrand)) || !matching(extraction.brand!.quote, aliases)) return false;
    if (!norm(extraction.model!.quote).includes(norm(assertedModel))) return false;
    const name = norm(row.name), model = norm(assertedModel);
    return name === model || configuration && (name === norm(model + configuration) || name === norm(model + '세트' + configuration)
      || name.startsWith(model) && matching(row.name, [configuration]) && norm(region.title || extraction.model!.quote).includes(name));
  });
  if (rows.length === 1) return { model: rows[0], failure: null };
  const base = norm(assertedModel);
  const possibleVariants = snapshot.models.filter(row => norm(row.name).startsWith(base));
  return { model: null, failure: rows.length > 1 || possibleVariants.length > 0 ? 'configuration_ambiguous' : 'catalog_missing' };
}

export const emptyExtraction = Object.fromEntries(fields.map(field => [field, null])) as Extraction;
export function evaluateProduct(input: {
  region: ProductRegion; extraction: Extraction | null; verification: Extraction | null; catalog: CatalogSnapshot | null;
  discovery: GeunbonCatalog; checkedAt: string; live: 'live' | 'changed' | 'unavailable'; now: number; priceEvidence: PriceEvidence | null;
}) {
  const { region, catalog, discovery, priceEvidence } = input;
  const observedAt = priceEvidence?.offer?.source.observed_at;
  const reading = (metadata: Extraction | null) => {
    const r = metadata ?? emptyExtraction;
    const match = catalogMatch(r, region, catalog, discovery);
    return { ...match, seller: r.seller && region.sellers.includes(r.seller.value) &&
      (r.seller.quote === r.seller.value || region.text.includes(r.seller.quote)) ? r.seller.value : null,
      offer: r.offer?.value === region.source && (r.offer.quote === region.source || region.text.includes(r.offer.quote)) ? region.source : null,
      start: r.start && region.text.includes(r.start.quote) ? metadataStart(r.start.quote, observedAt) : null };
  };
  const first = reading(input.extraction), second = reading(input.verification);
  const { seller, offer, start, model } = first;
  const assessed = priceEvidence ? assessPriceEvidence(priceEvidence) : null;
  const prices = assessed?.facts;
  const variant = priceEvidence?.official_approval?.variant;
  const failures = new Set<string>();
  if (!input.extraction) failures.add('extraction_unavailable');
  if (input.extraction && !input.verification) failures.add('verification_unavailable');
  if (first.failure) failures.add(first.failure);
  if (!seller) failures.add('seller_unverified');
  if (!offer || input.live !== 'live') failures.add(input.live === 'changed' ? 'source_changed' : 'source_unavailable');
  if (input.extraction?.start && !start || input.verification?.start && !second.start) failures.add('start_unverified');
  if (input.verification && (second.model?.id !== model?.id || second.seller !== seller || second.offer !== offer || second.start !== start)) failures.add('verification_disagrees');
  if (region.truncated) failures.add('capture_truncated');
  if (priceEvidence?.offer) {
    if (priceEvidence.offer.readings.some(r => r?.amount == null || !r.price)) failures.add('missing_offer_price');
    if (priceEvidence.offer.readings.some(r => !r?.deadline) && !priceEvidence.purchase_link?.period_quote) failures.add('missing_deadline');
  }
  if (!priceEvidence?.official && model) failures.add('missing_official_coverage');
  if (assessed && assessed.outcome !== 'verified') failures.add(assessed.outcome);
  if (prices) {
    const exclusion = displayExclusion(prices.deal_price_krw, prices.list_price_krw);
    if (exclusion) failures.add(exclusion);
    if (model && (variant?.site_model_id !== model.id || norm(prices.configuration.model) !== norm(model.name))) failures.add('configuration_mismatch');
    if (start && start >= prices.ends_at) failures.add('schedule_unproven');
  }
  if (region.badge?.value === 'closed' || prices && Date.parse(prices.ends_at) < input.now) failures.add('ended');
  const deadline = priceEvidence ? evidenceDeadlinePrecision(priceEvidence) : null;
  const facts: OfferFacts | null = model && seller && offer && prices && deadline ? {
    ...prices, model_id: model.id, brand: model.brand, model: model.name, category: model.category,
    title: [model.brand, model.name].join(' ').slice(0, 200), seller_url: seller, seller_handle: sellerHandle(seller), source_url: offer,
    starts_at: start, deadline_precision: deadline, availability: start && start > input.checkedAt ? 'scheduled' : prices.orders_open ? 'open' : 'unknown',
    image_url: region.image,
  } : null;
  return { failures: [...failures], facts };
}

export function discoveryLinks(html: string, source: string) {
  const root = parseOfferDocument(html);
  return selectAll(root, 'a[href],loc,link').filter(visible).flatMap((node, index) => {
    const destination = safeLink(node.attrs.href ?? (node.tag === 'loc' || node.tag === 'link' ? clean(textOf(node), 2048) : undefined), source);
    if (!destination || destination === source) return [];
    const label = clean(textOf(node), 400);
    const relation = node.tag === 'loc' ? 'sitemap' : node.tag === 'link' ? 'feed' :
      purchaseListingUrl(source) && purchaseDestination(node, source, source) ? 'purchase_discovery' :
      /(?:^|\s)(?:seller|publisher|merchant)(?:\s|$)/i.test(node.attrs.rel ?? '') || 'data-seller' in node.attrs ? 'seller' : 'link';
    return [{ destination, label, locator: `link:${index + 1}`, relation }];
  });
}

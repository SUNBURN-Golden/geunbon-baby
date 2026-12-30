// Versioned Linux/Worker contract. All validation is pure except Web Crypto hashing.
import { canonicalUrl, filterChanged, filterText } from './privacy-rules';

export const PRICE_VERIFIER = 'deal-prices@2';
export const CODEX_MODEL = 'gpt-6.3-astra';
export const LEGACY_CODEX_MODEL = 'gpt-6.2-sol';
export const PRICE_READERS = [
  { model: CODEX_MODEL, reasoning_effort: 'low' },
  { model: CODEX_MODEL, reasoning_effort: 'low' },
] as const;
export type PriceReader = typeof PRICE_READERS[number];
export const LEGACY_MEDIUM_READER = { model: CODEX_MODEL, reasoning_effort: 'medium' } as const;
export const LEGACY_XHIGH_READER = { model: CODEX_MODEL, reasoning_effort: 'xhigh' } as const;
type VerifierReader = PriceReader | typeof LEGACY_MEDIUM_READER;
export type StoredReader = VerifierReader | typeof LEGACY_XHIGH_READER;
type FixedPair = readonly [StoredReader, VerifierReader];

// Stored pairs can span a rollout. Only the first fixed slot ever used xhigh.
export function storedFixedReader(index: number, effort: unknown): StoredReader | null {
  if (index !== 0 && index !== 1) return null;
  if (effort === PRICE_READERS[index].reasoning_effort) return PRICE_READERS[index];
  if (effort === 'medium') return LEGACY_MEDIUM_READER;
  return index === 0 && effort === 'xhigh' ? LEGACY_XHIGH_READER : null;
}
export const LEGACY_PRICE_MODELS = ['deepseek-flash', 'qwen4-max-preview'] as const;
export const LEGACY_ASTRA_PRICE_MODELS = [CODEX_MODEL, LEGACY_PRICE_MODELS[1]] as const;
export const COLLECTOR_PRICE_VERIFIER = 'deal-prices@3';
// Version 2 has a fixed pair for both pages. Version 3 records each actual
// reader independently, including previous deployments and verifier fallbacks.
type Extractor = typeof CODEX_MODEL | typeof LEGACY_CODEX_MODEL | typeof LEGACY_PRICE_MODELS[0];
export type Reader = Extractor | typeof LEGACY_PRICE_MODELS[1];
export type ReaderPair = [Extractor | StoredReader | null, Reader | StoredReader | null];
export function validReaderModel(index: number, model: unknown): model is Reader {
  return (index === 0 || index === 1) && (model === CODEX_MODEL || model === LEGACY_CODEX_MODEL ||
    model === LEGACY_PRICE_MODELS[0] || index === 1 && model === LEGACY_PRICE_MODELS[1]);
}
// Live responses and cache hits must match the active profile exactly.
export function priceReader(index: number, response: { model?: unknown; reasoning_effort?: unknown }) {
  const reader = PRICE_READERS[index];
  return reader && response.model === reader.model && response.reasoning_effort === reader.reasoning_effort ? reader : null;
}
function matchesReader(value: unknown, reader: StoredReader) {
  return record(value) && Object.keys(value).length === 2 && value.model === reader.model && value.reasoning_effort === reader.reasoning_effort;
}
function validFixedReader(value: unknown, index: number) {
  const reader = record(value) && storedFixedReader(index, value.reasoning_effort);
  return !!reader && matchesReader(value, reader);
}
function validCollectorReader(models: unknown[], index: number) {
  if (validFixedReader(models[index], index)) return true;
  // The old chain could retry verification at xhigh after xhigh extraction.
  return matchesReader(models[index], LEGACY_XHIGH_READER) &&
    (index === 0 || models[0] === null || matchesReader(models[0], LEGACY_XHIGH_READER));
}
export function currentPriceReaders(models: unknown): models is typeof PRICE_READERS {
  return Array.isArray(models) && models.length === 2 && PRICE_READERS.every((reader, i) => matchesReader(models[i], reader));
}
export const OFFICIAL_PRICE_MAX_AGE_MS = 24 * 60 * 60 * 1000;
export const PRICE_TEXT_LIMIT = 3600;
export const configurationFields = ['brand', 'model', 'generation', 'option', 'quantity', 'bundle'] as const;
const isCatalogField = (field: typeof configurationFields[number]) => field === 'brand' || field === 'model';
export function filterOfferCapture(value: string) {
  const text = value.replace(/\r\n?/g, '\n').split('\n')
    .map(line => filterText(line, PRICE_TEXT_LIMIT + 1).replace(/\s+/g, ' ')).filter(Boolean).join('\n');
  return text.length > PRICE_TEXT_LIMIT ? '' : text;
}
export type Configuration = Record<typeof configurationFields[number], string>;
export type Span = { start: number; quote: string };
type CatalogIdentity = Pick<Configuration, 'brand' | 'model'>;
type ConfigurationSpans = Record<keyof Configuration, Span | null> & Record<keyof CatalogIdentity, Span>;
export type Reading = {
  amount: number | null;
  price: Span | null;
  deadline: Span | null;
  orders_open?: Span | null;
  configuration: Configuration | null;
  identity: ConfigurationSpans | null;
};
export type Capture = { url: string; text: string; hash: string; observed_at: string };
export type PurchaseLinkEvidence = {
  listing: Capture; link_url: string; listing_title: string; purchase_title: string; seller_handle: string; period_quote: string | null;
};
type StoredReading = Reading & { run_id?: string };
export type SourceReadings = { source: Capture; readings: [StoredReading | null, StoredReading | null] };
export type PriceVariant = {
  id: string; catalog_id: string; site_model_id?: string; configuration: Configuration; brand_aliases: string[]; model_aliases: string[]; skus: string[];
};
export type OfficialApproval = { id: string; revision: number; variant?: PriceVariant };
export type OfficialPriceScope = OfficialApproval & {
  url: string; brand: string; model: string; approved_at: string; expires_at: string;
};
export const officialScopeKey = (scope: Pick<OfficialPriceScope, 'url' | 'variant'>) =>
  JSON.stringify([scope.url, scope.variant?.id ?? null]);
export type PriceOutcome = 'verified' | 'missing_offer_price' | 'offer_price_disagreement' | 'unsupported_offer_price' |
  'missing_deadline' | 'deadline_disagreement' | 'unsupported_deadline' | 'configuration_mismatch' |
  'missing_official_coverage' | 'missing_list_price' | 'list_price_disagreement' | 'unsupported_list_price' |
  'source_inaccessible' | 'expired_story' | 'provider_retryable';
export type PriceEvidence = ({
  verifier: typeof PRICE_VERIFIER; models: FixedPair | typeof LEGACY_PRICE_MODELS | typeof LEGACY_ASTRA_PRICE_MODELS;
} | {
  verifier: typeof COLLECTOR_PRICE_VERIFIER; models: { offer: ReaderPair | null; official: ReaderPair | null };
}) & {
  offer_url: string;
  offer: SourceReadings | null;
  official: SourceReadings | null;
  official_approval: OfficialApproval | null;
  purchase_link?: PurchaseLinkEvidence;
  failed: 'configuration_mismatch' | 'missing_official_coverage' | 'source_inaccessible' | 'expired_story' | 'provider_retryable' | null;
};
export type VerifiedPrices = {
  deal_price_krw: number; list_price_krw: number; ends_at: string; price_source_url: string;
  list_price_source_url: string; price_checked_at: string; configuration: Configuration; orders_open: boolean;
};
export type PriceResult = { outcome: Exclude<PriceOutcome, 'verified'>; facts?: never } | { outcome: 'verified'; facts: VerifiedPrices };

export const amount = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
export const instant = (v: unknown): v is string => typeof v === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(v) &&
  Number.isFinite(Date.parse(v)) && new Date(v).toISOString() === v;
export function httpsSource(value: unknown, offer = false): value is string {
  if (typeof value !== 'string' || value.length > 1000) return false;
  try {
    const u = new URL(value);
    canonicalUrl(value, offer);
    return u.href === value && u.protocol === 'https:' && !u.username && !u.password && !u.port && !u.hash;
  } catch { return false; }
}
function inaccessibleOfferUrl(value: unknown) {
  if (typeof value !== 'string' || value.length > 2048) return false;
  try {
    const url = new URL(value);
    if (url.href !== value || url.hash) return false;
    url.search = '';
    return httpsSource(url.href);
  } catch { return false; }
}
export async function digest(value: string) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('');
}
export const identityToken = (value: string) => value.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const clean = (v: unknown, max: number): v is string => typeof v === 'string' && v.length > 0 && v.length <= max && !filterChanged(v);
function approvalIdentity(value: Record<string, unknown>) {
  return typeof value.id === 'string' && /^[a-f0-9]{64}$/.test(value.id) &&
    Number.isSafeInteger(value.revision) && Number(value.revision) >= 2;
}
export function isOfficialPriceScope(value: unknown): value is OfficialPriceScope {
  return record(value) && Object.keys(value).length === (value.variant === undefined ? 7 : 8) && approvalIdentity(value) &&
    (value.variant === undefined || isPriceVariant(value.variant)) && httpsSource(value.url) &&
    clean(value.brand, 100) && clean(value.model, 100) && instant(value.approved_at) &&
    instant(value.expires_at) && value.approved_at < value.expires_at;
}
export function isPriceVariant(value: unknown): value is PriceVariant {
  if (!record(value) || Object.keys(value).length !== (value.site_model_id === undefined ? 6 : 7) ||
      value.site_model_id !== undefined && !clean(value.site_model_id, 100) || !clean(value.id, 100) || !clean(value.catalog_id, 100) ||
      !record(value.configuration)) return false;
  const configuration = value.configuration;
  return Object.keys(configuration).length === configurationFields.length &&
    configurationFields.every(field => clean(configuration[field], 100) || !isCatalogField(field) && configuration[field] === '') &&
    [value.brand_aliases, value.model_aliases, value.skus].every(list =>
      Array.isArray(list) && list.length <= 25 && list.every(alias => clean(alias, 100)));
}
function isSpan(value: unknown): value is Span {
  return record(value) && Object.keys(value).length === 2 && Number.isSafeInteger(value.start) && Number(value.start) >= 0 && clean(value.quote, 240);
}
function isReading(value: unknown): value is Reading {
  if (!record(value) || Object.keys(value).length !== (value.orders_open === undefined ? 5 : 6) || !(value.amount === null || amount(value.amount)) ||
      !(value.price === null || isSpan(value.price)) || !(value.deadline === null || isSpan(value.deadline)) ||
      !(value.orders_open == null || isSpan(value.orders_open))) return false;
  if (value.configuration === null) return value.identity === null;
  const config = value.configuration, identity = value.identity;
  return record(config) && record(identity) && Object.keys(config).length === configurationFields.length &&
    Object.keys(identity).length === configurationFields.length &&
    configurationFields.every(field => !isCatalogField(field) && config[field] === '' ? identity[field] === null :
      clean(config[field], 100) && isSpan(identity[field]));
}
export function readProviderReading(value: unknown): Reading | null {
  return isReading(value) ? value : null;
}
async function isCapture(value: unknown, offer: boolean): Promise<boolean> {
  if (!record(value) || Object.keys(value).length !== 4) return false;
  const { url, text, hash, observed_at } = value;
  return httpsSource(url, offer) && clean(text, PRICE_TEXT_LIMIT) &&
    instant(observed_at) && hash === await digest(text);
}
// Only the launcher supplies run IDs. Older captures have none. Equal facts
// and quotes are expected, but the same session cannot supply both readings.
function isStoredReading(value: unknown): value is StoredReading {
  if (!record(value) || !Object.hasOwn(value, 'run_id')) return isReading(value);
  const { run_id, ...reading } = value;
  return typeof run_id === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(run_id) && isReading(reading);
}
function independent([a, b]: (StoredReading | null)[]) {
  if (!a || !b) return true;
  if (a === b) return false;
  if (a.run_id === undefined) return b.run_id === undefined;
  return !!b.run_id && a.run_id !== b.run_id;
}
async function isSource(value: unknown, offer: boolean): Promise<boolean> {
  return value === null || record(value) && Object.keys(value).length === 2 && Array.isArray(value.readings) &&
    value.readings.length === 2 && value.readings.every(reading => reading === null || isStoredReading(reading)) &&
    independent(value.readings) && await isCapture(value.source, offer);
}
export const isSocialOfferHost = (hostname: string) =>
  /(?:^|\.)(?:instagram\.com|cdninstagram\.com|fbcdn\.net|threads\.(?:com|net))\.?$/i.test(hostname);
export function purchaseListingUrl(url: string) {
  const { hostname, pathname } = new URL(url);
  return hostname === '09pangpang.com' && /^\/post\/\d+$/.test(pathname) ||
    hostname === 'moade.app' && /^\/p\/[^/]+$/.test(pathname) ||
    /^(?:www\.)?buyg\.kr$/.test(hostname) && /^\/(?:[^/]+\/)*[^/]+$/.test(pathname);
}
export function uniqueSellerHandle(text: string) {
  const handles = new Set([...text.matchAll(/(?<![\w@])@([a-z\d._]{2,64})(?![a-z\d._])/gi)].map(match => match[1].toLowerCase()));
  return handles.size === 1 ? [...handles][0] : null;
}
const titleText = (value: string) => value.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
function containsTitle(text: string, title: string) {
  const lines = text.split('\n');
  const headings = lines.filter(line => line.startsWith('[상품] '));
  return headings.length ? headings.length === 1 && headings[0] === '[상품] ' + title : lines.includes(title);
}
export function validPurchaseLink(purchase: Pick<Capture, 'url' | 'text'>, link: PurchaseLinkEvidence) {
  return purchaseListingUrl(link.listing.url) && link.listing.url !== purchase.url && link.listing.url !== link.link_url &&
    ![link.link_url, purchase.url].some(url => isSocialOfferHost(new URL(url).hostname) || purchaseListingUrl(url)) &&
    titleText(link.listing_title) === titleText(link.purchase_title) &&
    containsTitle(link.listing.text, link.listing_title) && containsTitle(purchase.text, link.purchase_title) &&
    uniqueSellerHandle(link.listing.text) === link.seller_handle && uniqueSellerHandle(purchase.text) === link.seller_handle;
}

export async function parsePriceEvidence(value: unknown, takeOfferUrls = false): Promise<PriceEvidence | null> {
  if (!record(value) || Object.keys(value).length !== (value.purchase_link === undefined ? 7 : 8) ||
      !(httpsSource(value.offer_url, takeOfferUrls) || value.failed === 'source_inaccessible' && value.offer === null && value.official === null && inaccessibleOfferUrl(value.offer_url)) ||
      ![null, 'configuration_mismatch', 'missing_official_coverage', 'source_inaccessible', 'expired_story', 'provider_retryable'].includes(value.failed as null | string) ||
      !await isSource(value.offer, takeOfferUrls) || !await isSource(value.official, takeOfferUrls) ||
      (value.official === null ? value.official_approval !== null :
        !record(value.official_approval) || Object.keys(value.official_approval).length !== (value.official_approval.variant === undefined ? 2 : 3) ||
        !approvalIdentity(value.official_approval) || value.official_approval.variant !== undefined && !isPriceVariant(value.official_approval.variant))) return null;
  const evidence = value as PriceEvidence;
  if (value.purchase_link !== undefined) {
    const link = value.purchase_link;
    if (!takeOfferUrls || value.verifier !== COLLECTOR_PRICE_VERIFIER || !record(link) || Object.keys(link).length !== 6 ||
        !httpsSource(link.link_url, true) || !clean(link.listing_title, 180) || !clean(link.purchase_title, 180) ||
        typeof link.seller_handle !== 'string' || !/^[a-z\d._]{2,64}$/.test(link.seller_handle) ||
        !(link.period_quote === null || clean(link.period_quote, 500)) ||
        !await isCapture(link.listing, true) || !evidence.offer || !validPurchaseLink(evidence.offer.source, evidence.purchase_link!) ||
        purchaseListingPeriod(evidence.purchase_link!.listing)?.quote !== (evidence.purchase_link!.period_quote ?? undefined)) return null;
  }
  if (value.verifier === PRICE_VERIFIER) {
    const models = value.models;
    const fixed = Array.isArray(models) && models.length === 2 &&
      validFixedReader(models[0], 0) && validFixedReader(models[1], 1);
    if (!fixed && (!Array.isArray(models) || models.length !== 2 || models[1] !== LEGACY_PRICE_MODELS[1] ||
        (models[0] !== CODEX_MODEL && models[0] !== LEGACY_PRICE_MODELS[0]))) return null;
  } else if (value.verifier === COLLECTOR_PRICE_VERIFIER && takeOfferUrls && record(value.models) && Object.keys(value.models).length === 2) {
    // Stored v3 evidence predates effort tracking. Never infer an effort for it.
    const legacy = Object.values(value.models).some(pair => Array.isArray(pair) && pair.some(model => typeof model === 'string'));
    for (const kind of ['offer', 'official'] as const) {
      const source = evidence[kind], models = value.models[kind];
      if (source === null ? models !== null : !Array.isArray(models) || models.length !== 2 ||
        models.some((model, i) => source.readings[i] === null ? model !== null :
          legacy ? !validReaderModel(i, model) : !validCollectorReader(models, i))) return null;
    }
  } else return null;
  if (evidence.offer && evidence.offer.source.url !== evidence.offer_url ||
      evidence.official && (!evidence.offer || evidence.official.source.url === evidence.offer_url)) return null;
  return evidence;
}

function exactSpan(capture: Pick<Capture, 'text'>, span: Span | null): string | null {
  return span && capture.text.slice(span.start, span.start + span.quote.length) === span.quote ? span.quote.normalize('NFKC').trim() : null;
}
function sourceLine(capture: Pick<Capture, 'text'>, span: Span): string {
  const from = capture.text.lastIndexOf('\n', span.start - 1) + 1;
  const next = capture.text.indexOf('\n', span.start + span.quote.length);
  return capture.text.slice(from, next < 0 ? undefined : next).normalize('NFKC').trim();
}
const offerLabel = /^(?:(?:전체|총액|세트|묶음|번들)\s*)?(?:공구\s*가격|공동\s*구매\s*가격|공구가|공동\s*구매가|판매가(?:격)?|group.buy price)\s*[:：]?\s*/i;
const regularLabel = /^(?:정가|정상가(?:격)?|소비자가|공식가|regular price|msrp)\s*[:：]?\s*/i;
const manufacturerPriceLabel = /^\[공식 판매가\]\s*/;
export function officialStorePricePath(url: URL) {
  return !url.search && (
    url.hostname === 'www.bugaboo.com' && /^\/kr-ko\/.+-PM(?:007564|007649)\.html$/.test(url.pathname) ||
    url.hostname === 'www.babybjorn.kr' &&
      /^\/products\/(?:baby-bouncers\/bouncer-(?:bliss|balance-soft)|baby-carriers\/baby-carrier-(?:harmony|one-air|mini))\/?$/.test(url.pathname));
}
const deadlineLabel = /^(?:공구\s*)?(?:마감일(?:시)?|종료일(?:시)?|마감|종료|deadline|ends at)\s*[:：]?\s*/i;
const rangeLabel = /^(?:(?:공동\s*구매|공구|판매)\s*기간|기간(?=\s*[:：]|\s*\[?\s*\d{1,2}\/)|offer period)\s*[:：]?\s*/i;
const closureLine = /^(?:(?:안내|상태|notice|status)\s*[:：]\s*)?(?:(?:공동\s*구매|공구|판매)\s*)?(?:마감(?:\s*(?:됨|완료|되었습니다|했습니다))?|종료(?:\s*(?:됨|완료|되었습니다|했습니다))?|closed|ended)[.!！。]*$/i;
export const withoutStandaloneClosure = (text: string) => text.split('\n').filter(line =>
  !closureLine.test(line.normalize('NFKC').trim().replace(/^\[(.*)\]$/, '$1'))).join('\n');
const completedClosure = /(?:공동\s*구매|공구|판매)\s*(?:마감|종료)\s*(?:됨|완료|되었습니다|했습니다)[.!！。)\]]*$/;
export const offerSourceClosed = (text: string) => text.normalize('NFKC').split('\n').some(line => {
  const trimmed = line.trim();
  return closureLine.test(trimmed.replace(/^\[(.*)\]$/, '$1')) || completedClosure.test(trimmed);
});
function won(text: string): number | null {
  let input = text.replace(/^(?:₩|KRW)\s*/i, '').replace(/\s*(?:원|KRW)$/i, '').replace(/[ \t]/g, '');
  if (!input || input.length > 40) return null;
  const units = { 억: 100_000_000n, 만: 10_000n, 천: 1_000n };
  let total = 0n, previousUnit = 1_000_000_000n;
  while (input) {
    const part = /^(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d+))?(억|만|천)?/.exec(input);
    if (!part) return null;
    const [, integer, fraction = '', multiplier] = part;
    const unit = multiplier ? units[multiplier as keyof typeof units] : 1n;
    if (unit >= previousUnit || fraction && !multiplier) return null;
    const scale = 10n ** BigInt(fraction.length);
    const component = BigInt(integer.replaceAll(',', '') + fraction) * unit;
    if (component % scale) return null;
    total += component / scale;
    previousUnit = unit;
    input = input.slice(part[0].length);
  }
  return total <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(total) : null;
}
const optionRow = '[옵션 행] ';
const productHeading = '[상품] ';
const itemBoundary = /^(?:\[상품\]|\[항목\]|\[옵션 행\]) /;
const accessory = /배송비|할부|추천 상품|거치대|액세서리|악세서리|구성품\s*(?:가격|단가)|단품\s*가격|accessor(?:y|ies)|shipping|installment/i;
const wholeAmount = /^(전체|총액|세트|묶음|번들)\s*/;
function lineContext(capture: Pick<Capture, 'text'>, span: Span) {
  const before = capture.text.slice(0, span.start).split('\n');
  const line = sourceLine(capture, span);
  const item = [...before.slice(0, -1)].reverse().find(value => itemBoundary.test(value)) ?? '';
  const heading = line.startsWith(productHeading) ? line : [...before].reverse().find(value => value.startsWith(productHeading)) ?? '';
  return { line, item, heading, structured: capture.text.startsWith(productHeading) || capture.text.includes('\n' + productHeading) };
}
export function labeledAmount(capture: Pick<Capture, 'url' | 'text'>, reading: Reading, official: boolean, officialPage = false) {
  const quote = exactSpan(capture, reading.price);
  const label = officialPage && quote && manufacturerPriceLabel.test(quote) && officialStorePricePath(new URL(capture.url))
    ? manufacturerPriceLabel : official ? regularLabel : offerLabel;
  if (!quote || !reading.price || !label.test(quote)) return false;
  const { line, item } = lineContext(capture, reading.price);
  const row = line.startsWith(optionRow);
  const cells = row ? line.slice(optionRow.length).split(' | ') : [line];
  const parse = (cell: string) => won(cell.replace(label, '').trim());
  const prices = cells.filter(cell => label.test(cell));
  if (prices.length !== 1 || prices[0] !== quote || parse(quote) !== reading.amount) return false;
  if (row ? cells.some(cell => accessory.test(cell)) : item.startsWith('[항목] ') || item.startsWith(optionRow)) return false;
  if (!row) {
    const lines = capture.text.normalize('NFKC').split('\n');
    if (lines.some(value => label.test(value) && parse(value) !== reading.amount)) return false;
    const index = capture.text.slice(0, reading.price.start).split('\n').length - 1;
    if (accessory.test(lines[index - 1] ?? '') && !wholeAmount.test(quote)) return false;
  }
  return reading.amount !== 0 || !official && wholeAmount.test(quote);
}
export function supportedMetadataAmount(capture: Capture, field: { value: string; quote: string }, official: boolean) {
  const value = field.value.normalize('NFKC').trim();
  const total = won(value.replace(official ? regularLabel : offerLabel, '').trim());
  const start = capture.text.indexOf(field.quote);
  return total !== null && start >= 0 && labeledAmount(capture, {
    amount: total, price: { start, quote: field.quote }, deadline: null, identity: null, configuration: null,
  }, official);
}
export function hasLabeledPrice(text: string, regular = false) {
  const label = regular ? regularLabel : offerLabel;
  let item = '';
  return text.normalize('NFKC').split('\n').some((line, index, lines) => {
    const row = line.startsWith(optionRow);
    if (itemBoundary.test(line)) item = line;
    if (!row && (item.startsWith('[항목] ') || item.startsWith(optionRow) ||
      accessory.test(lines[index - 1] ?? '') && !wholeAmount.test(line))) return false;
    if (row && accessory.test(line)) return false;
    const cells = row ? line.slice(optionRow.length).split(' | ') : [line];
    return cells.some(cell => label.test(cell) && won(cell.replace(label, '').trim()) !== null);
  });
}

/** Pair only visible sibling fields selected by the DOM reader. Never join source lines. */
export function evidenceField(label: string, value: string) {
  if (!label || !value || /[\n|]/.test(label + value)) return null;
  if ([offerLabel, regularLabel].some(pattern => pattern.test(label) && !label.replace(pattern, ''))) {
    return won(value) === null ? null : label + ' ' + value;
  }
  if ([deadlineLabel, rangeLabel].some(pattern => pattern.test(label) && !label.replace(pattern, '')) &&
      /^\[?\d/.test(value)) return label + ' ' + value;
  if (Object.values(labels).some(pattern => pattern.test(label) && !label.replace(pattern, ''))) return label + ' ' + value;
  return null;
}
const writtenDate = /^(\d{4})\s*(?:[-./]|년)\s*(\d{1,2})\s*(?:[-./]|월)\s*(\d{1,2})\s*(?:일)?(?:\s*\([월화수목금토일](?:요일)?\))?(?:[ T]*(오전|오후)?\s*(\d{1,2})(?:(?::(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?)|(?:시(?:\s*(\d{1,2})\s*분)?))\s*(KST|Z|[+-]\d{2}:\d{2})?)?\s*(?:까지)?$/i;
function parseWrittenDate(value: string, endOfDay = true) {
  const m = writtenDate.exec(value.trim());
  if (!m) return null;
  const [, y, month, day, amPm, hour, minute, second, fraction, koreanMinute, zone] = m;
  const date = `${y}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`;
  if (!instant(date + 'T00:00:00.000Z') || amPm && (+hour < 1 || +hour > 12)) return null;
  const inclusiveEnd = hour === undefined && endOfDay;
  const h = amPm ? +hour % 12 + (amPm === '오후' ? 12 : 0) : hour === undefined ? inclusiveEnd ? 23 : 0 : +hour;
  const min = minute ?? koreanMinute;
  const precision = hour === undefined ? 'day' : fraction ? `fraction-${fraction.length}` : second !== undefined ? 'second' : min !== undefined ? 'minute' : 'hour';
  const time = `${String(h).padStart(2, '0')}:${(min ?? (inclusiveEnd ? '59' : '00')).padStart(2, '0')}:${second ?? (inclusiveEnd ? '59' : '00')}`;
  const millis = fraction?.padEnd(3, '0') ?? (inclusiveEnd ? '999' : '000');
  const offset = !zone || zone.toUpperCase() === 'KST' ? '+09:00' : zone.toUpperCase();
  const instantMs = Date.parse(`${date}T${time}.${millis}${offset}`);
  if (h > 23 || !Number.isFinite(instantMs)) return null;
  const timestamp = new Date(instantMs).toISOString();
  return instant(timestamp) ? { timestamp, precision } : null;
}
const rangeSeparator = /\s*[~–—]\s*|\s+-\s+|\s*부터\s*/;
const monthDayRange = /^(\d{1,2})\/(\d{1,2})(?:\s*\([월화수목금토일](?:요일)?\))?(?:\s*[~–—]\s*|\s+-\s+)\s*(\d{1,2})\/(\d{1,2})(?:\s*\([월화수목금토일](?:요일)?\))?$/;
const bracketedRange = /^(?:\[상품\] )?\[([^\[\]\n]+)\](?:[ \t]+(.+))?$/;
function monthDayPeriod(value: string) {
  return monthDayRange.exec((bracketedRange.exec(value)?.[1] ?? value).trim());
}
export function campaignPeriodTitle(value: string) {
  const line = value.normalize('NFKC').trim();
  const heading = bracketedRange.exec(line);
  const title = heading?.[2];
  if (!title || line.startsWith('[상품] ') || !/\p{L}/u.test(title)) return null;
  const period = monthDayRange.exec(heading[1].trim());
  if (!period) return null;
  const [, startMonth, startDay, endMonth, endDay] = period;
  // A leap year validates the written month and day without assigning a campaign year.
  if (!parseWrittenDate(`2000/${startMonth}/${startDay}`, false) || !parseWrittenDate(`2000/${endMonth}/${endDay}`, false)) return null;
  const monthDay = (month: string, day: string) => `${month.padStart(2, '0')}/${day.padStart(2, '0')}`;
  return `[${monthDay(startMonth, startDay)}~${monthDay(endMonth, endDay)}] ${title.replace(/\s+/g, ' ').toLowerCase()}`;
}
function observedPeriod(period: RegExpExecArray, observedAt?: string) {
  if (!instant(observedAt)) return null;
  const [, startMonth, startDay, endMonth, endDay] = period;
  const monthDay = (month: number, day: number) => month * 100 + day;
  const wrapsYear = monthDay(+startMonth, +startDay) > monthDay(+endMonth, +endDay);
  const kst = new Date(Date.parse(observedAt) + 9 * 60 * 60 * 1000);
  const beforeStart = monthDay(kst.getUTCMonth() + 1, kst.getUTCDate()) < monthDay(+startMonth, +startDay);
  const year = kst.getUTCFullYear() - Number(wrapsYear && beforeStart);
  const start = parseWrittenDate(`${year}/${startMonth}/${startDay}`, false);
  const end = parseWrittenDate(`${year + Number(wrapsYear)}/${endMonth}/${endDay}`);
  // The capture must fall inside the written period to anchor an omitted year.
  return start && end && start.timestamp <= observedAt && observedAt <= end.timestamp ? { start, end } : null;
}
function writtenDeadline(value: string | null, observedAt?: string) {
  if (!value) return null;
  if (deadlineLabel.test(value)) return parseWrittenDate(value.replace(deadlineLabel, ''));
  const range = value.replace(rangeLabel, '');
  const period = monthDayPeriod(range);
  if (period) return observedPeriod(period, observedAt)?.end ?? null;
  if (!rangeLabel.test(value)) return null;
  const parts = range.split(rangeSeparator);
  if (parts.length !== 2) return null;
  const start = parseWrittenDate(parts[0], false), end = parseWrittenDate(parts[1]);
  return start && end && start.timestamp <= end.timestamp ? end : null;
}
export function writtenOfferTiming(text: string, observedAt?: string) {
  const lines = text.normalize('NFKC').split('\n').flatMap(line =>
    line.startsWith(optionRow) ? line.slice(optionRow.length).split(' | ') : [line]);
  return {
    starts: lines.flatMap(line => metadataStart(line, observedAt) ?? []),
    ends: lines.flatMap(line => writtenDeadline(line, observedAt)?.timestamp ?? []),
  };
}
export function offerDeadlinePrecision(reading: Reading | null, observedAt?: string) {
  return writtenDeadline(reading?.deadline?.quote.normalize('NFKC').trim() ?? null, observedAt)?.precision ?? null;
}
export function metadataStart(quote: string, observedAt?: string) {
  const line = quote.normalize('NFKC').trim();
  if (rangeLabel.test(line)) {
    const parts = line.replace(rangeLabel, '').split(rangeSeparator);
    return parts.length === 2 ? parseWrittenDate(parts[0], false)?.timestamp ?? null : null;
  }
  const label = /^(?:공구\s*)?(?:시작일(?:시)?|시작|오픈일(?:시)?|오픈|starts at)\s*[:：]\s*/i;
  if (label.test(line)) return parseWrittenDate(line.replace(label, ''), false)?.timestamp ?? null;
  const title = campaignPeriodTitle(line);
  const period = title && monthDayPeriod(title);
  return period ? observedPeriod(period, observedAt)?.start.timestamp ?? null : null;
}
const sameDeadline = (a: NonNullable<ReturnType<typeof writtenDeadline>>, b: NonNullable<ReturnType<typeof writtenDeadline>>) =>
  a.timestamp === b.timestamp && a.precision === b.precision;
// For first-reading diagnostics only. Without a price we can check the
// quoted date, but cannot bind it to a product for final verification.
export function hasFirstReadingDeadline(capture: Capture, reading: Reading): boolean {
  if (reading.price) return supportedDeadline(capture, reading) !== null;
  return writtenDeadline(exactSpan(capture, reading.deadline), capture.observed_at) !== null;
}
function supportedDeadline(capture: Capture, reading: Reading) {
  const span = reading.deadline;
  const quote = exactSpan(capture, span);
  const stated = writtenDeadline(quote, capture.observed_at);
  if (!span || !quote || !stated || !reading.price) return null;
  const context = sourceLine(capture, span);
  const price = lineContext(capture, reading.price);
  const deadline = lineContext(capture, span);
  if (context.startsWith(optionRow) ? context !== price.line :
      deadline.item.startsWith('[항목] ') || deadline.heading !== price.heading) return null;
  const titlePeriod = bracketedRange.exec(context)?.[1];
  if (context !== quote && !(context.startsWith(optionRow) && context.split(' | ').slice(1).includes(quote)) &&
      !(titlePeriod && quote === `[${titlePeriod}]` && monthDayRange.test(titlePeriod.trim()))) return null;
  const lines = capture.text.normalize('NFKC').split('\n').map(line => line.trim())
    .filter(line => !closureLine.test(line) && (deadlineLabel.test(line) || rangeLabel.test(line) || monthDayPeriod(line)));
  return lines.every(line => {
    const other = writtenDeadline(line, capture.observed_at);
    return other && sameDeadline(other, stated);
  }) ? stated : null;
}
const monthDayClose = /^(\d{1,2})\/(\d{1,2})\s*마감$/;
const segmentedPeriod = /^(?:\d{1,2}\/\d{1,2}(?:\s*\([월화수목금토일](?:요일)?\))?)$/;
function deadlineLines(text: string) {
  return text.split('\n').map(line => line.normalize('NFKC').trim())
    .filter(line => !closureLine.test(line) && (deadlineLabel.test(line) || rangeLabel.test(line) || monthDayPeriod(line) || monthDayClose.test(line)));
}
export function purchaseListingPeriod(listing: Capture) {
  if (offerSourceClosed(listing.text)) return null;
  const quotes = listing.text.split('\n');
  const periods: { quote: string; line: string }[] = [];
  for (let i = 0; i < quotes.length; i++) {
    const quote = quotes[i];
    const next = quotes[i + 1]?.normalize('NFKC').trim() ?? '';
    const line = quote.normalize('NFKC').trim();
    const labelOnly = rangeLabel.test(line) && !line.replace(rangeLabel, '');
    const from = i + Number(labelOnly);
    const range = quotes.slice(from, from + 3);
    if (range.length === 3 && segmentedPeriod.test(range[0]) && /^[~–—-]$/.test(range[1]) && segmentedPeriod.test(range[2])) {
      periods.push({ quote: quotes.slice(i, from + 3).join('\n'), line: range.join(' ').normalize('NFKC') });
      i = from + 2;
    } else if (labelOnly && monthDayPeriod(next)) {
      periods.push({ quote: quote + '\n' + quotes[++i], line: next });
    } else if (deadlineLines(line).length) periods.push({ quote, line });
  }
  const ends = periods.map(({ line }) => writtenDeadline(line, listing.observed_at));
  const index = ends.findIndex(value => value !== null);
  const end = ends[index];
  if (!end || periods[index].quote.length > 500) return null;
  const date = new Date(Date.parse(end.timestamp) + 9 * 3_600_000);
  return periods.every(({ line }, i) => {
    const short = monthDayClose.exec(line);
    const value = ends[i];
    return value ? sameDeadline(value, end) : short && +short[1] === date.getUTCMonth() + 1 && +short[2] === date.getUTCDate();
  }) ? { ...end, quote: periods[index].quote } : null;
}
function linkedRegularPrice(source: Capture, reading: Reading) {
  if (!reading.price) return null;
  const price = lineContext(source, reading.price);
  const row = price.line.startsWith(optionRow);
  const quotes = row ? price.line.slice(optionRow.length).split(' | ') : source.text.split('\n');
  const labeled = quotes.filter(quote => regularLabel.test(quote.normalize('NFKC')));
  if (labeled.length !== 1) return null;
  const quote = labeled[0];
  const amount = won(quote.normalize('NFKC').replace(regularLabel, '').trim());
  const start = source.text.indexOf(quote, row ? source.text.lastIndexOf('\n', reading.price.start) + 1 : 0);
  const regular = { ...reading, amount, price: { start, quote } };
  const context = lineContext(source, regular.price);
  return context.heading === price.heading && labeledAmount(source, regular, true) ? amount : null;
}
function linkedProductIdentity(source: Capture, reading: Reading, title: string) {
  return (['brand', 'model'] as const).every(field => {
    const value = reading.identity?.[field];
    const quote = value && exactSpan(source, value);
    return !!quote && hasTerm(title, quote.replace(labels[field], ''));
  });
}
export function evidenceDeadlinePrecision(evidence: PriceEvidence) {
  if (!evidence.offer) return null;
  const { source, readings } = evidence.offer;
  if (evidence.purchase_link && !readings[0]?.deadline && !readings[1]?.deadline)
    return purchaseListingPeriod(evidence.purchase_link.listing)?.precision ?? null;
  return offerDeadlinePrecision(readings[0], source.observed_at);
}
const labels: Record<keyof Configuration, RegExp> = {
  brand: /^(?:브랜드|brand)\s*[:：]\s*/i, model: /^(?:모델(?:명)?|상품명|model|product)\s*[:：]\s*/i,
  generation: /^(?:세대|버전|generation|version)\s*[:：]\s*/i, option: /^(?:옵션|선택|option)\s*[:：]\s*/i,
  quantity: /^(?:수량|quantity)\s*[:：]\s*/i, bundle: /^(?:상품구성|구성(?:품)?|번들|bundle)\s*[:：]\s*/i,
};
export const isConfigurationLabel = (text: string) => configurationFields.some(field => labels[field].test(text.normalize('NFKC').trim()));
const configurationValue = (value: string) => value.normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' ');
const sameConfiguration = (a: Configuration | null, b: Configuration | null) => !!a && !!b &&
  configurationFields.every(field => configurationValue(a[field]) === configurationValue(b[field]));
const writtenQuantity = /^[1-9][0-9]*\s*(?:개|세트|대|pcs|units|set)?$/i;

function retailConfiguration(text: string, price: Span, catalog: CatalogIdentity, claimed?: ConfigurationSpans, variant?: PriceVariant) {
  let start = 0;
  const lines = text.split('\n').map(quote => {
    const line = { start, quote };
    start += quote.length + 1;
    return line;
  });
  const priceIndex = lines.findIndex(line => line.start <= price.start &&
    price.start + price.quote.length <= line.start + line.quote.length &&
    line.quote.startsWith(price.quote, price.start - line.start));
  if (priceIndex < 0) return null;
  const priceLine = lines[priceIndex];
  let headingIndex = priceIndex - 1;
  while (headingIndex >= 0 && !/^(?:\[상품\]|\[항목\]) /.test(lines[headingIndex].quote)) headingIndex--;
  const heading = lines[headingIndex];
  if (!heading?.quote.startsWith(productHeading)) return null;
  const nextItem = lines.findIndex((line, index) => index > priceIndex &&
    (line.quote.startsWith(productHeading) || line.quote.startsWith('[항목] ')));
  const cells = lines.slice(headingIndex + 1, nextItem < 0 ? undefined : nextItem).flatMap(line => {
    if (!line.quote.startsWith(optionRow)) return [line];
    if (priceLine.quote.startsWith(optionRow) && line !== priceLine) return [];
    let cellStart = line.start + optionRow.length;
    return line.quote.slice(optionRow.length).split(' | ').map(quote => {
      const cell = { start: cellStart, quote };
      cellStart += quote.length + 3;
      return cell;
    });
  });
  const configuration = {} as Configuration;
  const identity = {} as ConfigurationSpans;
  for (const field of configurationFields) {
    const label = labels[field];
    const valueOf = (span: Span) => span.quote.normalize('NFKC').trim().replace(label, '');
    const matches = cells.filter(cell => label.test(cell.quote.normalize('NFKC').trim()));
    const value = field === 'brand' || field === 'model' ? catalog[field] : matches.length ? valueOf(matches[0]) : '';
    if (matches.length && (!clean(value, 100) || matches.some(match =>
      configurationValue(valueOf(match)) !== configurationValue(value) ||
      field === 'quantity' && !writtenQuantity.test(match.quote.trim().replace(label, ''))))) return null;
    if (field === 'brand' || field === 'model') {
      const aliases = field === 'brand' ? variant?.brand_aliases : variant?.model_aliases;
      const labeledMatches = matches.length;
      for (const name of [value, ...aliases ?? []]) {
        const index = heading.quote.indexOf(name, productHeading.length);
        if (clean(name, 100) && index >= 0 && (name === value || hasTerm(heading.quote.slice(productHeading.length), name)))
          matches.push({ start: heading.start + index, quote: name });
      }
      if (matches.length === labeledMatches) return null;
    }
    const span = claimed ? claimed[field] : matches[0] ?? null;
    if (span === null ? matches.length !== 0 :
        !matches.some(match => span?.start === match.start && span.quote === match.quote)) return null;
    configuration[field] = value;
    Object.assign(identity, { [field]: span });
  }
  return { configuration, identity };
}

// Empty values and null spans record omitted configuration labels.
export function readRetailConfiguration(text: string, price: Span, catalog: CatalogIdentity) {
  return retailConfiguration(text, price, catalog);
}

function hasTerm(text: string, term: string) {
  const normalize = (value: string) => value.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  const needle = normalize(term);
  return !!needle && (' ' + normalize(text) + ' ').includes(' ' + needle + ' ');
}

function supportedConfiguration(source: Capture, reading: Reading, variant?: PriceVariant): Configuration | null {
  const config = reading.configuration, spans = reading.identity;
  if (!config || !spans || !reading.price || configurationFields.some(field => !config[field] || !spans[field])) return null;
  const { line, item, heading, structured } = lineContext(source, reading.price);
  if (variant && !configurationFields.every(field => {
    const terms = field === 'brand' ? variant.brand_aliases : field === 'model' ? variant.model_aliases : [];
    return [variant.configuration[field], ...terms].some(term => identityToken(term) === identityToken(config[field]));
  })) return null;
  const sku = variant?.skus.some(value => line.split(' | ').some(cell =>
    /^(?:SKU|품번|상품번호)\s*[:：]/i.test(cell) && identityToken(cell.replace(/^[^:：]+[:：]\s*/, '')) === identityToken(value)));
  if (sku) return config;
  for (const field of configurationFields) {
    const span = spans[field];
    const quote = exactSpan(source, span);
    if (!span || !quote) return null;
    if (line.startsWith(optionRow)) {
      const context = sourceLine(source, span);
      if (context !== line && (!['brand', 'model', 'generation'].includes(field) || context !== heading)) return null;
      const cell = quote.replace(labels[field], '');
      const inHeading = context === heading;
      const aliases = field === 'brand' ? variant?.brand_aliases : field === 'model' ? variant?.model_aliases : [];
      if (inHeading ? ![config[field], ...(aliases ?? [])].some(term => hasTerm(cell, term)) :
          identityToken(cell) !== identityToken(config[field])) return null;
    } else {
      if (structured && item && !item.startsWith(productHeading)) return null;
      const token = configurationValue(config[field]), label = labels[field];
      if (!token || !label.test(quote) || configurationValue(quote.replace(label, '')) !== token ||
          sourceLine(source, span) !== quote ||
          source.text.normalize('NFKC').split('\n').some(value => label.test(value) && configurationValue(value.replace(label, '')) !== token)) return null;
    }
  }
  return writtenQuantity.test(config.quantity.trim()) ? config : null;
}

function supportedRetailConfiguration(source: Capture, reading: Reading, variant?: PriceVariant) {
  if (!variant?.site_model_id || !reading.price || !reading.identity || !reading.configuration) return null;
  const catalog = variant.configuration;
  const claimed = reading.configuration;
  const aliasBound = (field: 'brand' | 'model', aliases: string[]) => {
    const quote = reading.identity?.[field]?.quote.normalize('NFKC').trim().replace(labels[field], '');
    return [catalog[field], ...aliases].some(alias =>
      identityToken(alias) === identityToken(claimed[field]) && !!quote && identityToken(alias) === identityToken(quote));
  };
  if (!aliasBound('brand', variant.brand_aliases) || !aliasBound('model', variant.model_aliases)) return null;
  const proof = retailConfiguration(source.text, reading.price, catalog, reading.identity, variant);
  return proof && sameConfiguration(proof.configuration, { ...claimed, brand: catalog.brand, model: catalog.model }) &&
    sameConfiguration(proof.configuration, catalog) ? proof.configuration : null;
}

function agreedConfiguration(source: SourceReadings, variant: PriceVariant | undefined, read = supportedConfiguration) {
  const [a, b] = source.readings;
  if (!a || !b) return null;
  if (configurationFields.some(field => a.identity?.[field]?.start !== b.identity?.[field]?.start ||
      a.identity?.[field]?.quote !== b.identity?.[field]?.quote)) return null;
  const config = read(source.source, a, variant);
  return sameConfiguration(config, read(source.source, b, variant)) ? config : null;
}

export function matchingVariant(offer: SourceReadings, variant: PriceVariant) {
  return !!(agreedConfiguration(offer, variant) ?? agreedConfiguration(offer, variant, supportedRetailConfiguration));
}
const openLine = /^(?:현재\s*)?(?:공구|공동\s*구매)\s*(?:주문|구매)\s*가능(?:합니다)?[.!！。]*$/;
function ordersOpen(source: Capture, a: Reading, b: Reading) {
  if (offerSourceClosed(source.text) || !a.orders_open || !b.orders_open || a.orders_open.start !== b.orders_open.start ||
      a.orders_open.quote !== b.orders_open.quote || !a.price) return false;
  const quote = exactSpan(source, a.orders_open);
  if (!quote || !openLine.test(quote) && !/^\[주문 가능\] (?:공구 주문하기|구매하기|주문하기)$/.test(quote)) return false;
  const open = lineContext(source, a.orders_open), price = lineContext(source, a.price);
  if (open.line === price.line) return open.line === quote || open.line.split(' | ').includes(quote);
  return !price.line.startsWith(optionRow) && open.line === quote && open.item === price.item;
}

export function assessPriceEvidence(evidence: PriceEvidence, catalog?: CatalogIdentity): PriceResult {
  if (evidence.failed === 'provider_retryable' || !evidence.offer) return { outcome: evidence.failed ?? 'source_inaccessible' };
  const { offer, official } = evidence;
  if (!independent(offer.readings) || official && !independent(official.readings)) return { outcome: 'provider_retryable' };
  const [a, b] = offer.readings;
  if (!a || !b || a.amount === null || b.amount === null) return { outcome: 'missing_offer_price' };
  if (a.amount !== b.amount || a.price?.start !== b.price?.start || a.price?.quote !== b.price?.quote) return { outcome: 'offer_price_disagreement' };
  if (!labeledAmount(offer.source, a, false) || !labeledAmount(offer.source, b, false)) return { outcome: 'unsupported_offer_price' };
  const link = evidence.purchase_link;
  const listingEnd = link ? purchaseListingPeriod(link.listing) : null;
  let purchaseRegular = null;
  if (link) {
    if (!validPurchaseLink(offer.source, link) || (listingEnd?.quote ?? null) !== link.period_quote ||
        ![a, b].every(reading => linkedProductIdentity(offer.source, reading, link.purchase_title)))
      return { outcome: 'configuration_mismatch' };
    purchaseRegular = linkedRegularPrice(offer.source, a);
    if (purchaseRegular === null) return { outcome: 'missing_list_price' };
  }
  let checkedEnd;
  if (link && !a.deadline && !b.deadline && !deadlineLines(offer.source.text).length) {
    checkedEnd = listingEnd;
    if (!checkedEnd) return { outcome: 'missing_deadline' };
  } else {
    if (!a.deadline || !b.deadline) return { outcome: 'missing_deadline' };
    const endA = writtenDeadline(a.deadline.quote.normalize('NFKC').trim(), offer.source.observed_at);
    const endB = writtenDeadline(b.deadline.quote.normalize('NFKC').trim(), offer.source.observed_at);
    if (endA && endB && !sameDeadline(endA, endB)) return { outcome: 'deadline_disagreement' };
    checkedEnd = supportedDeadline(offer.source, a);
    if (!checkedEnd || !supportedDeadline(offer.source, b)) return { outcome: 'unsupported_deadline' };
    if (a.deadline.start !== b.deadline.start || a.deadline.quote !== b.deadline.quote) return { outcome: 'deadline_disagreement' };
    if (listingEnd && !sameDeadline(listingEnd, checkedEnd)) return { outcome: 'deadline_disagreement' };
  }
  if (!official && evidence.failed) return { outcome: evidence.failed };
  const variant = evidence.official_approval?.variant;
  const legacy = agreedConfiguration(offer, variant);
  const retailVariant = !catalog || variant?.configuration.brand === catalog.brand && variant.configuration.model === catalog.model ? variant : undefined;
  const retail = agreedConfiguration(offer, retailVariant, supportedRetailConfiguration);
  const config = legacy ?? retail;
  if (!config) return { outcome: 'configuration_mismatch' };
  if (!official || !evidence.official_approval) return { outcome: evidence.failed ?? 'missing_official_coverage' };
  const [c, d] = official.readings;
  if (!c || !d || c.amount === null || d.amount === null) return { outcome: 'missing_list_price' };
  if (c.amount !== d.amount || c.price?.start !== d.price?.start || c.price?.quote !== d.price?.quote) return { outcome: 'list_price_disagreement' };
  if (purchaseRegular !== null && purchaseRegular !== c.amount) return { outcome: 'list_price_disagreement' };
  if (c.amount <= 0 || !labeledAmount(official.source, c, true, !!variant) || !labeledAmount(official.source, d, true, !!variant))
    return { outcome: 'unsupported_list_price' };
  const officialConfig = agreedConfiguration(official, variant);
  const legacyMatch = legacy && officialConfig && (variant || sameConfiguration(legacy, officialConfig));
  if (!legacyMatch && !sameConfiguration(retail, agreedConfiguration(official, retailVariant, supportedRetailConfiguration))) {
    return { outcome: 'configuration_mismatch' };
  }
  return { outcome: 'verified', facts: {
    deal_price_krw: a.amount, list_price_krw: c.amount, ends_at: checkedEnd.timestamp,
    price_source_url: offer.source.url, list_price_source_url: official.source.url,
    price_checked_at: official.source.observed_at,
    configuration: variant?.configuration ?? config, orders_open: ordersOpen(offer.source, a, b),
  } };
}

export function displayExclusion(deal: number, list: number) {
  if (deal === list) return 'equal_price';
  if (deal > list) return 'above_list';
  return 100n * (BigInt(list) - BigInt(deal)) < BigInt(list) ? 'discount_below_one_percent' : null;
}

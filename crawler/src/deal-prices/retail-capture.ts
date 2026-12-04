import {
  assessPriceEvidence, digest, displayExclusion, filterOfferCapture, isConfigurationLabel, metadataStart,
  offerDeadlinePrecision, offerSourceClosed, readRetailConfiguration, type PriceEvidence, type SourceReadings,
} from '../../../shared/deal-price-evidence';
import { offerHash, type VerifiedOffer } from '../../../shared/verified-offer';
import { linesOf, parseHtml, selectAll, type El } from '../../lib/external/parse';
import { ParseBudget } from '../../lib/external/parse-budget';

const html4 = /^\s*<!DOCTYPE HTML PUBLIC\s+"-\/\/W3C\/\/DTD HTML 4\.01 Transitional\/\/EN"\s+"http:\/\/www\.w3\.org\/TR\/html4\/loose\.dtd"\s*>/i;
export const retailDocument = (html: string, official = false) => parseHtml(html.replace(html4, '<!doctype html>'),
  new ParseBudget(undefined, undefined, 32 * 1024), { includeForms: official });
const text = (el: El, selector: string) => selectAll(el, selector).flatMap(linesOf).join(' ');
const sole = (el: El, selector: string) => {
  const nodes = selectAll(el, selector);
  return nodes.length === 1 ? linesOf(nodes[0]).join(' ') : '';
};
const heading = (proof: SourceReadings | null) => proof?.source.text.split('\n').find(line => line.startsWith('[상품] '));
const exactSpan = (capture: string, quote: string) => ({ start: capture.indexOf(quote), quote });

export function retailUrls(prior: VerifiedOffer) {
  const offer = prior.facts.source_url, official = prior.facts.list_price_source_url;
  return offer === prior.facts.price_source_url &&
    /^https:\/\/www\.ssg\.com\/item\/dealItemView\.ssg\?itemId=\d{13}&salestrNo=\d{4}&siteNo=\d{4}$/.test(offer) &&
    /^https:\/\/www\.babyseatmall\.net\/\?act=shop\.goods_view&CM=\d{1,10}$/.test(official) ? { offer, official } : null;
}

export async function retailCampaign(root: El) {
  const cardEntries = await Promise.all(selectAll(root, 'li[data-deal-option]').map(async card => {
    const id = card.attrs['data-deal-option'];
    return /^\d{13}$/.test(id) ? { locator: 'product:' + (await offerHash(id)).slice(0, 16) + ':1', card } : null;
  }));
  const cards = new Map<string, El | null>();
  for (const entry of cardEntries) {
    if (entry) cards.set(entry.locator, cards.has(entry.locator) ? null : entry.card);
  }
  return { cards, period: sole(root, '.cdtl_prd_info .cdtl_info_tit_txt'),
    mall: selectAll(root, '.cdtl_prd_info .cdtl_ico_item').flatMap(linesOf),
    storefront: selectAll(root, '.gnb_mall_list a.gnb_mall_link[href]')
      .filter(link => linesOf(link).join(' ') === '신세계백화점').map(link => link.attrs.href),
    status: selectAll(root, '.cdtl_prd_info .cdtl_info_tit_txt, .cdtl_prd_info .cdtl_info_sale_status').flatMap(linesOf) };
}

function reading(url: string, parts: string[], priceQuote: string, label: RegExp, prior: VerifiedOffer,
  observed_at: string, deadlineQuote?: string): Promise<SourceReadings> | null {
  const capture = filterOfferCapture(parts.filter(Boolean).join('\n'));
  const parsed = label.exec(priceQuote);
  const price = exactSpan(capture, priceQuote);
  const configuration = readRetailConfiguration(capture, price, { brand: prior.facts.brand, model: prior.facts.model });
  if (!parsed || !configuration || price.start < 0) return null;
  const amount = Number(parsed[1].replaceAll(',', ''));
  const deadline = deadlineQuote ? exactSpan(capture, deadlineQuote) : null;
  const value = { amount, price, deadline, ...configuration };
  return digest(capture).then(hash => ({ source: { url, text: capture, observed_at, hash }, readings: [value, structuredClone(value)] }));
}

export async function retailOffer(page: Awaited<ReturnType<typeof retailCampaign>>, prior: VerifiedOffer, observedAt: string) {
  const { facts, locator, price_evidence } = prior;
  if (facts.seller_url !== 'https://department.ssg.com/' || !page.mall.length || !page.mall.every(mall => mall === '신세계백화점') ||
      !page.storefront.length || !page.storefront.every(link => /^https:\/\/department\.ssg\.com\/?$/.test(link))) return null;
  const campaignClosure = page.status.find(offerSourceClosed);
  if (campaignClosure) return { closure: campaignClosure } as const;
  const card = page.cards.get(locator);
  if (!card || text(card, '.ssgitem_tit_brand') !== facts.brand ||
      text(card, '.ssgitem_mall_text, .cdtl_ico_item') !== '신세계백화점') return null;
  const name = '[상품] ' + facts.brand + ' ' + sole(card, '.ssgitem_tit_name');
  if (name !== heading(price_evidence.offer)) return null;
  const closure = selectAll(card, '.ssgitem_soldout, .ssgitem_sale_status').flatMap(linesOf).find(offerSourceClosed);
  if (closure) return { closure } as const;
  if (!facts.starts_at || metadataStart(page.period, observedAt) !== facts.starts_at) return null;
  const sales = selectAll(card, '.ssgitem_price.ty_new').flatMap(linesOf).filter(line => /^판매가격 /.test(line));
  if (sales.length !== 1) return null;
  const [sale] = sales;
  const offer = await reading(facts.source_url, [name, sale, text(card, '.ssgitem_price.ty_old'),
    page.period, ...linesOf(card).filter(isConfigurationLabel), '신세계백화점', page.storefront[0]],
  sale, /^판매가격 ([\d,]+)원$/, prior, observedAt, page.period);
  return offer ? { offer, period: page.period } as const : null;
}

export async function retailPrices(root: El, offer: SourceReadings, prior: VerifiedOffer, observedAt: string) {
  const { facts, price_evidence } = prior;
  const url = facts.list_price_source_url;
  const mall = sole(root, 'title');
  const officialHeading = '[상품] ' + facts.brand + ' ' + sole(root, '#infoArea h3.title');
  if (!selectAll(root, 'meta[property=og:url]').some(meta => meta.attrs.content === url) ||
      mall !== price_evidence.official?.source.text.split('\n')[0] || officialHeading !== heading(price_evidence.official)) return null;
  const price = sole(root, '#infoArea tr.retail');
  const official = await reading(url, [mall, officialHeading, price, ...selectAll(root, '#infoArea').flatMap(linesOf).filter(isConfigurationLabel)],
    price, /^소비자가 ([\d,]+)원$/, prior, observedAt);
  if (!official) return null;
  const evidence: PriceEvidence = { ...price_evidence, offer, official, failed: null };
  const result = assessPriceEvidence(evidence, facts);
  const deadline_precision = offerDeadlinePrecision(offer.readings[0], offer.source.observed_at);
  if (!result.facts || !deadline_precision || offerSourceClosed(offer.source.text) ||
      displayExclusion(result.facts.deal_price_krw, result.facts.list_price_krw)) return null;
  return { evidence, facts: result.facts, deadline_precision };
}

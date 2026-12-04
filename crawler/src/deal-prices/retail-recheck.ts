import { setTimeout as wait } from 'node:timers/promises';
import { digest } from '../../../shared/deal-price-evidence';
import {
  CLOSE_OFFER, INVALIDATE_OFFER, OFFER_FRESHNESS_MS, offerCandidateId, offerDigestFields, offerHash, offerRegionDigest, PROMOTE_OFFER, RETAIL_RECHECK_BATCH,
  type OfferClaim, type OfferPayload, type RetailRecheckTarget, type VerifiedOffer,
} from '../../../shared/verified-offer';
import type { CollectorStore } from '../store';
import { sourceLimits, type OfferConfig } from '../offers/config';
import { exactAck, exactReceipt, publicationClient, type SiteClient } from '../offers/delivery';
import { catalogSnapshot } from '../offers/evidence';
import { publicReader } from '../offers/frontier';
import { TransportError, type OfferTransport } from '../offers/transport';
import { retailCampaign, retailDocument, retailOffer, retailPrices, retailUrls } from './retail-capture';

export const RETAIL_RECHECK_POLL_MS = 15 * 60_000;
const USER_AGENT = 'Mozilla/5.0 (compatible; AgamajungCollector/1.0; +https://agamajoong.soulbound.co.kr)';
type Options = { store: CollectorStore; config: OfferConfig; origin: string; transport: OfferTransport;
  site?: SiteClient; force?: boolean; unchangedOnly?: boolean; signal?: AbortSignal };

async function seal<T extends OfferPayload>(payload: T): Promise<T> {
  const { digest: _, ...body } = payload;
  void _;
  return { ...payload, digest: await offerHash(offerDigestFields(body)) };
}

async function commit(site: SiteClient, offer: OfferPayload, action: OfferClaim['action'], signal?: AbortSignal) {
  const ack = await site('/api/v1/ingest', 'POST', offer, signal);
  if (ack.status !== 202 || !exactAck(ack.data, offer)) return 'ingest_' + ack.status;
  const claim = { action, request_id: await offerHash([action, offer.offer_id, offer.revision, offer.digest]),
    offer_key: offer.offer_key, revision: offer.revision, digest: offer.digest, expected_version: offer.expected_version };
  const endpoint = '/api/v1/admin/candidates/' + ack.data.id;
  const receipt = action === INVALIDATE_OFFER
    ? await site(endpoint + '/receipt?' + new URLSearchParams(Object.entries(claim).map(([k, v]) => [k, String(v)])), 'GET', undefined, signal)
    : await site(endpoint, 'POST', claim, signal);
  return receipt.status === 200 && exactReceipt(receipt.data, claim, ack.data.id, offer.expected_version)
    ? 'committed' : 'receipt_' + receipt.status;
}

export async function runRetailRecheck({ store, config, origin, transport, site: suppliedSite, force, unchangedOnly, signal }: Options) {
  const requests: OfferTransport = (url, options) => transport(url, { ...options, userAgent: USER_AGENT,
    paceHost: options.lane === 'public' });
  const site = suppliedSite ?? publicationClient(origin, requests);
  const readRetail = publicReader(store, config, requests);
  const readWithRobots = publicReader(store, config, requests, 'AgamajungCollector');
  const now = () => new Date(store.now()).toISOString();
  let siteClockLag = 0;
  const commitWhenCurrent = async (offer: OfferPayload, action: OfferClaim['action']) => {
    const delay = Date.parse(offer.checked_at) + siteClockLag - store.now();
    // Preserve the capture timestamps and wait for the site's clock before sending.
    if (delay > 0) await wait(delay, undefined, { signal });
    return commit(site, offer, action, signal);
  };
  const fetchDocument = async (url: string, official = false) => {
    const { hostname } = new URL(url);
    if (sourceLimits(config, hostname).max_pages === 0) throw new TransportError('source_blocked');
    // Owner policy requires robots checks for Korean news sites. Apply the retail
    // exception only to the exact verified price URLs selected by retailUrls.
    const read = config.retail_recheck_robots_press_only && !Object.hasOwn(config.press, hostname)
      ? readRetail : readWithRobots;
    const result = await read({ url, lane: 'public' }, signal, next => next === url);
    if (!result.response || result.response.finalUrl !== url) throw new TransportError('source_unavailable');
    if (result.response.status !== 200) throw new TransportError('http_' + result.response.status);
    return { page: retailDocument(result.response.body, official), at: now() };
  };
  const pages = new Map<string, Promise<{ page: Awaited<ReturnType<typeof retailCampaign>>; at: string }>>();
  const campaign = (url: string) => {
    let pending = pages.get(url);
    if (!pending) {
      pending = fetchDocument(url).then(async ({ page, at }) => ({ page: await retailCampaign(page), at }));
      pages.set(url, pending);
    }
    return pending;
  };
  async function recheck(target: RetailRecheckTarget, catalogRevision: string) {
    const { prior } = target;
    const urls = retailUrls(prior);
    if (!urls || target.id !== offerCandidateId(prior.offer_id)) return 'unsupported_source';
    const version = { revision: target.revision + 1, expected_version: target.version, catalog_revision: catalogRevision };
    const region = { url: urls.offer, seller_url: prior.facts.seller_url, locator: prior.locator, availability_badge: null };
    const failure = async (gate: string) => {
      signal?.throwIfAborted();
      if (!target.needs_hide) return gate;
      const checked_at = now();
      const result = await commitWhenCurrent(await seal({
        kind: prior.kind, offer_id: prior.offer_id, offer_key: prior.offer_key, campaign_key: prior.campaign_key,
        ...version, digest: '', locator: prior.locator, checked_at, content_digest: await offerHash([urls.offer, gate, checked_at]),
        previous_digest: target.digest,
        failure: { title: prior.facts.title, source_url: urls.offer, gates: [gate], evidence: '',
          retry_at: new Date(store.now() + RETAIL_RECHECK_POLL_MS).toISOString() },
      }), INVALIDATE_OFFER);
      return result === 'committed' ? gate : result;
    };
    let sales: Awaited<ReturnType<typeof retailOffer>>;
    try {
      const { page, at } = await campaign(urls.offer);
      sales = await retailOffer(page, prior, at);
    } catch (error) {
      return failure(error instanceof TransportError ? error.code : 'source_unavailable');
    }
    if (!sales) return failure('offer_quotes_unverified');
    if ('closure' in sales && sales.closure) {
      const checked_at = now();
      const closedRegion = { ...region, availability_badge: { value: 'closed' as const, locator: prior.locator } };
      const content_digest = await offerRegionDigest(sales.closure, closedRegion, prior.facts.image_url);
      const closed: VerifiedOffer = await seal({
        ...prior, ...version, checked_at, content_digest,
        facts: { ...prior.facts, availability: 'closed' as const },
        closure: { text: sales.closure, hash: await digest(sales.closure) },
        liveness: { ...closedRegion, checked_at, product_digest: content_digest },
      });
      const result = await commitWhenCurrent(closed, CLOSE_OFFER);
      return result === 'committed' ? 'source_ended' : result;
    }
    if (!('offer' in sales) || !sales.offer) return failure('offer_quotes_unverified');
    let prices: Awaited<ReturnType<typeof retailPrices>>;
    try {
      const { page, at } = await fetchDocument(urls.official, true);
      prices = await retailPrices(page, sales.offer, prior, at);
    } catch (error) {
      return failure(error instanceof TransportError ? error.code : 'official_source_unavailable');
    }
    if (!prices) return failure('official_quotes_unverified');
    const { deal_price_krw, list_price_krw, ends_at } = prices.facts;
    const changed = deal_price_krw !== prior.facts.deal_price_krw || list_price_krw !== prior.facts.list_price_krw || ends_at !== prior.facts.ends_at;
    if (unchangedOnly && changed) return failure('retail_facts_changed');
    const checked_at = now();
    const content_digest = await offerRegionDigest(sales.offer.source.text, region, prior.facts.image_url);
    const metadata = prior.metadata.map(item => ({ ...item, start: { value: prior.facts.starts_at!, quote: sales.period } })) as VerifiedOffer['metadata'];
    const offer: VerifiedOffer = await seal({
      ...prior, ...version, checked_at, content_digest,
      facts: { ...prior.facts, ...prices.facts, deadline_precision: prices.deadline_precision,
        availability: prices.facts.orders_open ? 'open' : 'unknown' },
      price_evidence: prices.evidence, metadata,
      liveness: { ...region, checked_at, product_digest: content_digest },
    });
    const result = await commitWhenCurrent(offer, PROMOTE_OFFER);
    return result === 'committed' ? changed ? 'updated' : 'verified' : result;
  }

  const results: { id: string; title: string; outcome: string }[] = [];
  let cursor = '';
  let catalogRevision: string | undefined;
  for (;;) {
    if (signal?.aborted) break;
    const query = new URLSearchParams({ cursor, ...(force ? { force: '1' } : {}) });
    const response = await site('/api/v1/admin/retail-recheck?' + query, 'GET', undefined, signal);
    if (response.status !== 200 || !Array.isArray(response.data)) throw new Error('retail_recheck_targets_unavailable');
    const targets = response.data as RetailRecheckTarget[];
    if (!targets.length) break;
    const siteTime = Date.parse(response.date ?? '');
    if (Number.isFinite(siteTime)) siteClockLag = Math.max(0, store.now() - siteTime);
    if (siteClockLag >= OFFER_FRESHNESS_MS) throw new Error('retail_recheck_site_clock');
    if (!catalogRevision) {
      const catalog = await requests(new URL('/api/v1/models', origin).href, { lane: 'service', signal });
      const snapshot = catalog.status === 200 && catalogSnapshot(JSON.parse(catalog.body).data);
      if (!snapshot) throw new Error('retail_recheck_catalog_unavailable');
      catalogRevision = snapshot.revision;
    }
    for (const target of targets) {
      if (signal?.aborted) break;
      const { id, prior } = target;
      const outcome = await recheck(target, catalogRevision).catch(() => 'recheck_unavailable');
      results.push({ id, title: prior.facts.title, outcome });
    }
    if (targets.length < RETAIL_RECHECK_BATCH) break;
    const next = targets.at(-1)!.id;
    if (next <= cursor) throw new Error('retail_recheck_cursor_invalid');
    cursor = next;
  }
  return results;
}

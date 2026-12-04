import { setTimeout as wait } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { OFFER_FRESHNESS_MS, PROMOTE_OFFER, offerRegionDigest, offerUrl, sellerHandle, type OfferPayload, type VerifiedOffer } from '../../../shared/verified-offer';
import { CODEX_MODEL, PRICE_MODELS, digest, hasLabeledPrice, identityToken, instant, isOfficialPriceScope, matchingVariant, purchaseListingPeriod, purchaseListingUrl,
  readProviderReading, supportedMetadataAmount, validPurchaseLink, visibleSellerHandle,
  type OfficialPriceScope, type PurchaseLinkEvidence } from '../../../shared/deal-price-evidence';
import { pangpangPost } from '../../lib/external/pangpang';
import { RETAIL_RECHECK_POLL_MS, runRetailRecheck } from '../deal-prices/retail-recheck';
import { priceSourceAuthority } from '../deal-prices/runtime';
import { createPriceVerifier, productText } from '../deal-prices/verify';
import { scopeSnapshot } from '../deal-prices/source-sync';
import { atomicState, safePath } from '../deepseek-web/atomic-state';
import { catalogSearchUrls, loadGeunbonCatalog } from '../deepseek-web/catalog';
import { stateDir } from '../deepseek-web/config';
import { openRuntimeCollectorStore } from '../deepseek-web/runtime-store';
import { acquireWriter } from '../deepseek-web/writer-ownership';
import { identity } from '../process-identity';
import type { CollectorStore } from '../store';
import { offerConfig, sourceLimits, type OfferConfig } from './config';
import { deliverOffer, identityFor, newOffer, offerKeys, publicationClient, siteOrigin, stageOffer, type SiteClient } from './delivery';
import {
  catalogMatch, catalogSnapshot, discoveryLinks, evaluateProduct, hash, offerCampaign, offerClueFailures, prepareProductRegions, relevant, socialRegion,
  type CatalogSnapshot, type Extraction, type ProductRegion,
} from './evidence';
import { activateDeferred, claimSource, enqueuePublicSource, finishSource, offerCycle, publicReader, reserveDetail, retireExcludedSources, type FrontierJob } from './frontier';
import { exportOfferMetrics, nextOfferCycle, offerEvent } from './metrics';
import { parseProductReading, productPrompt, type CallScope, type CompletionInput, type ProviderClients } from './providers';
import { collectorProviders } from './collector-providers';
import { OfferReport } from './report';
import { isOriginFailure, offerTransport, sourceLane, TransportError, type OfferTransport } from './transport';
import type { InstagramResearch } from './instagram-research';

const REFRESH_MS = 15 * 60_000;
const RETRY_MS = 60_000;
const EMPTY_SEARCH_MS = 24 * 60 * 60_000;
const PRODUCT_CACHE_LIMIT = 256;
const PRODUCT_BATCH = 1;
const noSignal = new AbortController().signal;
export type { ProviderClients } from './providers';
type Dependencies = { store: CollectorStore; config: OfferConfig; dir: string; transport: OfferTransport; site: SiteClient; origin: string;
  complete?: ProviderClients; journal?: boolean; recheckRetail?: (signal: AbortSignal) => Promise<unknown> };
type Prior = { offer_id: string | null; content_digest: string; catalog_revision: string; failures: string; body: string | null };

export class OfferRunner {
  private readonly discovery = loadGeunbonCatalog();
  private readonly read: ReturnType<typeof publicReader>;
  private readonly complete: ProviderClients;
  private catalog: CatalogSnapshot | null = null;
  private catalogDue = 0;
  private metricDue = 0;
  private maintenanceDue = 0;
  private scopeDue = 0;
  private retailRecheckDue = 0;
  private scopeRevision = '';
  private readyScopes: OfficialPriceScope[] = [];
  private readonly captureReadings = new Map<string, Awaited<ReturnType<ProviderClients>>>();
  private readonly authority: ReturnType<typeof priceSourceAuthority>;
  private readonly run = randomUUID();
  private cycle: string;
  readonly report?: OfferReport;

  constructor(private readonly deps: Dependencies) {
    this.cycle = offerCycle(deps.store.now());
    this.read = publicReader(deps.store, deps.config, deps.transport);
    if (deps.journal) this.report = new OfferReport(deps.dir, this.run, this.cycle);
    this.complete = deps.complete ?? collectorProviders(deps.store, deps.config, deps.transport, outcome => this.report?.model(outcome),
      { binary: process.env.CODEX_OFFER_BINARY });
    this.authority = priceSourceAuthority(deps.store);
  }

  private async catalogRefresh(signal: AbortSignal) {
    const { store, origin, transport } = this.deps;
    if (store.now() < this.catalogDue) return;
    this.catalogDue = store.now() + RETRY_MS;
    if (!this.catalog) {
      const previous = store.db.prepare('SELECT body FROM offer_catalog_snapshot WHERE singleton=1').get() as { body: string } | undefined;
      if (previous) this.catalog = JSON.parse(previous.body) as CatalogSnapshot;
    }
    try {
      const response = await transport(new URL('/api/v1/models', origin).href, { lane: 'service', signal });
      const next = response.status === 200 && catalogSnapshot(JSON.parse(response.body).data);
      if (!next) return;
      const updated = next.revision !== this.catalog?.revision;
      this.catalog = next;
      store.transaction(() => {
        store.db.prepare(`INSERT INTO offer_catalog_snapshot(singleton,revision,body,checked_at) VALUES (1,?,?,?)
          ON CONFLICT(singleton) DO UPDATE SET revision=excluded.revision,body=excluded.body,checked_at=excluded.checked_at`)
          .run(next.revision, JSON.stringify(next), store.now());
        if (updated) store.db.prepare("UPDATE offer_frontier SET due_at=?,cursor=0 WHERE gone=0 AND url IN (SELECT DISTINCT url FROM offer_product_revisions WHERE catalog_revision<>?)")
          .run(store.now(), next.revision);
      });
      this.seed();
      this.catalogDue = store.now() + REFRESH_MS;
    } catch { /* Keep the last successfully validated snapshot. */ }
  }

  seed() {
    const { store, config } = this.deps;
    const base = config.seed_urls.map(url => ({ url, category: '' }));
    const search = catalogSearchUrls(this.discovery);
    const catalog = (this.catalog?.models ?? []).flatMap(row => [
      { url: `https://09pangpang.com/search/r/${encodeURIComponent(`${row.brand} ${row.name}`)}`, category: row.category },
      ...(row.source_url ? [{ url: row.source_url, category: row.category }, { url: new URL(row.source_url).origin, category: row.category }] : []),
    ]);
    store.transaction(() => {
      retireExcludedSources(store);
      for (const item of [...base, ...search, ...catalog]) {
        enqueuePublicSource(store, config, { destination: item.url, parent: '', relation: 'seed', locator: 'seed', depth: 0,
          source: new URL(item.url).hostname, category: item.category });
      }
    });
  }

  private recoverDiscovery() {
    const { store, config } = this.deps;
    const row = store.db.prepare("SELECT value FROM offer_runtime WHERE key='discovery_cursor'").get() as { value: string } | undefined;
    const items = store.db.prepare(`SELECT p.rowid AS offset,p.depth,e.locator,e.relation,e.source_url,c.canonical_url FROM source_discovery_paths p
      JOIN source_candidate_evidence e ON e.id=p.evidence_id JOIN source_candidates c ON c.id=e.candidate_id
      WHERE p.rowid>? AND p.deferred_reason='approval_required' AND c.identity='preserved' AND c.canonical_url IS NOT NULL ORDER BY p.rowid LIMIT 200`)
      .all(Number(row?.value) || 0) as { offset: number; depth: number; locator: string; relation: string; source_url: string; canonical_url: string }[];
    if (!items.length) return;
    store.transaction(() => {
      for (const item of items) {
        const url = offerUrl(item.canonical_url);
        if (!url || item.relation === 'attachment') continue;
        enqueuePublicSource(store, config, { destination: url, parent: item.source_url, relation: item.relation,
          locator: item.locator, depth: item.depth, source: new URL(url).hostname, category: '' });
      }
      store.db.prepare("INSERT INTO offer_runtime(key,value) VALUES ('discovery_cursor',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
        .run(String(items.at(-1)!.offset));
    });
  }

  private async refreshScopes(signal: AbortSignal) {
    const { store, site, origin } = this.deps;
    if (store.now() < this.scopeDue) return;
    this.scopeDue = store.now() + RETRY_MS;
    const path = '/api/v1/admin/price-sources';
    const now = new Date(store.now()).toISOString();
    const valid = (scope: OfficialPriceScope) => scope.approved_at <= now && now < scope.expires_at;
    const accept = (scopes: OfficialPriceScope[], revision: string) => {
      this.readyScopes = scopes.filter(scope => valid(scope) && !!scope.variant?.site_model_id);
      if (this.scopeRevision !== revision) {
        this.scopeRevision = revision;
        if (this.readyScopes.length) store.db.prepare(`UPDATE offer_frontier SET due_at=?,cursor=0 WHERE gone=0 AND url IN (
          SELECT url FROM offer_product_revisions WHERE failures LIKE '%missing_official_coverage%')`).run(store.now());
      }
    };
    try {
      const result = await site(path, 'GET', undefined, signal);
      let revision: string | null = null;
      let approved: OfficialPriceScope[] = [];
      if (result.status === 200) {
        const receipt = result.data as { site?: unknown; digest?: unknown; revision?: unknown; scopes?: unknown; approved_scopes?: unknown } | null;
        if (!receipt || receipt.site !== origin || !instant(receipt.revision) || !Array.isArray(receipt.approved_scopes) ||
          receipt.scopes !== receipt.approved_scopes.length || !receipt.approved_scopes.every(isOfficialPriceScope) ||
          receipt.digest !== await digest(JSON.stringify(receipt.approved_scopes))) return;
        revision = receipt.revision;
        approved = receipt.approved_scopes;
        accept(approved, receipt.digest as string);
        // An explicit empty snapshot records a site-side revocation.
        if (!approved.length) { this.scopeDue = store.now() + REFRESH_MS; return; }
      } else if (result.status === 404) {
        accept([], '');
      } else return;
      const local = this.authority.scopes().map(({ scope }) => scope).filter(scope =>
        valid(scope) && !!scope.variant?.site_model_id && !approved.some(old => old.url === scope.url && old.variant?.id === scope.variant?.id));
      if (!local.length || revision && revision >= now) {
        this.scopeDue = store.now() + REFRESH_MS;
        return;
      }
      const scopes = [...approved.filter(valid), ...local];
      const snapshot = await scopeSnapshot(scopes, origin, Date.parse(now));
      const synced = await site(path, 'POST', { ...snapshot.body, expected_revision: revision }, signal);
      const receipt = synced.data as Partial<typeof snapshot.receipt> | null;
      if (synced.status !== 200 || receipt?.site !== origin || receipt.digest !== snapshot.receipt.digest ||
        receipt.scopes !== scopes.length || receipt.revision !== snapshot.receipt.revision) return;
      accept(scopes, receipt.digest);
      this.scopeDue = store.now() + REFRESH_MS;
    } catch { /* Retry authority synchronization without blocking discovery. */ }
  }

  private async readCapture(index: 0 | 1, input: CompletionInput, scope: CallScope, regionDigest?: string) {
    const role = index === 0 ? 'extraction' : 'verification';
    const key = hash([role, regionDigest, input.system, input.user]);
    const cached = this.captureReadings.get(key);
    if (cached) return cached;
    const response = await this.complete(role, input, { ...scope, evidence: regionDigest ? 'offer' : 'official' });
    const reading = regionDigest ? parseProductReading(response.content) : readProviderReading(JSON.parse(response.content));
    if (!reading || response.model !== PRICE_MODELS[index] && response.model !== CODEX_MODEL ||
        response.finish_reason && response.finish_reason !== 'stop') throw new Error('offer_capture_reading_invalid');
    if (this.captureReadings.size >= PRODUCT_CACHE_LIMIT) this.captureReadings.delete(this.captureReadings.keys().next().value!);
    this.captureReadings.set(key, response);
    return response;
  }

  private async product(region: ProductRegion, observedAt: string,
    check: () => Promise<{ live: 'live' | 'changed' | 'unavailable'; at: string; region?: ProductRegion }>, signal: AbortSignal,
    { research, purchase, linkedDestination }: {
      research?: { capture: InstagramResearch; isCurrent: () => boolean };
      purchase?: { evidence: PurchaseLinkEvidence; seller: string };
      linkedDestination?: boolean;
    } = {}) {
    const instagram = research?.capture;
    const { store } = this.deps;
    if (signal.aborted) return;
    const catalog = this.catalog;
    const catalogRevision = catalog?.revision ?? hash('catalog_unavailable');
    const previous = store.db.prepare(`SELECT r.offer_id,r.content_digest,r.catalog_revision,r.failures,
      (SELECT body FROM offer_outbox o WHERE o.offer_id=r.offer_id AND o.state='acked'
        ORDER BY revision DESC LIMIT 1) body
      FROM offer_product_revisions r WHERE url=? AND locator=? ORDER BY observed_at DESC,rowid DESC LIMIT 1`)
      .get(region.source, region.locator) as Prior | undefined;
    if (!region.text || !instagram && !previous && !relevant(`${region.title} ${region.text}`, catalog, this.discovery)) return;
    const prior = previous?.body ? JSON.parse(previous.body) as OfferPayload : null;
    const old = prior && 'facts' in prior ? prior : null;
    const expiredCapture = instagram && store.now() - Date.parse(observedAt) >= OFFER_FRESHNESS_MS;
    // A stale queued caption cannot change the state of an existing live offer.
    if (expiredCapture && old) return;
    const productId = hash([region.source, region.locator]);
    const campaign = offerCampaign(region);
    if (!campaign && (!old || old.closure || region.badge?.value !== 'closed')) return;
    this.report?.count('candidates');
    const scope = { run: this.run, cycle: this.cycle, product: productId };
    const checkedAt = () => new Date(store.now()).toISOString();
    let intent: Awaited<ReturnType<typeof newOffer>> = null;
    let gates: string[] = [];
    let priceEvidence = null;
    const metadata: [Extraction | null, Extraction | null] = [null, null];
    const identity = { locator: region.locator, catalog_revision: catalogRevision, content_digest: region.digest };
    const liveness = async (facts: VerifiedOffer['facts'], at: string) => {
      const observed = { url: facts.source_url, seller_url: facts.seller_url, locator: region.locator, availability_badge: region.badge };
      return { ...observed, checked_at: at, product_digest: await offerRegionDigest(region.text, observed, facts.image_url) };
    };
    const missingInstagramFacts = instagram ? [
      ...(!instagram.gonggu_price ? ['missing_offer_price'] : []),
      ...(!instagram.ends_at ? ['missing_deadline'] : Date.parse(instagram.ends_at) < store.now() ? ['ended'] : []),
      ...(expiredCapture ? ['source_unavailable'] : []),
    ] : [];
    if (missingInstagramFacts.length && (!region.badge || !old || expiredCapture)) {
      gates = missingInstagramFacts;
    } else if (region.badge?.value === 'closed' && old && !old.closure && old.facts.source_url === region.source) {
      const live = await check();
      if (live.live === 'live') {
        const facts = { ...old.facts, availability: 'closed' as const };
        const proof = await liveness(facts, live.at);
        intent = await newOffer(store, { ...identity, content_digest: proof.product_digest, checked_at: live.at, facts,
          offer_key: old.offer_key, campaign_key: old.campaign_key, metadata: old.metadata,
          price_evidence: old.price_evidence, liveness: proof,
          closure: { text: region.text, hash: await digest(region.text) },
        }, old.offer_id);
      } else gates.push('source_unavailable');
    } else if (old?.closure && previous?.content_digest === region.digest) return;
    else if (offerClueFailures(region.text).length === 2 ||
        purchaseListingUrl(region.source) && !hasLabeledPrice(region.text) ||
        linkedDestination && (!hasLabeledPrice(region.text) || !hasLabeledPrice(region.text, true) ||
          !purchase && offerClueFailures(region.text).includes('missing_deadline'))) {
      const clues = offerClueFailures(region.text);
      gates = [
        ...(!hasLabeledPrice(region.text) ? ['missing_offer_price'] : []),
        ...(linkedDestination && !hasLabeledPrice(region.text, true) ? ['missing_list_price'] : []),
        ...(clues.includes('missing_deadline') && !purchase ? ['missing_deadline'] : []),
      ];
      if (region.badge?.value === 'closed') gates.push('ended');
      if (region.truncated) gates.push('capture_truncated');
    } else {
      const productRegion = purchase ? { ...region, sellers: [purchase.seller] } : region;
      const input = productPrompt(productRegion, catalog, signal);
      const verifier = createPriceVerifier({
        offerUrls: true,
        collectorReaders: true,
        complete: (i, input) => this.readCapture(i, { ...input, signal }, scope),
        offerComplete: async i => {
          const response = await this.readCapture(i, input, scope, region.digest);
          const reading = parseProductReading(response.content)!;
          metadata[i] = reading.metadata;
          return { ...response, content: JSON.stringify(reading.price) };
        },
        official: async offer => {
          const matched = metadata[0] && catalogMatch(metadata[0], region, catalog, this.discovery).model;
          const compatible = this.readyScopes.filter(item => item.variant?.site_model_id === matched?.id &&
            item.variant && Date.parse(item.expires_at) > store.now() && matchingVariant(offer, item.variant));
          if (compatible.length !== 1) return compatible.length ? 'configuration_mismatch' : null;
          const approval = compatible[0];
          if (sourceLane(approval.url) !== 'public') return 'source_inaccessible';
          const response = await this.read({ url: approval.url, lane: 'public' }, signal, next => next === approval.url);
          if (!response.response || response.response.status !== 200 || response.response.finalUrl !== approval.url) return 'source_inaccessible';
          return { url: approval.url, text: productText(response.response.body, approval.url, true), observedAt: checkedAt(),
            approval: { id: approval.id, revision: approval.revision, variant: approval.variant }, approvedAt: approval.approved_at };
        },
      });
      priceEvidence = await verifier(region.source, region.text, observedAt, undefined, undefined, purchase?.evidence);
      const [extraction, verification] = metadata;
      // These metadata fields are optional. The independently checked price
      // readings are the sole source of the public amounts.
      if (priceEvidence?.offer) for (const metadata of [extraction, verification]) {
        if (!metadata) continue;
        for (const field of ['price', 'regular'] as const) {
          const assertion = metadata[field];
          if (assertion && !supportedMetadataAmount(priceEvidence.offer.source, assertion, field === 'regular')) metadata[field] = null;
        }
      }
      if (extraction) this.report?.count('items_extracted');
      const live = await check();
      if (research && (!research.isCurrent() || old && live.live !== 'live')) return;
      const decision = evaluateProduct({ region: productRegion, extraction, verification, catalog, discovery: this.discovery,
        checkedAt: live.at, live: live.live, now: store.now(), priceEvidence });
      gates = decision.failures;
      const facts = decision.facts;
      if (instagram && facts) {
        if (facts.ends_at !== instagram.ends_at && !gates.includes('schedule_unproven')) gates.push('schedule_unproven');
        if (facts.deal_price_krw !== instagram.gonggu_price && !gates.includes('offer_price_disagreement')) gates.push('offer_price_disagreement');
      }
      if (old && facts && gates.length === 1 && gates[0] === 'ended' && !region.badge &&
        ['deal_price_krw','list_price_krw','ends_at','model_id','starts_at'].every(key => facts[key as keyof typeof facts] === old.facts[key as keyof typeof facts])) return;
      if (facts && !gates.length && extraction && verification && priceEvidence) {
        const keys = await offerKeys(facts, region.locator);
        const sameCampaign = old && old.campaign_key === keys.campaign_key;
        const material = old && (old.facts.starts_at === facts.starts_at || sameCampaign) && (
          ['deal_price_krw','list_price_krw','ends_at','model_id','starts_at','orders_open'] as const
        ).some(field => old.facts[field] !== facts[field]);
        const changedConfiguration = old && old.facts.starts_at === facts.starts_at &&
          Object.entries(facts.configuration).some(([part, value]) => identityToken(old.facts.configuration[part as keyof typeof facts.configuration]) !== identityToken(value));
        if (material || changedConfiguration) gates.push('material_change');
        else {
          const { provisional, ...canonical } = keys;
          const alias = old && facts.starts_at && facts.starts_at > old.facts.ends_at ? undefined : provisional;
          const existing = identityFor(store, canonical, alias);
          const prefer = !existing && prior && 'failure' in prior && prior.expected_version === 0 ? prior.offer_id : null;
          const proof = await liveness(facts, live.at);
          intent = await newOffer(store, { ...canonical, ...identity, content_digest: proof.product_digest, checked_at: live.at, facts,
            metadata: [extraction, verification], price_evidence: priceEvidence, liveness: proof }, prefer, alias);
          if (intent === 'collision') gates.push('campaign_collision');
        }
      }
    }
    if (signal.aborted) return;
    const [extraction, verification] = metadata;
    this.report?.product(productId, !!extraction, gates);
    const previousGates = previous ? JSON.parse(previous.failures) as string[] : [];
    if (gates.length && (old || !prior || region.digest !== previous?.content_digest || JSON.stringify(gates) !== JSON.stringify(previousGates))) {
      const provisional = hash(['private', region.source, region.locator]);
      const previousProof = old?.digest ?? null;
      intent = await newOffer(store, { ...identity, offer_key: prior?.offer_key ?? provisional, campaign_key: prior?.campaign_key ?? provisional,
        checked_at: checkedAt(), previous_digest: previousProof, failure: { title: region.title || instagram?.product || old?.facts.title || '공구 관찰',
          source_url: region.source, gates, retry_at: new Date(store.now() + REFRESH_MS).toISOString(), evidence: region.text } },
      previous?.offer_id ?? null);
    }
    const offerId = intent && intent !== 'collision' ? intent.offer_id : previous?.offer_id ?? null;
    const stage = intent && intent !== 'collision' ? await stageOffer(store, intent) : null;
    const revisionId = hash([productId, region.digest, catalogRevision, intent && intent !== 'collision' ? intent.digest : null, gates, observedAt]);
    store.transaction(() => {
      if (research && !research.isCurrent()) return;
      stage?.();
      if (offerId) store.db.prepare('INSERT OR IGNORE INTO offer_provenance(offer_id,url,locator) VALUES (?,?,?)').run(offerId, region.source, region.locator);
      if (offerId && purchase) store.db.prepare('INSERT OR IGNORE INTO offer_provenance(offer_id,url,locator) VALUES (?,?,?)')
        .run(offerId, purchase.evidence.listing.url, 'purchase_link');
      const row = store.db.prepare(`INSERT OR IGNORE INTO offer_product_revisions(id,product_id,url,locator,content_digest,catalog_revision,observed_at,evidence,failures,extraction,verification,offer_id)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(revisionId, productId, region.source, region.locator, region.digest, catalogRevision, store.now(),
          JSON.stringify({ text: region.text, priceEvidence, ...(instagram && { instagram }) }), JSON.stringify(gates), JSON.stringify(extraction), JSON.stringify(verification), offerId);
      if (row.changes) {
        offerEvent(store, `product:${revisionId}`, 'product', { product: productId });
        if (gates.length) offerEvent(store, `reject:${revisionId}`, 'rejected', { product: productId, gates });
        else if (stage) offerEvent(store, `verify:${revisionId}`, 'verified', { product: productId });
      }
    });
  }

  private async instagram(signal: AbortSignal) {
    const { store } = this.deps;
    const candidate = store.db.prepare(`SELECT r.observation_id,r.capture,r.observed_at,o.url,o.seller,o.evidence
      FROM offer_instagram_research r JOIN offer_social_observations o ON o.id=r.observation_id
      WHERE r.processed_at IS NULL ORDER BY r.observed_at DESC,r.observation_id LIMIT 1`).get() as
      { observation_id: string; capture: string; observed_at: number; url: string; seller: string; evidence: string } | undefined;
    if (!candidate || signal.aborted) return false;
    const latest = () => !store.db.prepare(`SELECT 1 FROM offer_instagram_research r JOIN offer_social_observations o ON o.id=r.observation_id
      WHERE o.url=? AND r.observed_at>?`).get(candidate.url, candidate.observed_at);
    if (latest()) {
      const capture = JSON.parse(candidate.capture) as InstagramResearch;
      const region = socialRegion(candidate.url, candidate.seller, candidate.evidence, null);
      await this.product(region, new Date(candidate.observed_at).toISOString(), async () => {
        const now = store.now();
        // The dedicated CLI bound two matching reads to the post permalink
        // and author. The daemon never initiates another Instagram request.
        const live = latest() && now - candidate.observed_at < OFFER_FRESHNESS_MS;
        return { live: live ? 'live' : 'unavailable', at: new Date(now).toISOString() };
      }, signal, { research: { capture, isCurrent: latest } });
    }
    if (!signal.aborted) store.db.prepare('UPDATE offer_instagram_research SET processed_at=? WHERE observation_id=? AND observed_at=?')
      .run(store.now(), candidate.observation_id, candidate.observed_at);
    return true;
  }

  private async purchaseProof(region: ProductRegion, linkUrl: string, parents: { parent: string; locator: string }[], signal: AbortSignal) {
    if (region.truncated || !hasLabeledPrice(region.text) || !hasLabeledPrice(region.text, true)) return;
    for (const { parent, locator } of parents) {
      if (signal.aborted || !purchaseListingUrl(parent)) continue;
      try {
        const live = await this.read({ url: parent, lane: 'public' }, signal, url => url === parent);
        if (live.response?.status !== 200) continue;
        const listing = prepareProductRegions(live.response.body, parent, live.pageUrl)
          .find(item => item.locator === locator && !item.truncated && item.badge?.value !== 'closed' && item.purchaseLinks?.includes(linkUrl));
        if (!listing) continue;
        const sellers = [...new Set([...listing.text.matchAll(/(?<![\w@])@([a-z\d._]{2,64})/gi)].map(match => match[1].toLowerCase()))]
          .filter(handle => visibleSellerHandle(region.text, handle));
        if (sellers.length !== 1) continue;
        const seller_handle = sellers[0];
        const evidence: PurchaseLinkEvidence = {
          listing: { url: parent, text: listing.text, hash: await digest(listing.text), observed_at: new Date(this.deps.store.now()).toISOString() },
          link_url: linkUrl, listing_title: listing.title, purchase_title: region.title, seller_handle, period_quote: null,
        };
        evidence.period_quote = purchaseListingPeriod(evidence.listing)?.quote ?? null;
        if (!validPurchaseLink({ url: region.source, text: region.text }, evidence)) continue;
        const seller = listing.sellers.find(url => sellerHandle(url) === seller_handle) ?? 'https://www.instagram.com/' + seller_handle;
        return { evidence, seller };
      } catch { /* A listing without a current public capture cannot supply evidence. */ }
    }
  }

  private async failedFetch(url: string, signal: AbortSignal, present = new Set<string>()) {
    const { store } = this.deps;
    const rows = store.db.prepare(`SELECT o.body FROM offer_outbox o
      WHERE o.state='acked' AND json_extract(o.body,'$.facts.source_url')=? AND json_extract(o.claim,'$.action')=?
      AND o.revision=(SELECT max(p.revision) FROM offer_outbox p WHERE p.offer_id=o.offer_id AND p.state='acked')`).all(url, PROMOTE_OFFER) as { body: string }[];
    for (const row of rows) {
      const prior = JSON.parse(row.body) as VerifiedOffer;
      if (present.has(prior.locator)) continue;
      const now = new Date(store.now()).toISOString();
      const draft = await newOffer(store, { offer_key: prior.offer_key, campaign_key: prior.campaign_key, checked_at: now,
        locator: prior.locator, catalog_revision: prior.catalog_revision, content_digest: hash([url, now]),
        previous_digest: prior.digest, failure: { title: prior.facts.title, source_url: url, gates: ['source_unavailable'],
          retry_at: new Date(store.now() + REFRESH_MS).toISOString(), evidence: '' } }, prior.offer_id);
      if (draft && draft !== 'collision') {
        const stage = await stageOffer(store, draft);
        store.transaction(stage);
        await this.deliver(signal);
      }
    }
  }

  private async web(job: FrontierJob, signal: AbortSignal) {
    const { store, config } = this.deps;
    this.report?.count('sources_claimed');
    try {
      const caps = sourceLimits(config, job.source);
      if (caps.max_pages === 0) {
        finishSource(store, job, { delay: RETRY_MS, cursor: job.cursor });
        return;
      }
      const fetched = await this.read(job, signal);
      if (fetched.dispatch) {
        finishSource(store, job, { delay: REFRESH_MS });
        return;
      }
      const { response } = fetched;
      if (!response) return;
      const id = hash([job.url, job.lease, 'scan']);
      offerEvent(store, id, 'scan', {});
      this.report?.count('sources_scanned');
      if (response.status !== 200) this.report?.fetchError('http_' + response.status);
      if ([404, 410].includes(response.status)) { await this.failedFetch(job.url, signal); finishSource(store, job, { delay: 0, gone: true }); return; }
      if (response.status !== 200 || signal.aborted) {
        const delay = [401, 403, 429].includes(response.status) || response.status >= 500 ?
          nextOfferCycle(store.now()) - store.now() : RETRY_MS;
        finishSource(store, job, { delay: signal.aborted ? 0 : delay, cursor: job.cursor });
        return;
      }
      const source = response.finalUrl;
      const observedAt = new Date(store.now()).toISOString();
      const purchaseParents = store.db.prepare("SELECT parent,locator FROM offer_discovery_edges WHERE destination=? AND relation='purchase' ORDER BY observed_at DESC LIMIT 4")
        .all(job.url) as { parent: string; locator: string }[];
      const links = discoveryLinks(response.body, fetched.pageUrl);
      const target = new URL(source);
      const pangpangSearch = target.origin === 'https://09pangpang.com' && /^\/search(?:\/|$)/.test(target.pathname);
      const pangpangListing = target.origin === 'https://09pangpang.com' && (pangpangSearch || target.pathname === '/');
      const candidates = pangpangListing ? links.filter(link => pangpangPost(link.destination)) : links;
      store.transaction(() => {
        for (const link of candidates) {
          if (sourceLane(link.destination) !== 'public') continue;
          if (!pangpangListing && !/\/(?:notice|deals?|products?|offer|shop)(?:[/?]|$)/i.test(link.destination) && !relevant(`${link.label} ${link.destination}`, this.catalog, this.discovery)
            && !/(?:^|\.)(?:linktr\.ee|linktree\.com|kakao\.com|smartstore\.naver\.com|naver\.me)$/.test(new URL(link.destination).hostname)
            && !/linktr\.ee|linktree\.com/.test(new URL(source).hostname) && link.relation === 'link') continue;
          enqueuePublicSource(store, config, { ...link, parent: source, source: job.source, depth: job.depth + 1, category: job.category });
        }
      });
      if (pangpangListing) {
        await this.failedFetch(source, signal);
        finishSource(store, job, { delay: pangpangSearch && !candidates.length ? EMPTY_SEARCH_MS : REFRESH_MS });
        return;
      }
      const regions = prepareProductRegions(response.body, source, fetched.pageUrl)
        .filter(region => region.badge?.value === 'closed' || offerCampaign(region));
      store.transaction(() => {
        for (const region of regions) {
          if (region.badge?.value === 'closed' || !relevant(region.title, this.catalog, this.discovery)) continue;
          for (const destination of region.purchaseLinks ?? []) {
            enqueuePublicSource(store, config, { destination, parent: source, relation: 'purchase',
              locator: region.locator, source: new URL(destination).hostname, depth: job.depth + 1, category: job.category });
          }
        }
      });
      this.report?.count('regions_seen', regions.length);
      const locators = new Set(regions.map(region => region.locator));
      await this.failedFetch(source, signal, locators);
      const digest = hash(regions.map(region => region.digest));
      const cursor = job.content_digest === digest ? job.cursor : 0;
      const count = PRODUCT_BATCH;
      let capped = false;
      let offset = cursor;
      for (; offset < Math.min(cursor + count, regions.length) && !signal.aborted; offset++) {
        if (!reserveDetail(store, this.cycle, job.source, caps.max_details_per_cycle)) { capped = true; break; }
        const region = regions[offset];
        const purchase = purchaseParents.length ? await this.purchaseProof(region, job.url, purchaseParents, signal) : undefined;
        await this.product(region, observedAt, async () => {
          const at = () => new Date(store.now()).toISOString();
          try {
            const live = await this.read({ url: job.url, lane: job.lane }, signal);
            if (!live.response || live.response.status !== 200) return { live: 'unavailable', at: at() };
            const rechecked = prepareProductRegions(live.response.body, live.response.finalUrl, live.pageUrl).find(item => item.locator === region.locator);
            return { live: rechecked?.digest === region.digest && rechecked.source === region.source ? 'live' : 'changed', at: at(), region: rechecked };
          } catch { return { live: 'unavailable', at: at() }; }
        }, signal, { purchase, linkedDestination: purchaseParents.length > 0 });
        if (!signal.aborted) {
          store.db.prepare('UPDATE offer_frontier SET cursor=?,content_digest=?,lease_until=? WHERE url=? AND lease=?')
            .run(offset + 1, digest, store.now() + 180_000, job.url, job.lease);
          await this.deliver(signal);
        }
      }
      const remaining = offset < regions.length;
      finishSource(store, job, { delay: capped ? nextOfferCycle(store.now()) - store.now() : remaining ? 0 : REFRESH_MS, cursor: remaining ? offset : 0, digest });
    } catch (error) {
      this.report?.fetchError(error instanceof TransportError ? error.code : 'source_failed');
      if (!signal.aborted && error instanceof TransportError && ['access_restricted','login_required'].includes(error.code)) {
        await this.failedFetch(job.url, signal);
      }
      const held = error instanceof TransportError &&
        (['source_blocked', 'source_backoff', 'access_restricted', 'login_required'].includes(error.code) || isOriginFailure(error.code));
      const now = store.now();
      const retry = error instanceof TransportError ? error.retryAt ?? 0 : 0;
      const delay = Math.max(held ? nextOfferCycle(now) - now : RETRY_MS, retry - now);
      finishSource(store, job, { delay: signal.aborted ? 0 : delay, cursor: job.cursor });
    }
  }

  coverage() {
    const ready = new Set(this.readyScopes.filter(scope => Date.parse(scope.expires_at) > this.deps.store.now())
      .map(scope => scope.variant?.site_model_id));
    return { official_scope_revision: this.scopeRevision || null,
      ready_official_variants: [...ready],
      missing_official_coverage: (this.catalog?.models ?? []).filter(model => !ready.has(model.id)).map(model => model.id) };
  }

  private deliver(signal: AbortSignal) {
    return deliverOffer(this.deps.store, this.deps.site, signal, kind => this.report?.count(kind));
  }

  async tick(signal = noSignal) {
    const { store, config, dir } = this.deps;
    if (signal.aborted) return false;
    this.cycle = offerCycle(store.now());
    this.report?.advance(this.cycle);
    await this.catalogRefresh(signal);
    await this.refreshScopes(signal);
    if (!signal.aborted && this.deps.recheckRetail && store.now() >= this.retailRecheckDue) {
      this.retailRecheckDue = store.now() + RETAIL_RECHECK_POLL_MS;
      try {
        await this.deps.recheckRetail(signal);
      } catch { console.error('retail_recheck_unavailable'); }
    }
    if (store.now() >= this.metricDue) {
      exportOfferMetrics(store, dir);
      this.metricDue = (Math.floor(store.now() / 3_600_000) + 1) * 3_600_000;
    }
    if (store.now() >= this.maintenanceDue) {
      activateDeferred(store, config);
      this.recoverDiscovery();
      this.maintenanceDue = store.now() + 1000;
    }
    const delivered = await this.deliver(signal);
    const instagram = await this.instagram(signal);
    if (instagram) await this.deliver(signal);
    const job = signal.aborted ? undefined : claimSource(store, 'web', config, this.cycle);
    if (job) await this.web(job, signal);
    this.report?.checkpoint();
    return !!job || delivered || instagram;
  }
}

export async function runOfferDaemon(once = false, urls: string[] = []) {
  safePath(join(stateDir(), 'heartbeat.json'));
  const ownership = acquireWriter(stateDir());
  const abort = new AbortController();
  const stop = () => abort.abort();
  const signal = abort.signal;
  process.on('SIGINT', stop); process.on('SIGTERM', stop);
  let store: CollectorStore | undefined;
  let runner: OfferRunner | undefined;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  try {
    const config = offerConfig(), origin = siteOrigin(), dir = ownership.dir, interval = config.idle_tick_ms;
    store = openRuntimeCollectorStore();
    const transport = offerTransport(store, dir, '');
    const activeStore = store;
    const liveRunner = runner = new OfferRunner({ store, config, dir, origin, transport, site: publicationClient(origin, transport), journal: true,
      recheckRetail: signal => runRetailRecheck({ store: activeStore, config, origin, transport, signal }),
    });
    liveRunner.seed();
    store.transaction(() => {
      for (const destination of urls) {
        const url = offerUrl(destination);
        if (url) enqueuePublicSource(store!, config, { destination: url, parent: '', relation: 'manual', locator: 'cli',
          source: new URL(url).hostname, category: '', depth: 0 });
      }
    });
    const owner = identity();
    const beat = () => {
      const at = Date.now();
      atomicState(join(dir, 'daemon-heartbeat.json'), { identity: owner, at });
      const status = { at, heartbeat_at: new Date(at).toISOString(), pid: process.pid, idle_tick_ms: interval,
        ...liveRunner.coverage(), ...liveRunner.report?.heartbeat() };
      atomicState(join(dir, 'offer-heartbeat.json'), status);
      atomicState(join(dir, 'heartbeat.json'), { collector: 'offers', ...status });
    };
    beat();
    heartbeat = setInterval(() => { try { beat(); } catch { console.error('offer_heartbeat_unavailable'); } }, 1000);
    heartbeat.unref();
    while (!signal.aborted) {
      let worked = false;
      try { worked = await liveRunner.tick(signal); }
      catch { console.error('offer_tick_failed'); }
      if (once) { beat(); break; }
      if (!worked && !signal.aborted) await wait(interval, undefined, { signal }).catch(() => {});
    }
  } finally {
    abort.abort();
    clearInterval(heartbeat);
    runner?.report?.finish();
    process.off('SIGINT', stop); process.off('SIGTERM', stop);
    store?.close();
    ownership.release();
  }
}

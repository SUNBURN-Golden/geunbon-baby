import { setTimeout as wait } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { OFFER_FRESHNESS_MS, PROMOTE_OFFER, offerRegionDigest, offerUrl, sellerHandle, type OfferPayload, type VerifiedOffer } from '../../../shared/verified-offer';
import { digest, hasLabeledPrice, identityToken, labeledAmount, matchingVariant, purchaseListingPeriod, purchaseListingUrl,
  readProviderReading, hasFirstReadingDeadline, supportedMetadataAmount, validPurchaseLink, PRICE_READERS, priceReader, uniqueSellerHandle,
  type OfficialPriceScope, type PriceReader, type PurchaseLinkEvidence } from '../../../shared/deal-price-evidence';
import { pangpangPost } from '../../lib/external/pangpang';
import { RETAIL_RECHECK_POLL_MS, runRetailRecheck } from '../deal-prices/retail-recheck';
import { priceSourceAuthority } from '../deal-prices/runtime';
import { createPriceVerifier, productText } from '../deal-prices/verify';
import { activeScope, mergeApprovedScopes, readScopeReceipt, scopeSnapshot } from '../deal-prices/source-sync';
import { atomicState, safePath } from '../deepseek-web/atomic-state';
import { catalogSearchUrls, loadGeunbonCatalog } from '../deepseek-web/catalog';
import { stateDir } from '../deepseek-web/config';
import { openRuntimeCollectorStore } from '../deepseek-web/runtime-store';
import { acquireWriter } from '../deepseek-web/writer-ownership';
import { identity } from '../process-identity';
import { recordScheduledScan } from '../schedule-seeds';
import type { CollectorStore } from '../store';
import { offerConfig, sourceLimits, type OfferConfig } from './config';
import { deliverOffer, identityFor, newOffer, offerKeys, publicationClient, siteOrigin, stageOffer, type SiteClient } from './delivery';
import {
  catalogMatch, catalogSnapshot, discoveryLinks, evaluateProduct, hash, offerCampaign, prepareProductRegions, relevant, socialRegion,
  type CatalogSnapshot, type Extraction, type ProductRegion,
} from './evidence';
import { activateDeferred, claimSource, enqueuePublicSource, finishSource, offerCycle, publicReader, registryAllows, reserveDetail, retireExcludedSources, sellerScheduleKey, type FrontierJob } from './frontier';
import { offerActivity, exportOfferMetrics, nextOfferCycle, offerEvent } from './metrics';
import { inspectOutput, parseProductReading, productPrompt, type CallScope, type CompletionInput, type ProviderClients } from './providers';
import { collectorProviders } from './collector-providers';
import { OfferReport } from './report';
import { sourceIdentity } from './source-identity';
import { saveSellerSchedule, SELLER_BATCH, storedSellerCapture, storedSellerProductEvidence,
  storedSellerSchedule, type SellerRegion } from './seller-schedule';
import { admissionDecision, applyPangpangTitleGate, blockEndedAdmission, hasCampaignContext,
  isPangpangCategoryOnlyTitle, productFamily, type ProductFamily } from './admission';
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
  private readonly complete: ProviderClients | ReturnType<typeof collectorProviders>;
  private catalog: CatalogSnapshot | null = null;
  private catalogDue = 0;
  private metricDue = 0;
  private maintenanceDue = 0;
  private scopeDue = 0;
  private retailRecheckDue = 0;
  private scopeRevision = '';
  private syncStatus: 'pending' | 'synced' | 'site_revoked' | 'site_sync_failed' = 'pending';
  private revokedKeys = new Set<string>();
  private localAuthority?: ReturnType<ReturnType<typeof priceSourceAuthority>['inspect']>;
  private readonly officialChecks = new Map<string, { outcome: string; at: string }>();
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
    this.complete = deps.complete ?? collectorProviders(deps.store, deps.config, deps.transport, outcome => this.report?.model(outcome));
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
    if (!store.settings.sources.some(source => source.enabled)) return;
    // Reconsider deferred paths when the operator changes an approval.
    const revision = store.db.prepare('SELECT max(rowid) AS id FROM source_registry_revisions').get()!.id;
    const row = store.db.prepare("SELECT value FROM offer_runtime WHERE key='discovery_cursor'").get() as { value: string } | undefined;
    const [version, cursor] = row?.value.split(':') ?? [];
    const items = store.db.prepare(`SELECT p.rowid AS offset,p.depth,e.locator,e.relation,e.source_url,c.canonical_url FROM source_discovery_paths p
      JOIN source_candidate_evidence e ON e.id=p.evidence_id JOIN source_candidates c ON c.id=e.candidate_id
      WHERE p.rowid>? AND p.deferred_reason='approval_required' AND c.profile_id='agamajung'
        AND c.identity='preserved' AND c.canonical_url IS NOT NULL ORDER BY p.rowid LIMIT 200`)
      .all(version === String(revision) ? Number(cursor) || 0 : 0) as { offset: number; depth: number; locator: string; relation: string; source_url: string; canonical_url: string }[];
    if (!items.length) return;
    const admitted = items.filter(item => item.relation !== 'attachment' && offerUrl(item.canonical_url) === item.canonical_url &&
      registryAllows(store, new URL(item.canonical_url), true));
    store.transaction(() => {
      for (const item of admitted) {
        const url = item.canonical_url;
        enqueuePublicSource(store, config, { destination: url, parent: item.source_url, relation: item.relation,
          locator: item.locator, depth: item.depth, source: new URL(url).hostname, category: '' });
      }
      store.db.prepare("INSERT INTO offer_runtime(key,value) VALUES ('discovery_cursor',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
        .run(`${revision}:${items.at(-1)!.offset}`);
    });
  }

  private isReadyScope(scope: OfficialPriceScope) {
    const variant = scope.variant;
    if (!variant?.site_model_id || !activeScope(scope, new Date(this.deps.store.now()).toISOString()) ||
        scope.brand !== identityToken(variant.configuration.brand) || scope.model !== identityToken(variant.configuration.model)) return false;
    return !this.catalog || this.catalog.models.some(model => model.id === variant.site_model_id &&
      identityToken(model.brand) === scope.brand && identityToken(model.name) === scope.model);
  }

  private coverageIssue(id: string, brand: string) {
    if (this.syncStatus === 'site_sync_failed') return 'official_site_sync_failed';
    const local = this.localAuthority;
    if (!local) return 'official_sync_pending';
    const key = local.variantKeys.get(id);
    if (this.syncStatus === 'site_revoked' || key && this.revokedKeys.has(key)) return 'official_site_revoked';
    const mapped = this.readyScopes.filter(scope => scope.variant?.site_model_id === id);
    if (mapped.some(scope => this.isReadyScope(scope))) return null;
    if (mapped.some(scope => Date.parse(scope.expires_at) <= this.deps.store.now())) return 'official_approval_expired';
    if (mapped.length) return 'configuration_mismatch';
    return local.issues.get(id) ?? (key ? 'official_site_sync_failed' :
      local.brands.has(identityToken(brand)) ? 'official_variant_unmapped' : 'official_source_unmapped');
  }

  private async refreshScopes(signal: AbortSignal) {
    const { store, site, origin } = this.deps;
    if (store.now() < this.scopeDue) return;
    this.scopeDue = store.now() + RETRY_MS;
    const path = '/api/v1/admin/price-sources';
    try {
      const local = this.localAuthority = this.authority.inspect();
      const result = await site(path, 'GET', undefined, signal);
      const remote = result.status === 200 ? await readScopeReceipt(result.data, origin) : null;
      if (!remote && result.status !== 404) throw new Error('invalid_scope_receipt');
      const now = new Date(store.now()).toISOString();
      let approved = remote?.approved ?? [];
      let revision = remote?.digest ?? '';
      this.revokedKeys = remote?.revoked ?? new Set();
      const revoked = !!remote && !approved.length;
      const scopes = !revoked && mergeApprovedScopes(approved, local.mappings.map(({ scope }) => scope), this.revokedKeys, now);
      if (scopes && (!remote || remote.revision < now)) {
        const snapshot = await scopeSnapshot(scopes, origin, Date.parse(now));
        const synced = await site(path, 'POST', { ...snapshot.body, expected_revision: remote?.revision ?? null }, signal);
        const receipt = synced.data as Partial<typeof snapshot.receipt> | null;
        if (synced.status !== 200 || receipt?.site !== origin || receipt.digest !== snapshot.receipt.digest ||
            receipt.scopes !== scopes.length || receipt.revision !== snapshot.receipt.revision) throw new Error('invalid_scope_receipt');
        approved = scopes;
        revision = receipt.digest;
      }
      this.syncStatus = revoked ? 'site_revoked' : 'synced';
      this.readyScopes = approved;
      if (this.scopeRevision !== revision) {
        this.scopeRevision = revision;
        this.officialChecks.clear();
        if (approved.some(scope => this.isReadyScope(scope))) store.db.prepare(`UPDATE offer_frontier SET due_at=?,cursor=0 WHERE gone=0 AND url IN (
          SELECT url FROM offer_product_revisions WHERE failures LIKE '%missing_official_coverage%')`).run(store.now());
      }
      this.scopeDue = store.now() + REFRESH_MS;
    } catch {
      // Don't keep using a potentially revoked scope after a failed refresh.
      this.readyScopes = [];
      this.scopeRevision = '';
      this.syncStatus = 'site_sync_failed';
      this.report?.fetchError('official_site_sync_failed');
    }
  }

  private async readCapture(index: 0 | 1, input: CompletionInput, scope: CallScope, regionDigest?: string) {
    const role = index === 0 ? 'extraction' : 'verification';
    const key = (reader: PriceReader) => hash([role, reader, regionDigest, input.system, input.user]);
    const preferred = 'readerFor' in this.complete ? this.complete.readerFor(role, scope.cycle) : PRICE_READERS[index];
    const cached = preferred && this.captureReadings.get(key(preferred));
    if (cached) {
      if (this.report && scope.family) this.report.family(scope.family).cache_hit++;
      return cached;
    }
    const call: CallScope = { ...scope, evidence: regionDigest ? 'offer' : 'official' };
    const response = await this.complete(role, input, call);
    // Injected readers have no provider ledger or fallback observer.
    if (this.deps.complete && this.report) {
      this.report.model({ ...call, role, provider: response.model, reasoning_effort: response.reasoning_effort, fallback_reason: null, tokens: response.usage.total_tokens,
        attempted: true, parsed: true, ...inspectOutput(input, response.content) });
    }
    const reading = regionDigest ? parseProductReading(response.content) : readProviderReading(JSON.parse(response.content));
    const reader = priceReader(index, response, true);
    if (!reading || !reader ||
        response.finish_reason && response.finish_reason !== 'stop') throw new Error('offer_capture_reading_invalid');
    if (index === 1 && regionDigest && scope.product) {
      offerEvent(this.deps.store, 'reading:' + randomUUID(), 'verification', { product: scope.product });
    }
    if (this.captureReadings.size >= PRODUCT_CACHE_LIMIT) this.captureReadings.delete(this.captureReadings.keys().next().value!);
    this.captureReadings.set(key(reader), response);
    return response;
  }

  private async product(region: ProductRegion, observedAt: string,
    check: () => Promise<{ live: 'live' | 'changed' | 'unavailable'; at: string; region?: ProductRegion }>, signal: AbortSignal,
    { research, purchase, purchaseFailure }: {
      research?: { capture: InstagramResearch; isCurrent: () => boolean };
      purchase?: { evidence: PurchaseLinkEvidence; seller: string };
      purchaseFailure?: string;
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
    if (!region.text) {
      this.report?.prefilter(productFamily(region, catalog), ['empty_product']);
      return;
    }
    const prior = previous?.body ? JSON.parse(previous.body) as OfferPayload : null;
    const old = prior && 'facts' in prior ? prior : null;
    const expiredCapture = instagram && store.now() - Date.parse(observedAt) >= OFFER_FRESHNESS_MS;
    // A stale queued caption cannot change the state of an existing live offer.
    if (expiredCapture && old) return;
    const productId = hash([region.source, region.locator]);

    this.report?.count('candidates');
    const family = productFamily(region, catalog);
    const scope = { run: this.run, cycle: this.cycle, product: productId, family };
    let prefiltered = true;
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
    const hostname = region.locator === 'caption' ? null : new URL(region.source).hostname;
    const nowMs = store.now();
    let admission = admissionDecision(region, catalog, nowMs, purchase?.evidence, purchaseFailure);
    const categoryOnly = admission.allowExtraction && isPangpangCategoryOnlyTitle(region);
    if (admission.allowExtraction && (admission.deferred.length || categoryOnly)) {
      const capture = storedSellerCapture(store, this.deps.config, region, nowMs);
      if (admission.deferred.length && storedSellerSchedule(store, this.deps.config, region, nowMs, capture) === 'ended') {
        admission = blockEndedAdmission(admission);
      } else if (categoryOnly) {
        admission = applyPangpangTitleGate(admission, region, storedSellerProductEvidence(region, capture, nowMs));
      }
    }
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
    else if (!admission.allowExtraction) {
      gates = admission.reasons;
      if (hostname && gates.includes('no_campaign')) this.report?.noCampaign(hostname, family, 'at_admission');
    } else {
      prefiltered = false;
      if (hostname) this.report?.admitted(hostname, admission.deferred);
      const missingEvidence: string[] = [];
      const productRegion = purchase ? { ...region, sellers: [purchase.seller] } : region;
      const input = productPrompt(productRegion, catalog, signal);
      let officialModel: string | undefined;
      let officialIssue: string | null = null;
      const verifier = createPriceVerifier({
        offerUrls: true,
        collectorReaders: true,
        shouldVerifyOffer: admission.deferred.length ? (first, source) => {
          if (first.amount === null || !labeledAmount(source, first, false)) missingEvidence.push('missing_offer_price');
          const regular = metadata[0]?.regular;
          if (!regular || !supportedMetadataAmount(source, regular, true)) missingEvidence.push('missing_list_price');
          if (!hasFirstReadingDeadline(source, first)) missingEvidence.push('missing_deadline');
          return !missingEvidence.length;
        } : undefined,
        complete: (i, input) => this.readCapture(i, { ...input, signal }, scope),
        offerComplete: async i => {
          const response = await this.readCapture(i, input, scope, region.digest);
          const reading = parseProductReading(response.content)!;
          metadata[i] = reading.metadata;
          return { ...response, content: JSON.stringify(reading.price) };
        },
        official: async offer => {
          const matched = metadata[0] && catalogMatch(metadata[0], region, catalog, this.discovery).model;
          if (!matched) return null;
          officialModel = matched.id;
          officialIssue = this.coverageIssue(matched.id, matched.brand);
          if (officialIssue) return officialIssue === 'configuration_mismatch' ? officialIssue : null;
          const compatible = this.readyScopes.filter(item => item.variant?.site_model_id === matched.id &&
            this.isReadyScope(item) && matchingVariant(offer, item.variant));
          if (compatible.length !== 1) {
            officialIssue = 'configuration_mismatch';
            return 'configuration_mismatch';
          }
          if (this.report) this.report.family(family).official_coverage_ready++;
          const approval = compatible[0];
          officialIssue = 'official_page_inaccessible';
          if (sourceLane(approval.url) !== 'public') return 'source_inaccessible';
          const response = await this.read({ url: approval.url, lane: 'public' }, signal,
            next => next === approval.url && this.isReadyScope(approval)).catch(error => {
            this.report?.fetchError(error instanceof TransportError ? error.code : 'official_page_inaccessible');
            return null;
          });
          if (!response?.response || response.response.status !== 200 || response.response.finalUrl !== approval.url) return 'source_inaccessible';
          if (!this.isReadyScope(approval)) {
            officialIssue = 'official_approval_expired';
            return null;
          }
          officialIssue = 'official_evidence_missing';
          const text = productText(response.response.body, approval.url, true);
          if (!text) return 'source_inaccessible';
          officialIssue = null;
          return { url: approval.url, text, observedAt: checkedAt(),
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
      if (extraction && Object.values(extraction).some(Boolean)) this.report?.count('items_extracted');
      const live = await check();
      if (research && (!research.isCurrent() || old && live.live !== 'live')) return;
      const decision = evaluateProduct({ region: productRegion, extraction, verification, catalog, discovery: this.discovery,
        checkedAt: live.at, live: live.live, now: store.now(), priceEvidence });
      gates = decision.failures;
      if (missingEvidence.length) {
        // The absent second reading is intentional. Report only the first
        // reading's actual gaps instead of inferring failures from nulls.
        gates = gates.filter(gate => !['verification_unavailable', 'missing_offer_price', 'missing_deadline'].includes(gate));
        gates.push(...missingEvidence);
      }
      if (officialModel) {
        const bound = priceEvidence.official_approval;
        if (bound && !this.readyScopes.some(item => item.id === bound.id && item.revision === bound.revision &&
            item.variant?.id === bound.variant?.id && this.isReadyScope(item))) officialIssue = 'official_approval_expired';
        else if (gates.includes('configuration_mismatch')) officialIssue = 'configuration_mismatch';
        else if (gates.includes('missing_list_price') || gates.includes('unsupported_list_price')) officialIssue = 'official_evidence_missing';
        const outcome = officialIssue ?? priceEvidence.failed ?? (gates.includes('list_price_disagreement') ? 'list_price_disagreement' : 'read');
        this.officialChecks.set(officialModel, { outcome, at: checkedAt() });
        if (officialIssue && !gates.includes(officialIssue)) gates.push(officialIssue);
      }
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
    if (this.report) {
      if (prefiltered) this.report.prefilter(family, gates);
      else this.report.family(family).discovered++;
      this.report.product(productId, !!extraction && Object.values(extraction).some(Boolean), gates, family);
    }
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
    return store.transaction(() => {
      if (research && !research.isCurrent()) return;
      stage?.();
      if (offerId) store.db.prepare('INSERT OR IGNORE INTO offer_provenance(offer_id,url,locator) VALUES (?,?,?)').run(offerId, region.source, region.locator);
      if (offerId && purchase) store.db.prepare('INSERT OR IGNORE INTO offer_provenance(offer_id,url,locator) VALUES (?,?,?)')
        .run(offerId, purchase.evidence.listing.url, 'purchase_link');
      const row = store.db.prepare(`INSERT OR IGNORE INTO offer_product_revisions(id,product_id,url,locator,content_digest,catalog_revision,observed_at,evidence,failures,extraction,verification,offer_id)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(revisionId, productId, region.source, region.locator, region.digest, catalogRevision, store.now(),
          JSON.stringify({ text: region.text, priceEvidence, family, admission: { deferred: prefiltered ? [] : admission.deferred },
            ...(instagram && { instagram }) }), JSON.stringify(gates), JSON.stringify(extraction), JSON.stringify(verification), offerId);
      if (row.changes) {
        offerEvent(store, `product:${revisionId}`, 'product', { product: productId });
        if (gates.length) offerEvent(store, `reject:${revisionId}`, 'rejected', { product: productId, gates });
        else if (stage && intent && intent !== 'collision' && 'facts' in intent && !intent.closure) {
          offerEvent(store, `verify:${revisionId}`, 'verified', { product: productId, family });
          if (this.report) this.report.family(family).verified++;
        }
        return { revisionId, locator: region.locator, contentDigest: region.digest, truncated: region.truncated };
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
    if (region.truncated || !hasLabeledPrice(region.text) || !hasLabeledPrice(region.text, true))
      return { purchaseFailure: 'purchase_evidence_missing' };
    const seen = new Set<string>();
    let purchaseFailure = 'purchase_link_unverified';
    for (const { parent, locator } of parents) {
      if (signal.aborted || seen.has(parent) || !purchaseListingUrl(parent)) continue;
      seen.add(parent);
      try {
        const live = await this.read({ url: parent, lane: 'public' }, signal, url => url === parent);
        if (live.response?.status !== 200) return { purchaseFailure: 'purchase_listing_unavailable' };
        // A legacy link:N edge can locate the parent only. Rebuild the
        // product association from this fresh page, never from link order.
        const listings = prepareProductRegions(live.response.body, parent, live.pageUrl)
          .filter(item => item.purchaseLinks?.includes(linkUrl));
        if (listings.length !== 1) { purchaseFailure = 'purchase_link_ambiguous'; continue; }
        const listing = listings[0];
        if (locator !== listing.locator && !/^link:\d+$/.test(locator)) continue;
        if (listing.truncated || listing.badge?.value === 'closed' || !hasCampaignContext(listing, productFamily(listing, this.catalog))) continue;
        const seller_handle = uniqueSellerHandle(listing.text);
        if (!seller_handle || seller_handle !== uniqueSellerHandle(region.text) ||
            [...region.sellers, ...listing.sellers].some(url => !/^https:\/\/09pangpang\.com\/account\/\d+$/.test(url) && sellerHandle(url) !== seller_handle)) {
          purchaseFailure = 'purchase_seller_mismatch';
          continue;
        }
        const evidence: PurchaseLinkEvidence = {
          listing: { url: parent, text: listing.text, hash: await digest(listing.text), observed_at: new Date(this.deps.store.now()).toISOString() },
          link_url: linkUrl, listing_title: listing.title, purchase_title: region.title, seller_handle, period_quote: null,
        };
        evidence.period_quote = purchaseListingPeriod(evidence.listing)?.quote ?? null;
        if (!validPurchaseLink({ url: region.source, text: region.text }, evidence)) {
          purchaseFailure = 'purchase_product_mismatch';
          continue;
        }
        const seller = listing.sellers.find(url => sellerHandle(url) === seller_handle) ?? 'https://www.instagram.com/' + seller_handle;
        return { purchase: { evidence, seller } };
      } catch (error) {
        if (error instanceof TransportError) this.report?.fetchError(error.code);
        return { purchaseFailure: 'purchase_listing_unavailable' };
      }
    }
    return { purchaseFailure };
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
      const identity = sourceIdentity(job.url);
      if (!identity || identity.template) {
        this.report?.prefilter('other', ['template_url']);
        finishSource(store, job, { delay: 0, gone: true });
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
      recordScheduledScan(store, job.lease, response.status);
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
      const purchaseParents = store.db.prepare(`SELECT parent,locator FROM offer_discovery_edges
        WHERE destination=? AND relation IN ('purchase','purchase_discovery')
        ORDER BY (locator LIKE 'product:%') DESC, observed_at DESC LIMIT 4`)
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
      const prepared = prepareProductRegions(response.body, source, fetched.pageUrl)
        .map(region => ({ region, family: productFamily(region, this.catalog) }));
      this.report?.preparedPage(target.hostname, prepared.length, prepared.filter(item => item.family !== 'other').length);
      const regions = prepared.filter(({ region, family }) => {
        if (region.badge?.value === 'closed' || purchaseParents.length || offerCampaign(region) || purchaseListingUrl(source)) return true;
        this.report?.prefilter(family, ['no_campaign']);
        this.report?.noCampaign(target.hostname, family, 'before_product');
        return false;
      });
      store.transaction(() => {
        for (const { region, family } of regions) {
          if (region.badge?.value === 'closed' || !hasCampaignContext(region, family) || family === 'other') continue;
          for (const destination of region.purchaseLinks ?? []) {
            enqueuePublicSource(store, config, { destination, parent: source, relation: 'purchase',
              locator: region.locator, source: new URL(destination).hostname, depth: job.depth + 1, category: job.category });
          }
        }
      });
      this.report?.count('regions_seen', regions.length);
      const locators = new Set(regions.map(({ region }) => region.locator));
      await this.failedFetch(source, signal, locators);
      const digest = hash(regions.map(({ region }) => region.digest));
      const cursor = job.content_digest === digest ? job.cursor : 0;
      const seller = sellerScheduleKey(job.url) && sellerScheduleKey(source) && !cursor &&
        regions.length === prepared.length && regions.length <= SELLER_BATCH && !regions.some(({ region }) => region.truncated);
      const saved: SellerRegion[] = [];
      // A snapshot must fit in one response. Keep per-detail reservations below.
      const count = seller ? regions.length : PRODUCT_BATCH;
      let capped = false;
      let offset = cursor;
      for (; offset < Math.min(cursor + count, regions.length) && !signal.aborted; offset++) {
        if (!reserveDetail(store, this.cycle, job.source, caps.max_details_per_cycle)) { capped = true; break; }
        const { region } = regions[offset];
        const purchase = purchaseParents.length ? await this.purchaseProof(region, job.url, purchaseParents, signal) : {};
        const revision = await this.product(region, observedAt, async () => {
          const at = () => new Date(store.now()).toISOString();
          try {
            const live = await this.read({ url: job.url, lane: job.lane }, signal);
            if (!live.response || live.response.status !== 200) return { live: 'unavailable', at: at() };
            const rechecked = prepareProductRegions(live.response.body, live.response.finalUrl, live.pageUrl).find(item => item.locator === region.locator);
            return { live: rechecked?.digest === region.digest && rechecked.source === region.source ? 'live' : 'changed', at: at(), region: rechecked };
          } catch { return { live: 'unavailable', at: at() }; }
        }, signal, purchase);
        if (revision) saved.push(revision);
        if (!signal.aborted) {
          store.db.prepare('UPDATE offer_frontier SET cursor=?,content_digest=?,lease_until=? WHERE url=? AND lease=?')
            .run(offset + 1, digest, store.now() + 180_000, job.url, job.lease);
          await this.deliver(signal);
        }
      }
      const remaining = offset < regions.length;
      const finish = () => finishSource(store, job, { delay: capped ? nextOfferCycle(store.now()) - store.now() : remaining ? 0 : REFRESH_MS,
        cursor: remaining ? offset : 0, digest });
      if (seller && !signal.aborted && saved.length && saved.length === prepared.length) {
        store.transaction(() => {
          if (finish()) saveSellerSchedule(store, config, { version: 1, requestedUrl: job.url, finalUrl: source,
            observedAtMs: Date.parse(observedAt), pageDigest: digest, regions: saved });
        });
      } else finish();
    } catch (error) {
      this.report?.fetchError(error instanceof TransportError ? error.code : 'source_failed');
      if (!signal.aborted && error instanceof TransportError && ['access_restricted','login_required'].includes(error.code)) {
        await this.failedFetch(job.url, signal);
      }
      const held = error instanceof TransportError &&
        (['source_blocked', 'source_backoff', 'access_restricted', 'login_required', 'robots_denied', 'robots_unavailable'].includes(error.code)
          || isOriginFailure(error.code));
      const now = store.now();
      const retry = error instanceof TransportError ? error.retryAt ?? 0 : 0;
      const delay = Math.max(held ? nextOfferCycle(now) - now : RETRY_MS, retry - now);
      finishSource(store, job, { delay: signal.aborted ? 0 : delay, cursor: job.cursor });
    }
  }

  coverage() {
    const ready = new Set(this.readyScopes.filter(scope => this.isReadyScope(scope)).map(scope => scope.variant!.site_model_id!));
    const missing = (this.catalog?.models ?? []).filter(model => !ready.has(model.id));
    return { official_scope_revision: this.scopeRevision || null, official_sync_status: this.syncStatus,
      ready_official_variants: [...ready], missing_official_coverage: missing.map(model => model.id),
      official_coverage_reasons: Object.fromEntries(missing.map(model => [model.id, this.coverageIssue(model.id, model.brand)])),
      official_price_checks: Object.fromEntries(this.officialChecks) };
  }

  private deliver(signal: AbortSignal) {
    return deliverOffer(this.deps.store, this.deps.site, signal, (kind, offer) => {
      this.report?.count(kind);
      if (this.report && kind === 'items_published' && 'facts' in offer) {
        // Receipts may arrive in another cycle or after a restart. Reuse the
        // family assigned to the verified revision, including mobile/bundle.
        const row = this.deps.store.db.prepare(`SELECT json_extract(e.data,'$.family') AS family
          FROM offer_product_revisions r JOIN offer_metric_events e ON e.id='verify:'||r.id
          WHERE r.url=? AND r.locator=? AND r.offer_id=?
          ORDER BY r.observed_at DESC LIMIT 1`).get(offer.facts.source_url, offer.locator, offer.offer_id) as { family: ProductFamily | null } | undefined;
        this.report.family(row?.family ?? offer.facts.category).published++;
      }
    });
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

export function daemonHeartbeat(activeStore: CollectorStore, liveRunner: OfferRunner, dir: string, interval: number) {
  const owner = identity();
  let activity: ReturnType<typeof offerActivity> | undefined;
  let activityDue = 0;
  return () => {
    const at = Date.now();
    if (at >= activityDue) {
      activity = offerActivity(activeStore);
      activityDue = at + 60_000;
    }
    atomicState(join(dir, 'daemon-heartbeat.json'), { identity: owner, at });
    const status = { at, heartbeat_at: new Date(at).toISOString(), pid: process.pid, idle_tick_ms: interval,
      ...activity, ...liveRunner.coverage(), ...liveRunner.report?.heartbeat() };
    atomicState(join(dir, 'offer-heartbeat.json'), status);
    atomicState(join(dir, 'heartbeat.json'), { collector: 'offers', ...status });
  };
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
    const beat = daemonHeartbeat(activeStore, liveRunner, dir, interval);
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

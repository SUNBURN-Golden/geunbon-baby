import { closeSync, constants, openSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CODEX_MODEL, LEGACY_CODEX_MODEL, LEGACY_PRICE_MODELS } from '../../../shared/deal-price-evidence';
import { safePath } from '../deepseek-web/atomic-state';
import type { DeferredClue, ProductFamily } from './admission';
import type { ModelOutcome } from './collector-providers';

// Keep the provider label stable for reports from previous deployments.
const verificationProvider = (model: string | null) =>
  model === CODEX_MODEL || model === LEGACY_CODEX_MODEL ? 'codex' : model === LEGACY_PRICE_MODELS[0] ? 'deepseek' : model;

type Count = 'candidates' | 'items_extracted' | 'items_sent_to_review' | 'items_eligible' | 'items_published'
  | 'sources_scanned' | 'sources_claimed' | 'regions_seen';
type Counts = Record<Count, number>;
type Usage = { attempted: number; succeeded: number; tokens: number; unknown_tokens: number; error_tokens: number; success_tokens: number };

const emptyUsage = (): Usage => ({ attempted: 0, succeeded: 0, tokens: 0, unknown_tokens: 0, error_tokens: 0, success_tokens: 0 });
function addUsage(stats: Usage, error: string | null, tokens: number | null) {
  stats.attempted++;
  if (!error) stats.succeeded++;
  if (tokens === null) stats.unknown_tokens++;
  else {
    stats.tokens += tokens;
    stats[error ? 'error_tokens' : 'success_tokens'] += tokens;
  }
}

function emptyFamily() {
  return {
    discovered: 0, prefilter_rejected_by_reason: {} as Record<string, number>,
    extraction_attempted: 0, extraction_parsed: 0, extraction_with_supported_price: 0,
    verification_attempted: 0, verification_succeeded: 0, cache_hit: 0, official_coverage_ready: 0,
    official_extraction_attempted: 0, official_verification_attempted: 0, verified: 0, published: 0,
  };
}
type FamilyCounts = ReturnType<typeof emptyFamily>;

function emptySource() {
  return {
    pages_prepared: 0, zero_region_pages: 0, regions_prepared: 0, target_regions: 0,
    no_campaign_by_family: {} as Partial<Record<ProductFamily, number>>,
    no_campaign_before_product: 0, no_campaign_at_admission: 0, extraction_admitted: 0,
    deferred_clues: { missing_offer_price: 0, missing_deadline: 0 },
  };
}
type SourceAdmissionStats = ReturnType<typeof emptySource>;
const allEmpty = (stats?: SourceAdmissionStats) => stats && stats.pages_prepared >= 5 &&
  stats.zero_region_pages === stats.pages_prepared;

export class OfferReport {
  private sources = new Map<string, SourceAdmissionStats>();
  private counts: Counts = this.emptyCounts();
  private families: Partial<Record<ProductFamily, FamilyCounts>> = {};
  private models: Record<string, Usage & { by_effort: Record<string, Usage> }> = {};
  private errors: Record<string, number> = {};
  private fetchErrors: Record<string, number> = {};
  private provider: string | null = null;
  private verification: string | null = null;
  private extractionEffort: string | null = null;
  private verificationEffort: string | null = null;
  private fallback: string | null = null;
  private verificationReason: string | null = null;
  private work = false;
  private checkpointed = false;
  private completed: ReturnType<OfferReport['summary']> | null = null;

  constructor(private readonly dir: string, private readonly run: string, private cycle: string) {}

  private emptyCounts(): Counts {
    return { candidates: 0, items_extracted: 0, items_sent_to_review: 0, items_eligible: 0, items_published: 0,
      sources_scanned: 0, sources_claimed: 0, regions_seen: 0 };
  }

  private append(file: string, data: object) {
    try {
      const fd = openSync(safePath(join(this.dir, file)), constants.O_CREAT | constants.O_APPEND | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
      try {
        writeFileSync(fd, JSON.stringify({
          collector: 'offers', at: new Date().toISOString(), cycle_id: 'offers:' + this.run + ':' + this.cycle, ...data,
        }) + '\n');
      } finally { closeSync(fd); }
    } catch { console.error('offer_report_unavailable'); }
  }

  advance(cycle: string) {
    if (this.cycle === cycle) return;
    this.finish();
    this.cycle = cycle;
    this.counts = this.emptyCounts();
    this.families = {};
    this.sources.clear();
    this.models = {};
    this.errors = {};
    this.fetchErrors = {};
    this.extractionEffort = this.verificationEffort = null;
    this.provider = this.verification = this.fallback = this.verificationReason = null;
    this.work = false;
    this.checkpointed = false;
  }

  count(kind: Count, count = 1) {
    this.work = true;
    this.counts[kind] += count;
  }

  fetchError(code: string) {
    this.fetchErrors[code] = (this.fetchErrors[code] ?? 0) + 1;
  }

  family(name: ProductFamily) {
    this.work = true;
    return this.families[name] ??= emptyFamily();
  }

  prefilter(name: ProductFamily, reasons: string[]) {
    const stats = this.family(name);
    stats.discovered++;
    for (const reason of new Set(reasons)) {
      const rejected = stats.prefilter_rejected_by_reason;
      rejected[reason] = (rejected[reason] ?? 0) + 1;
    }
  }

  private source(hostname: string) {
    this.work = true;
    const host = hostname.toLowerCase().replace(/\.$/, '');
    const key = this.sources.has(host) || this.sources.size < 64 ? host : '__other__';
    let stats = this.sources.get(key);
    if (!stats) {
      stats = emptySource();
      this.sources.set(key, stats);
    }
    return stats;
  }

  preparedPage(hostname: string, regions: number, targets: number) {
    const stats = this.source(hostname);
    stats.pages_prepared++;
    if (!regions) stats.zero_region_pages++;
    stats.regions_prepared += regions;
    stats.target_regions += targets;
  }

  noCampaign(hostname: string, family: ProductFamily, stage: 'before_product' | 'at_admission') {
    const stats = this.source(hostname);
    stats[stage === 'before_product' ? 'no_campaign_before_product' : 'no_campaign_at_admission']++;
    const counts = stats.no_campaign_by_family;
    counts[family] = (counts[family] ?? 0) + 1;
  }

  admitted(hostname: string, deferred: DeferredClue[]) {
    const stats = this.source(hostname);
    stats.extraction_admitted++;
    for (const clue of deferred) stats.deferred_clues[clue]++;
  }

  model(outcome: ModelOutcome) {
    const { role, provider, reasoning_effort, fallback_reason, attempted, error, tokens, product, evidence, family, field, parsed, supported_price } = outcome;
    this.work = true;
    const stats = this.models[provider] ??= { ...emptyUsage(), by_effort: {} };
    if (attempted) {
      addUsage(stats, error, tokens);
      if (reasoning_effort) addUsage(stats.by_effort[reasoning_effort] ??= emptyUsage(), error, tokens);
      if (family) {
        const counts = this.family(family);
        if (evidence === 'official') counts[role === 'verification' ? 'official_verification_attempted' : 'official_extraction_attempted']++;
        else if (role === 'extraction') {
          counts.extraction_attempted++;
          if (parsed) counts.extraction_parsed++;
          if (supported_price) counts.extraction_with_supported_price++;
        } else {
          counts.verification_attempted++;
          if (!error) counts.verification_succeeded++;
        }
      }
    }
    if (error) this.errors[error] = (this.errors[error] ?? 0) + 1;
    if (role === 'extraction') {
      if (attempted) { this.provider = provider; this.extractionEffort = reasoning_effort ?? null; }
      this.fallback = fallback_reason ?? this.fallback;
    } else {
      if (attempted) { this.verification = provider; this.verificationEffort = reasoning_effort ?? null; }
      this.verificationReason = fallback_reason ?? this.verificationReason;
    }
    this.append('outcomes.jsonl', { type: 'model_call', role, provider, reasoning_effort, fallback_reason, attempted, error, tokens, product, evidence, family, field, parsed, supported_price,
      ...(role === 'verification' ? { verification_provider: verificationProvider(provider), verification_reason: fallback_reason } : {}) });
  }

  product(product: string, extracted: boolean, gates: string[], family?: ProductFamily) {
    this.append('outcomes.jsonl', { type: 'product', product, family, extracted, gates });
  }

  private summary() {
    const totals = Object.values(this.models);
    return { cycle_id: 'offers:' + this.run + ':' + this.cycle, ...this.counts, provider: this.provider,
      reasoning_effort: this.extractionEffort, verification_model: this.verification, verification_reasoning_effort: this.verificationEffort,
      fallback_reason: this.fallback, verification_provider: verificationProvider(this.verification),
      verification_reason: this.verificationReason, providers: structuredClone(this.models), provider_errors: { ...this.errors },
      admission_by_source: structuredClone(Object.fromEntries(this.sources)),
      fetch_errors: { ...this.fetchErrors }, product_families: structuredClone(this.families),
      codex_calls_attempted: this.models[CODEX_MODEL]?.attempted ?? 0, codex_calls_succeeded: this.models[CODEX_MODEL]?.succeeded ?? 0,
      calls_attempted: totals.reduce((sum, row) => sum + row.attempted, 0),
      total_tokens_reported: totals.reduce((sum, row) => sum + row.tokens, 0) };
  }

  heartbeat() {
    return { ...this.summary(), last_completed_cycle: this.completed };
  }

  checkpoint() {
    if (this.checkpointed || this.counts.candidates === 0) return;
    this.append('cycle-audit.jsonl', { ...this.summary(), phase: 'first_candidate' });
    this.checkpointed = true;
  }

  finish() {
    if (!this.work) return;
    for (const [hostname, stats] of this.sources) {
      if (hostname === '__other__' || !allEmpty(stats) || !allEmpty(this.completed?.admission_by_source[hostname])) continue;
      this.append('outcomes.jsonl', { type: 'warning', code: 'zero_region_pages', hostname,
        pages_prepared: stats.pages_prepared, zero_region_pages: stats.zero_region_pages });
    }
    this.completed = this.summary();
    this.append('cycle-audit.jsonl', { ...this.completed, phase: 'completed' });
    this.work = false;
  }
}

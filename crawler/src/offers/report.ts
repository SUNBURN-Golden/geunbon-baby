import { closeSync, constants, openSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CODEX_MODEL, PRICE_MODELS } from '../../../shared/deal-price-evidence';
import { safePath } from '../deepseek-web/atomic-state';
import type { ModelOutcome } from './collector-providers';

// Report the provider that produced the verification reading, not its raw
// model ID: Codex and DeepSeek fallbacks use distinctive model names.
const verificationProvider = (model: string | null) =>
  model === CODEX_MODEL ? 'codex' : model === PRICE_MODELS[0] ? 'deepseek' : model;

type Count = 'candidates' | 'items_extracted' | 'items_sent_to_review' | 'items_eligible' | 'items_published'
  | 'sources_scanned' | 'sources_claimed' | 'regions_seen';
type Counts = Record<Count, number>;
type Usage = { attempted: number; succeeded: number; tokens: number; unknown_tokens: number };

export class OfferReport {
  private counts: Counts = this.emptyCounts();
  private models: Record<string, Usage> = {};
  private errors: Record<string, number> = {};
  private fetchErrors: Record<string, number> = {};
  private provider: string | null = null;
  private verification: string | null = null;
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
    this.models = {};
    this.errors = {};
    this.fetchErrors = {};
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

  model(outcome: ModelOutcome) {
    const { role, provider, fallback_reason, attempted, error, tokens, product, evidence } = outcome;
    this.work = true;
    const stats = this.models[provider] ??= { attempted: 0, succeeded: 0, tokens: 0, unknown_tokens: 0 };
    if (attempted) {
      stats.attempted++;
      if (!error) stats.succeeded++;
      if (tokens === null) stats.unknown_tokens++;
      else stats.tokens += tokens;
    }
    if (error) this.errors[error] = (this.errors[error] ?? 0) + 1;
    if (role === 'extraction') {
      if (attempted) this.provider = provider;
      this.fallback = fallback_reason ?? this.fallback;
    } else {
      if (attempted) this.verification = provider;
      this.verificationReason = fallback_reason ?? this.verificationReason;
    }
    this.append('outcomes.jsonl', { type: 'model_call', role, provider, fallback_reason, attempted, error, tokens, product, evidence,
      ...(role === 'verification' ? { verification_provider: verificationProvider(provider), verification_reason: fallback_reason } : {}) });
  }

  product(product: string, extracted: boolean, gates: string[]) {
    this.append('outcomes.jsonl', { type: 'product', product, extracted, gates });
  }

  private summary() {
    const totals = Object.values(this.models);
    return { cycle_id: 'offers:' + this.run + ':' + this.cycle, ...this.counts, provider: this.provider,
      fallback_reason: this.fallback, verification_provider: verificationProvider(this.verification),
      verification_reason: this.verificationReason, providers: structuredClone(this.models), provider_errors: { ...this.errors },
      fetch_errors: { ...this.fetchErrors },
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
    this.completed = this.summary();
    this.append('cycle-audit.jsonl', { ...this.completed, phase: 'completed' });
    this.work = false;
  }
}

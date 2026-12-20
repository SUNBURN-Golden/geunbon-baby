import { CODEX_MODEL, PRICE_MODELS } from '../../../shared/deal-price-evidence';
import type { CollectorStore } from '../store';
import { isGlobalEmergencyStop } from '../deepseek-web/domain-policy';
import { codexClient, CODEX_REASONING_EFFORTS, CODEX_TIMEOUT_MS, type CodexReasoningEffort } from './codex';
import type { OfferConfig, ProviderName } from './config';
import { accountCodex, inspectOutput, ProviderFailure, providerClient, type CallScope, type CompletionInput, type ProviderClients } from './providers';
import type { OfferTransport } from './transport';

export type ModelOutcome = CallScope & {
  role: ProviderName; provider: string; fallback_reason: string | null; attempted: boolean;
  error: string | null; tokens: number | null; field?: string; parsed?: boolean; supported_price?: boolean;
};

type VerificationProvider = 'qwen' | 'deepseek' | 'codex';
const verificationProviders: readonly VerificationProvider[] = ['qwen', 'codex', 'deepseek'];
const retryableUnavailable = new Set(['offer_provider_unavailable', 'offer_provider_network', 'offer_provider_timeout', 'source_backoff']);
const codexUnavailable = new Set(['codex_unavailable', 'codex_timeout', 'codex_spawn']);
function retryReason(provider: 'deepseek' | 'qwen', error: unknown) {
  if (!(error instanceof ProviderFailure)) return null;
  if (error.status && (provider === 'qwen' || [401, 402, 403, 429].includes(error.status) || error.status >= 500)) {
    return provider + '_' + error.status;
  }
  if (retryableUnavailable.has(error.code)) return provider + '_' + error.code.replace('offer_provider_', '');
  return null;
}
function verificationRetryReason(provider: VerificationProvider, error: unknown) {
  if (provider === 'codex') {
    return error instanceof ProviderFailure && codexUnavailable.has(error.code) ? error.code : null;
  }
  return retryReason(provider, error);
}
// The verification chain is ordered from the primary reader to the last
// resort. Each entry is an independent completion over the original evidence.
function verificationChain() {
  const configured = process.env.VERIFICATION_PROVIDER_CHAIN ?? verificationProviders.join(',');
  const chain = configured.split(',').map(provider => provider.trim().toLowerCase());
  if (chain.some(provider => !verificationProviders.includes(provider as VerificationProvider)) ||
      new Set(chain).size !== chain.length) throw new Error('invalid_verification_provider_chain');
  return chain as VerificationProvider[];
}
// Verification reads with a lighter Codex reasoning level than extraction;
// the model id stays the same, so evidence model allowlists are unaffected.
function verificationCodexEffort(): CodexReasoningEffort {
  const effort = (process.env.VERIFICATION_CODEX_REASONING_EFFORT ?? 'medium').trim().toLowerCase();
  if (!CODEX_REASONING_EFFORTS.includes(effort as CodexReasoningEffort)) throw new Error('invalid_verification_codex_reasoning_effort');
  return effort as CodexReasoningEffort;
}

export function collectorProviders(store: CollectorStore, config: OfferConfig, transport: OfferTransport,
  observe: (outcome: ModelOutcome) => void, options: Parameters<typeof codexClient>[0] = {}) {
  const mode = process.env.EXTRACTION_PROVIDER ?? 'auto';
  if (!['auto', 'deepseek', 'codex'].includes(mode)) throw new Error('invalid_extraction_provider');
  const chain = verificationChain();
  const cli = codexClient(options);
  const verificationCli = codexClient({ ...options, reasoningEffort: verificationCodexEffort() });
  const http = providerClient(store, config, transport, true);
  const deepseekHttp = providerClient(store, config, transport, true, 'deepseek');
  const readers: Record<VerificationProvider, { model: string; via: ProviderClients }> = {
    qwen: { model: PRICE_MODELS[1], via: http },
    deepseek: { model: PRICE_MODELS[0], via: deepseekHttp },
    codex: { model: CODEX_MODEL, via: http },
  };
  let cycle: string | undefined, extractionFallback: string | null = null;
  let verificationSkipped = new Map<VerificationProvider, { reason: string; code: string }>();
  let queue: Promise<unknown> = Promise.resolve();

  const call = async (name: ProviderName, input: CompletionInput, scope: CallScope, provider: string, fallback_reason: string | null,
    via: ProviderClients = http) => {
    const row = { ...scope, role: name, provider, fallback_reason };
    let charge: string | undefined;
    const charged = { ...scope, onCharge: (id: string) => { charge = id; } };
    const record = (outcome: ModelOutcome) => {
      if (charge && outcome.attempted) {
        store.db.prepare(`UPDATE offer_metric_events SET data=json_set(data,'$.error',?) WHERE id=?`).run(outcome.error, charge);
      }
      observe(outcome);
    };
    let result;
    try {
      if (provider === CODEX_MODEL) {
        const task = queue.then(() => {
          if (input.signal?.aborted || isGlobalEmergencyStop(store)) throw new ProviderFailure('offer_provider_cancelled', false);
          return accountCodex(store, config, name, input, charged, options.timeout ?? CODEX_TIMEOUT_MS,
            name === 'extraction' ? cli : verificationCli);
        });
        queue = task.catch(() => {});
        result = await task;
      } else result = await via(name, input, charged);
      const diagnosis = inspectOutput(input, result.content);
      record({ ...row, attempted: true, parsed: true, ...diagnosis, tokens: result.usage.total_tokens });
    } catch (error) {
      const failure = error instanceof ProviderFailure ? error : new ProviderFailure('response_incomplete', true);
      record({ ...row, attempted: failure.attempted, error: failure.status ? 'http_' + failure.status : failure.code,
        field: failure.field, tokens: result?.usage.total_tokens ?? failure.tokens ?? null });
      throw failure;
    }
    return result;
  };

  const complete: ProviderClients = async (name, input, scope) => {
    if (cycle !== scope.cycle) {
      cycle = scope.cycle;
      extractionFallback = null;
      verificationSkipped = new Map();
    }
    if (name === 'extraction') {
      if (mode === 'codex') return call(name, input, scope, CODEX_MODEL, 'codex_forced');
      if (!extractionFallback) {
        try { return await call(name, input, scope, PRICE_MODELS[0], null); }
        catch (error) {
          extractionFallback = mode === 'auto' && !input.signal?.aborted ? retryReason('deepseek', error) : null;
          if (!extractionFallback) throw error;
        }
      }
      return call(name, input, scope, CODEX_MODEL, extractionFallback);
    }

    // Try the configured verification readers in order. A reader that is
    // unavailable is remembered for the rest of the cycle, so later products
    // start at the first reader still worth calling. Every attempt is a
    // separate completion over only the original evidence; no reading is
    // passed on, so the two readings stay independent.
    const skipped: string[] = [];
    for (const provider of chain) {
      const remembered = verificationSkipped.get(provider);
      if (remembered) { skipped.push(remembered.reason); continue; }
      const { model, via } = readers[provider];
      try {
        return await call(name, input, scope, model, skipped.length ? skipped.join('>') : null, via);
      } catch (error) {
        const reason = input.signal?.aborted ? null : verificationRetryReason(provider, error);
        if (!reason) throw error;
        verificationSkipped.set(provider, {
          reason, code: error instanceof ProviderFailure ? error.code : 'offer_provider_unavailable',
        });
        skipped.push(reason);
      }
    }
    const last = verificationSkipped.get(chain[chain.length - 1]);
    throw new ProviderFailure(last?.code ?? 'offer_provider_unavailable', false);
  };
  return complete;
}

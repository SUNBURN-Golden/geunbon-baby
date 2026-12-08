import { CODEX_MODEL, PRICE_MODELS, readProviderReading } from '../../../shared/deal-price-evidence';
import type { CollectorStore } from '../store';
import { isGlobalEmergencyStop } from '../deepseek-web/domain-policy';
import { codexClient, CODEX_TIMEOUT_MS } from './codex';
import type { OfferConfig, ProviderName } from './config';
import { METADATA_OUTPUT_SCHEMA, parseExtraction } from './evidence';
import { accountCodex, parseProductReading, PRODUCT_OUTPUT_SCHEMA, ProviderFailure, providerClient, type CallScope, type CompletionInput, type ProviderClients } from './providers';
import type { OfferTransport } from './transport';

export type ModelOutcome = CallScope & {
  role: ProviderName; provider: string; fallback_reason: string | null; attempted: boolean;
  error: string | null; tokens: number | null;
};

const unavailable = new Set(['offer_provider_unavailable', 'offer_provider_network', 'offer_provider_timeout', 'source_backoff']);
function retryReason(provider: 'deepseek' | 'qwen', error: unknown) {
  if (!(error instanceof ProviderFailure)) return null;
  if (error.status && (provider === 'qwen' || [401, 402, 403, 429].includes(error.status) || error.status >= 500)) {
    return provider + '_' + error.status;
  }
  if (unavailable.has(error.code)) return provider + '_' + error.code.replace('offer_provider_', '');
  if (provider === 'qwen' && error.code === 'offer_provider_budget') return 'qwen_budget';
  return null;
}

export function collectorProviders(store: CollectorStore, config: OfferConfig, transport: OfferTransport,
  observe: (outcome: ModelOutcome) => void, options: Parameters<typeof codexClient>[0] = {}) {
  const mode = process.env.EXTRACTION_PROVIDER ?? 'auto';
  if (!['auto', 'deepseek', 'codex'].includes(mode)) throw new Error('invalid_extraction_provider');
  const fallback = process.env.VERIFICATION_FALLBACK_PROVIDER ?? 'codex';
  if (!['deepseek', 'codex'].includes(fallback)) throw new Error('invalid_verification_fallback_provider');
  const cli = codexClient(options);
  const http = providerClient(store, config, transport, true);
  const deepseekHttp = providerClient(store, config, transport, true, 'deepseek');
  let cycle: string | undefined, extractionFallback: string | null = null, verificationFallback: string | null = null;
  let queue: Promise<unknown> = Promise.resolve();

  const call = async (name: ProviderName, input: CompletionInput, scope: CallScope, provider: string, fallback_reason: string | null,
    via: ProviderClients = http) => {
    const row = { ...scope, role: name, provider, fallback_reason };
    let result;
    try {
      if (provider === CODEX_MODEL) {
        const task = queue.then(() => {
          if (input.signal?.aborted || isGlobalEmergencyStop(store)) throw new ProviderFailure('offer_provider_cancelled', false);
          return accountCodex(store, config, name, input, scope, options.timeout ?? CODEX_TIMEOUT_MS, cli);
        });
        queue = task.catch(() => {});
        result = await task;
      } else result = await via(name, input, scope);
      const content = result.content;
      const reading = input.schema === PRODUCT_OUTPUT_SCHEMA ? parseProductReading(content) :
        input.schema === METADATA_OUTPUT_SCHEMA ? parseExtraction(content) : readProviderReading(JSON.parse(content));
      if (!reading) {
        throw new ProviderFailure('offer_provider_output', true);
      }
    } catch (error) {
      const failure = error instanceof ProviderFailure ? error : new ProviderFailure('offer_provider_output', true);
      observe({ ...row, attempted: failure.attempted, error: failure.status ? 'http_' + failure.status : failure.code, tokens: result?.usage.total_tokens ?? null });
      throw failure;
    }
    observe({ ...row, attempted: true, error: null, tokens: result.usage.total_tokens });
    return result;
  };

  const complete: ProviderClients = async (name, input, scope) => {
    if (cycle !== scope.cycle) {
      cycle = scope.cycle;
      extractionFallback = verificationFallback = null;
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

    // Prefer Qwen. If both services are down, run a separate completion with
    // the original evidence and no access to the first reading. The fallback
    // provider is Codex by default and DeepSeek when configured.
    if (!verificationFallback) {
      try { return await call(name, input, scope, PRICE_MODELS[1], null); }
      catch (error) {
        verificationFallback = input.signal?.aborted ? null : retryReason('qwen', error);
        if (!verificationFallback) throw error;
      }
    }
    if (fallback === 'deepseek') return call(name, input, scope, PRICE_MODELS[0], verificationFallback, deepseekHttp);
    return call(name, input, scope, CODEX_MODEL, verificationFallback);
  };
  return complete;
}

import { CODEX_MODEL, PRICE_MODELS } from '../../../shared/deal-price-evidence';
import type { CollectorStore } from '../store';
import { isGlobalEmergencyStop } from '../deepseek-web/domain-policy';
import { codexClient, CODEX_REASONING_EFFORTS, CODEX_TIMEOUT_MS, DEFAULT_CODEX_EFFORT, type CodexReasoningEffort } from './codex';
import type { OfferConfig, ProviderName } from './config';
import { accountCodex, inspectOutput, ProviderFailure, providerClient, type CallScope, type CompletionInput, type ProviderClients } from './providers';
import type { OfferTransport } from './transport';

export type ModelOutcome = CallScope & {
  role: ProviderName; provider: string; fallback_reason: string | null; attempted: boolean;
  error: string | null; tokens: number | null; field?: string; parsed?: boolean; supported_price?: boolean;
};

type VerificationProvider = 'qwen' | 'codex';
const retryableUnavailable = new Set(['offer_provider_unavailable', 'offer_provider_network', 'offer_provider_timeout', 'source_backoff']);
const codexUnavailable = new Set(['codex_unavailable', 'codex_timeout', 'codex_spawn']);
function verificationRetryReason(provider: VerificationProvider, error: unknown) {
  if (!(error instanceof ProviderFailure)) return null;
  if (provider === 'codex') return codexUnavailable.has(error.code) ? error.code : null;
  if (error.status) return 'qwen_' + error.status;
  return retryableUnavailable.has(error.code) ? 'qwen_' + error.code.replace('offer_provider_', '') : null;
}
function verificationChain(): VerificationProvider[] {
  const configured = process.env.VERIFICATION_PROVIDER_CHAIN ?? 'qwen,codex';
  const chain = configured.split(',').map(provider => provider.trim().toLowerCase());
  if (chain.some(provider => !['qwen', 'codex', 'deepseek'].includes(provider)) ||
      new Set(chain).size !== chain.length) throw new Error('invalid_verification_provider_chain');
  // Preserve order for existing settings such as qwen,deepseek,codex.
  // Do not charge twice for the same Codex fallback.
  return [...new Set(chain.map((provider): VerificationProvider => provider === 'qwen' ? 'qwen' : 'codex'))];
}
function validateVerificationCodexEffort() {
  const effort = (process.env.VERIFICATION_CODEX_REASONING_EFFORT ?? DEFAULT_CODEX_EFFORT).trim().toLowerCase();
  if (!CODEX_REASONING_EFFORTS.includes(effort as CodexReasoningEffort)) throw new Error('invalid_verification_codex_reasoning_effort');
}

export function collectorProviders(store: CollectorStore, config: OfferConfig, transport: OfferTransport,
  observe: (outcome: ModelOutcome) => void, options: Parameters<typeof codexClient>[0] = {}) {
  // Both historical values (auto and deepseek) now use the same Codex reader.
  const mode = process.env.EXTRACTION_PROVIDER ?? 'codex';
  if (!['auto', 'deepseek', 'codex'].includes(mode)) throw new Error('invalid_extraction_provider');
  const chain = verificationChain();
  // Validate legacy settings, but both independent Astra sessions use xhigh.
  validateVerificationCodexEffort();
  const cliOptions = { ...options, reasoningEffort: DEFAULT_CODEX_EFFORT } as const;
  const primary = providerClient(store, config, transport, cliOptions);
  const verificationCli = codexClient({ ...cliOptions,
    maxOutputTokens: config.providers.verification.max_output_tokens });
  let cycle: string | undefined;
  let verificationSkipped = new Map<VerificationProvider, { reason: string; code: string }>();
  let queue: Promise<unknown> = Promise.resolve();

  const call = async (name: ProviderName, input: CompletionInput, scope: CallScope, provider: string, fallback_reason: string | null) => {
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
          if (name === 'extraction') return primary(name, input, charged);
          return accountCodex(store, config, name, input, charged, options.timeout ?? CODEX_TIMEOUT_MS, verificationCli);
        });
        queue = task.catch(() => {});
        result = await task;
      } else result = await primary(name, input, charged);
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
      verificationSkipped = new Map();
    }
    if (name === 'extraction') return call(name, input, scope, CODEX_MODEL, null);

    // Try the configured verification readers in order. A reader that is
    // unavailable is remembered for the rest of the cycle, so later products
    // start at the first reader still worth calling. Every attempt is a
    // separate completion over only the original evidence; no reading is
    // passed on, so the two readings stay independent.
    const skipped: string[] = [];
    for (const provider of chain) {
      const remembered = verificationSkipped.get(provider);
      if (remembered) { skipped.push(remembered.reason); continue; }
      const model = provider === 'codex' ? CODEX_MODEL : PRICE_MODELS[1];
      try {
        return await call(name, input, scope, model, skipped.length ? skipped.join('>') : null);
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

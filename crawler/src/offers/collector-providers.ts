import { PRICE_READERS, type PriceReader } from '../../../shared/deal-price-evidence';
import type { CollectorStore } from '../store';
import { isGlobalEmergencyStop } from '../deepseek-web/domain-policy';
import { type codexClient, CODEX_REASONING_EFFORTS, DEFAULT_CODEX_EFFORT, type CodexReasoningEffort } from './codex';
import type { OfferConfig, ProviderName } from './config';
import { inspectOutput, ProviderFailure, providerClient, type CallScope, type CompletionInput, type ProviderClients } from './providers';
import type { OfferTransport } from './transport';

export type ModelOutcome = CallScope & {
  role: ProviderName; provider: string; reasoning_effort?: string; fallback_reason: string | null; attempted: boolean;
  error: string | null; tokens: number | null; field?: string; parsed?: boolean; supported_price?: boolean;
};

const codexUnavailable = new Set(['codex_unavailable', 'codex_timeout', 'codex_spawn', 'codex_exit']);
type VerificationSlot = 'qwen' | 'codex';
function verificationChain(): VerificationSlot[] {
  const configured = process.env.VERIFICATION_PROVIDER_CHAIN ?? 'qwen,codex';
  const chain = configured.split(',').map(provider => provider.trim().toLowerCase());
  if (chain.some(provider => !['qwen', 'codex', 'deepseek'].includes(provider)) ||
      new Set(chain).size !== chain.length) throw new Error('invalid_verification_provider_chain');
  // These are legacy slot names. Retry state belongs to the slot, even
  // though both now launch the same model and effort in fresh sessions.
  return [...new Set(chain.map(provider => provider === 'qwen' ? 'qwen' : 'codex'))];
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
  // Legacy effort settings are validated but cannot override either slot.
  validateVerificationCodexEffort();
  const read = providerClient(store, config, transport, options);
  let cycle: string | undefined;
  const verificationSkipped = new Map<VerificationSlot, string>();
  let queue: Promise<unknown> = Promise.resolve();

  const call = async (name: ProviderName, input: CompletionInput, scope: CallScope, reader: PriceReader, fallback_reason: string | null) => {
    const row = { ...scope, role: name, provider: reader.model, reasoning_effort: reader.reasoning_effort, fallback_reason };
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
      const task = queue.then(() => {
        if (input.signal?.aborted || isGlobalEmergencyStop(store)) throw new ProviderFailure('offer_provider_cancelled', false);
        return read(name, input, charged, reader);
      });
      queue = task.catch(() => {});
      result = await task;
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
      verificationSkipped.clear();
    }
    if (name === 'extraction') return call(name, input, scope, PRICE_READERS[0], null);

    // Keep using a working fallback for the rest of the cycle. Each reader
    // receives only the original evidence so the readings stay independent.
    const skipped: string[] = [];
    for (const slot of chain) {
      const remembered = verificationSkipped.get(slot);
      if (remembered) { skipped.push(remembered); continue; }
      try {
        return await call(name, input, scope, PRICE_READERS[1], skipped.length ? skipped.join('>') : null);
      } catch (error) {
        if (input.signal?.aborted || !(error instanceof ProviderFailure) || !codexUnavailable.has(error.code)) throw error;
        verificationSkipped.set(slot, error.code);
        skipped.push(error.code);
      }
    }
    // The same CLI can exit temporarily (e.g. exit 75) for both verification slots.
    // If the chain is exhausted, let the next product retry only those exits.
    for (const [slot, reason] of verificationSkipped) {
      if (reason === 'codex_exit') verificationSkipped.delete(slot);
    }
    throw new ProviderFailure(skipped.at(-1) ?? 'offer_provider_unavailable', false);
  };
  // Slot identity controls retries. Both slots now have the same cache identity.
  const readerFor = (name: ProviderName, requestedCycle: string) => name === 'extraction' ? PRICE_READERS[0] :
    chain.some(slot => cycle !== requestedCycle || !verificationSkipped.has(slot)) ? PRICE_READERS[1] : undefined;
  return Object.assign(complete, { readerFor });
}

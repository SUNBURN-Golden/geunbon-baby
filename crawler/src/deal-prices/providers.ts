import { PRICE_READERS, type PriceReader } from '../../../shared/deal-price-evidence';
import { codexClient } from '../offers/codex';
import type { DeepSeekClient } from '../deepseek-web/types';
import type { PriceCompletion, PriceUsage } from './verify';

export const priceVerificationEnabled = () => process.env.DEAL_PRICE_VERIFICATION === '1';

export function priceClient(reader: PriceReader): DeepSeekClient {
  return { complete: codexClient({ reasoningEffort: reader.reasoning_effort, maxOutputTokens: 8192 }) };
}

export function priceProviders(account: PriceUsage): PriceCompletion {
  const readers = PRICE_READERS.map(priceClient);
  return async (index, input) => {
    let response;
    try {
      response = await readers[index].complete(input);
      return response;
    } finally {
      account(PRICE_READERS[index], response?.usage ?? null);
    }
  };
}

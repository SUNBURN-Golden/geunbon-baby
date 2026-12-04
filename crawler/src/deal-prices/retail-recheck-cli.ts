import { offerConfig } from '../offers/config';
import { siteOrigin } from '../offers/delivery';
import { offerTransport } from '../offers/transport';
import { stateDir } from '../deepseek-web/config';
import { openRuntimeCollectorStore } from '../deepseek-web/runtime-store';
import { runRetailRecheck } from './retail-recheck';

export async function retailRecheckCli(args: string[]) {
  if (args.length > 1 || args.length === 1 && args[0] !== '--unchanged-only') throw new Error('retail_recheck_arguments');
  const config = offerConfig(), origin = siteOrigin(), dir = stateDir();
  const store = openRuntimeCollectorStore();
  try {
    const results = await runRetailRecheck({ store, config, origin, transport: offerTransport(store, dir),
      force: true, unchangedOnly: args.includes('--unchanged-only') });
    console.log(JSON.stringify(results, null, 2));
  } catch (error) {
    console.error(error instanceof Error && /^retail_recheck_[a-z_]+$/.test(error.message) ? error.message : 'retail_recheck_unavailable');
    process.exitCode = 1;
  } finally { store.close(); }
}

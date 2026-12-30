import { PRICE_VERIFIER, type PriceReader } from '../../shared/deal-price-evidence';
import { verifiedDealsCopy } from '../../lib/copy/deals.ko';
import { money } from '../../lib/data';
import type { PriceReview } from '../../lib/deal-price-review';

const readerLabel = (reader?: string | PriceReader | null) =>
  !reader ? '—' : typeof reader === 'string' ? reader : `${reader.model} (${reader.reasoning_effort})`;

export function PriceEvidenceReview({ proof, fallback = 'legacy' }: { proof?: PriceReview | null; fallback?: 'legacy' | 'withdrawn' }) {
  const reason = proof?.reason ?? fallback;
  const labels: Record<string, string> = verifiedDealsCopy.reasons;
  return <details>
    <summary>{verifiedDealsCopy.evidence} · {labels[reason] ?? reason}</summary>
    {proof && [proof.evidence.offer, proof.evidence.official].map((section, index) => section && <div key={index}>
      <p><a href={section.source.url} target="_blank" rel="noopener noreferrer">{index ? verifiedDealsCopy.officialSource : verifiedDealsCopy.offerSource}</a></p>
      <p>{verifiedDealsCopy.checked} <time dateTime={section.source.observed_at}>{section.source.observed_at}</time></p>
      <ol>{section.readings.map((reading, i) => <li key={i}>
        {readerLabel(proof.evidence.verifier === PRICE_VERIFIER ? proof.evidence.models[i] :
          proof.evidence.models[index ? 'official' : 'offer']?.[i])} · {money(reading?.amount)} {reading?.price?.quote} {reading?.deadline?.quote}
        {reading?.configuration && <p>{Object.values(reading.configuration).join(' · ')}</p>}
      </li>)}</ol>
    </div>)}
  </details>;
}

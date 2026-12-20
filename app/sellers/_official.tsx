import { publicName } from '../../lib/public-name';
import Link from 'next/link';
import { sellersCopy as copy } from '../../lib/copy/sellers.ko';
import { roundHref, type OfficialSellerBadge } from '../../lib/deals';

export function OfficialSellerBadges({ badges, handle }: { badges?: readonly OfficialSellerBadge[]; handle?: string }) {
  if (!badges?.length) return null;
  return <ul className="seller-official" aria-label={copy.official}>{badges.map(badge =>
    <li key={badge.digest}>
      <a href={badge.evidence_url} target="_blank" rel="noopener noreferrer" aria-label={`${publicName(badge.brand_id, '브랜드')} · ${copy.official} · ${copy.evidence}`}>
        {publicName(badge.brand_id, '브랜드')} · {copy.official}
      </a>
      {handle && (badge.campaign_id ? <> · <Link href={roundHref(handle,badge.campaign_id)}>{publicName(badge.title, copy.scopeCampaign)}</Link></> : <> · {copy.brandScope}</>)}
    </li>
  )}</ul>;
}

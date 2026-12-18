import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { environment } from '../../../lib/db';
import { activeDealsForInstagram } from '../../../lib/deals';
import {
  canShowInfluencerDeals, compactFollowers, findInfluencer, influencerHref, influencerPublicDescription, influencerShortName, tierBandKey,
} from '../../../lib/influencers';
import {
  followersLabel, influencerInstagramLabel, influencerProfileDescription, influencersBackLabel, influencersTitle,
} from '../../../lib/influencer-labels';
import { siteOrigin } from '../../../lib/public-xml';
import { InfluencerDeals } from '../_components';
import styles from '../influencers.module.css';

export const dynamic = 'force-dynamic';

type PageProps = { params: Promise<{ handle: string }> };

export async function generateMetadata({ params }: PageProps): Promise<Metadata> {
  const account = findInfluencer((await params).handle);
  if (!account) notFound();
  const title = `${influencerShortName(account)} · ${influencersTitle}`;
  const description = influencerPublicDescription(account, influencerProfileDescription(account.handle));
  const url = siteOrigin + influencerHref(account.handle);
  return {
    title,
    description,
    alternates: { canonical: url },
    openGraph: { title, description, url, locale: 'ko_KR' },
    twitter: { card: 'summary', title, description },
  };
}

export default async function InfluencerDetailPage({ params }: PageProps) {
  const account = findInfluencer((await params).handle);
  if (!account) notFound();
  const showDeals = canShowInfluencerDeals(account);
  // eslint-disable-next-line react-hooks/purity -- The dynamic route checks the current deal window once per request.
  const now = Date.now();
  const deals = showDeals ? await activeDealsForInstagram(environment().DB, account.handle, now) : [];

  return <main className={`page ${styles.detailPage}`}>
    <Link className={styles.back} href="/influencers" aria-label={influencersBackLabel}>
      <span aria-hidden="true">←</span>
    </Link>
    <article className={styles.profile} data-band={tierBandKey(account)}>
      <div className={styles.profileHeading}>
        <h1>{influencerShortName(account)}</h1>
        <a className={styles.instagram} href={`https://www.instagram.com/${account.handle}/`} target="_blank" rel="noopener"
          aria-label={influencerInstagramLabel}>
          <svg aria-hidden="true" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
            <rect x="3" y="3" width="18" height="18" rx="5" />
            <circle cx="12" cy="12" r="4" />
            <circle cx="17.5" cy="6.5" r="1" fill="currentColor" stroke="none" />
          </svg>
        </a>
      </div>
      <p className={styles.followerTotal}>
        <span className={styles.srOnly}>{followersLabel} </span>
        <strong data-uncounted={account.followers === null || undefined}>{compactFollowers(account)}</strong>
      </p>
    </article>
    {showDeals ? <InfluencerDeals deals={deals} /> : <p className={styles.empty}>지금 연결된 상품이 없어요.</p>}
  </main>;
}

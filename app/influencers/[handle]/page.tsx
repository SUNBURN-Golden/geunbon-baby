import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { environment } from '../../../lib/db';
import { activeDealsForInstagram } from '../../../lib/deals';
import {
  canShowInfluencerDeals, compactFollowers, findInfluencer, influencerHref, influencerName, tierBandKey,
} from '../../../lib/influencers';
import {
  followersLabel, influencerInstagramLabel, influencerProfileDescription, influencersBackLink,
  influencersTitle, shortFollowersFootnote,
} from '../../../lib/influencer-labels';
import { siteOrigin } from '../../../lib/public-xml';
import { Avatar, FollowerObservation, InfluencerDeals } from '../_components';
import styles from '../influencers.module.css';

export const dynamic = 'force-dynamic';

type PageProps = { params: Promise<{ handle: string }> };

export async function generateMetadata({ params }: PageProps): Promise<Metadata> {
  const account = findInfluencer((await params).handle);
  if (!account) notFound();
  const title = `${influencerName(account)} · ${influencersTitle}`;
  const description = account.public_description || influencerProfileDescription(account.handle);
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
    <Link className={styles.back} href="/influencers">{influencersBackLink}</Link>
    <article className={styles.profile} data-band={tierBandKey(account)}>
      <Avatar account={account} size="profile" />
      <div className={styles.profileInfo}>
        <h1>{influencerName(account)}</h1>
        <a className={styles.instagram} href={`https://www.instagram.com/${account.handle}/`} target="_blank" rel="noopener"
          aria-label={influencerInstagramLabel(account.handle)}>
          @{account.handle} ↗
        </a>
        <p className={styles.followerTotal}>{followersLabel}
          <strong data-uncounted={account.followers === null || undefined}>{compactFollowers(account)}</strong>
        </p>
        <p className={styles.observation}><FollowerObservation account={account} /></p>
      </div>
    </article>
    {showDeals ? <InfluencerDeals deals={deals} /> : <p className={styles.empty}>지금 연결된 상품이 없어요.</p>}
    <p className={styles.footnote}>{shortFollowersFootnote}</p>
  </main>;
}

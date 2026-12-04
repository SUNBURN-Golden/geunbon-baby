import type { Metadata } from 'next';
import type { CSSProperties } from 'react';
import { followersFootnote, influencerBands, influencers, influencersTitle } from '../../lib/influencers';
import { siteOrigin } from '../../lib/public-xml';
import { InfluencerChip } from './_components';
import styles from './influencers.module.css';

const description = '육아·가족 인플루언서를 Instagram 팔로워 수 구간별로 살펴봐요.';

export const metadata: Metadata = {
  title: influencersTitle,
  description,
  alternates: { canonical: siteOrigin + '/influencers' },
  openGraph: { title: influencersTitle, description, url: siteOrigin + '/influencers', locale: 'ko_KR' },
  twitter: { card: 'summary', title: influencersTitle, description },
};

export default function InfluencersPage() {
  const bands = influencerBands(influencers);
  return <main className={`page ${styles.pyramidPage}`}>
    <header className={styles.intro}>
      <h1>{influencersTitle}</h1>
      <p>{description} 계정을 누르면 자세한 정보를 볼 수 있어요.</p>
    </header>
    <div className={styles.pyramid}>
      {bands.map(({ minimum, label, accounts }, index) => {
        const id = `followers-${minimum ?? 'range'}`;
        const width = { '--band-position': index / Math.max(1, bands.length - 1) } as CSSProperties;
        return <section key={id} aria-labelledby={id} className={styles.band} style={width}>
          <h2 id={id}>{minimum === null ? label : `팔로워 ${label}`}</h2>
          <ul className={styles.chips}>
            {accounts.map(account => <li key={account.handle}><InfluencerChip account={account} /></li>)}
          </ul>
        </section>;
      })}
    </div>
    <p className={styles.footnote}>{followersFootnote}</p>
  </main>;
}

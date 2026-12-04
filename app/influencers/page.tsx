import type { Metadata } from 'next';
import type { CSSProperties } from 'react';
import { influencerBands, influencers } from '../../lib/influencers';
import { followersLabel, influencersDescription, influencersTitle } from '../../lib/influencer-labels';
import { siteOrigin } from '../../lib/public-xml';
import { InfluencerChip } from './_components';
import styles from './influencers.module.css';

const description = influencersDescription;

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
    </header>
    <div className={styles.pyramid}>
      {bands.filter(band => band.accounts.length).map(({ minimum, label, name, accounts }, index, visible) => {
        const id = `followers-${minimum ?? 'range'}`;
        const width = { '--band-position': index / Math.max(1, visible.length - 1) } as CSSProperties;
        return <section key={id} aria-labelledby={id} className={styles.band} data-band={minimum ?? 'range'} style={width}>
          <h2 id={id} className={styles.srOnly}>{[minimum !== null && followersLabel, label, name].filter(Boolean).join(' ')}</h2>
          {accounts.length > 0 && <ul className={styles.chips} role="list">
            {accounts.map(account => <li key={account.handle}><InfluencerChip account={account} /></li>)}
          </ul>}
        </section>;
      })}
    </div>
  </main>;
}

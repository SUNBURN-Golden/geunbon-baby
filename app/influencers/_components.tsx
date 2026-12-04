import Link from 'next/link';
import { money } from '../../lib/data';
import { formatDealDate, priceGap, type InfluencerDeal } from '../../lib/deals';
import { dealsCopy } from '../../lib/deals-copy';
import { influencerHref, influencerName, type Influencer } from '../../lib/influencers';
import { cleanInfluencerText } from '../../shared/influencer-copy.mjs';
import styles from './influencers.module.css';

export function FollowerObservation({ account, fullDate = false }: { account: Influencer; fullDate?: boolean }) {
  const date = account.follower_date;
  const shortDate = date ? `${Number(date.slice(5, 7))}/${Number(date.slice(8, 10))}` : '';
  return <>팔로워 {account.followers_label}{date && <> · <time dateTime={date}>{fullDate ? date : shortDate}</time> 기준</>}</>;
}

export function InfluencerChip({ account }: { account: Influencer }) {
  return <Link className={styles.chip} href={influencerHref(account.handle)} prefetch={false}>
    <strong>{influencerName(account)}</strong>
    <span className={styles.followers}><FollowerObservation account={account} /></span>
    {account.categories.length > 0 && <span className={styles.categories}>{account.categories.join(' · ')}</span>}
  </Link>;
}

export function discountText(dealPrice: number, listPrice: number) {
  const gap = priceGap(dealPrice, listPrice);
  if (gap?.relation !== 'below') return null;
  if (gap.percent < 0.1) return '정가보다 0.1% 미만 저렴해요';
  const percent = gap.percent.toLocaleString('ko-KR', { maximumFractionDigits: 1 });
  return `정가보다 ${percent}% 싸요`;
}

export const noInfluencerDeals = '지금 진행 중인 공동구매가 없어요. 새 공구가 열리면 여기에 보여 드릴게요.';

export function InfluencerDeals({ deals }: { deals: InfluencerDeal[] }) {
  return <section className={styles.deals} aria-labelledby="influencer-deals">
    <h2 id="influencer-deals">진행 중인 공동구매</h2>
    {deals.length === 0 ? <p className={styles.empty}>{noInfluencerDeals}</p> :
      <ul className={styles.products}>
        {deals.map(deal => {
          const discount = discountText(deal.deal_price_krw, deal.list_price_krw);
          return <li key={deal.id} className={styles.product}>
            <h3>{cleanInfluencerText(deal.title) || '육아용품'}</h3>
            <dl className={styles.prices}>
              <div><dt>공구가</dt><dd className={styles.offerPrice}>{money(deal.deal_price_krw)}</dd></div>
              <div><dt>정가</dt><dd>{money(deal.list_price_krw)}</dd></div>
            </dl>
            {discount && <p className={styles.discount}>{discount}</p>}
            <p className={styles.period}>
              {deal.starts_at ? <time dateTime={deal.starts_at}>{formatDealDate(deal.starts_at, true)}</time> : '시작일 미확인'}
              {' ~ '}
              <time dateTime={deal.ends_at}>{formatDealDate(deal.ends_at, true)}</time>
            </p>
            <div className={styles.purchase}>
              <a className="button" href={deal.source_url} target="_blank" rel="nofollow noopener">구매하러 가기 ↗</a>
              <small>{dealsCopy.ad}</small>
            </div>
          </li>;
        })}
      </ul>}
  </section>;
}

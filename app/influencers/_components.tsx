import Link from 'next/link';
import { money } from '../../lib/data';
import { formatDealDate, priceGap, type InfluencerDeal } from '../../lib/deals';
import { dealsCopy } from '../../lib/deals-copy';
import { compactFollowers, influencerHref, influencerShortName, tierBandKey, type Influencer } from '../../lib/influencers';
import { followersLabel } from '../../lib/influencer-labels';
import { cleanInfluencerText } from '../../shared/influencer-copy.mjs';
import styles from './influencers.module.css';

export function InfluencerChip({ account }: { account: Influencer }) {
  const shortName = influencerShortName(account);
  const handle = `@${account.handle}`;
  const nameIsHandle = shortName.replace(/^@/u, '').toLowerCase() === account.handle.toLowerCase();
  const name = nameIsHandle ? handle : shortName;
  return <Link className={styles.chip} href={influencerHref(account.handle)} prefetch={false}
    data-band={tierBandKey(account)} title={name}>
    <strong>{name}</strong>
    {account.followers !== null && <span className={styles.followers}>{' '}
      <span className={styles.srOnly}> {followersLabel} </span>{compactFollowers(account)}
    </span>}
    {!nameIsHandle && <span className={styles.handle}> {handle}</span>}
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

function DealTime({ value }: { value: string }) {
  const full = formatDealDate(value, true);
  return <time dateTime={value}>{full && `${full}, 한국 시간`}</time>;
}

export function InfluencerDeals({ deals }: { deals: InfluencerDeal[] }) {
  return <section className={styles.deals} aria-labelledby="influencer-deals">
    <h2 id="influencer-deals" className={styles.srOnly}>진행 중인 공동구매</h2>
    {deals.length === 0 ? <p className={styles.empty}>{noInfluencerDeals}</p> :
      <ul className={styles.products} role="list">
        {deals.map(deal => {
          const discount = discountText(deal.deal_price_krw, deal.list_price_krw);
          const start = formatDealDate(deal.starts_at);
          const end = formatDealDate(deal.ends_at);
          const period = start && end ? `${start} ~ ${end}` : start || (end && `~ ${end}`) || '';
          const cleanedTitle = cleanInfluencerText(deal.title)
            .replace(/\s*\([^()]*\p{Script=Latin}[^()]*\)\s*$/u, '').trim();
          const title = cleanedTitle && !/계급|사업자|인공지능|\bAI\b/iu.test(cleanedTitle.normalize('NFKC').replace(/[_-]+/gu, ' ')) ? cleanedTitle : '육아용품';
          return <li key={deal.id} className={styles.product}>
            <h3>{title}</h3>
            {discount && <p className={styles.discount}>
              <span className={styles.srOnly}>{discount}</span>
              <strong aria-hidden="true">{discount.replace(/^정가보다 | (?:싸요|저렴해요)$/gu, '')}</strong>
            </p>}
            <dl className={styles.prices}>
              <div><dt className={styles.srOnly}>공구가</dt><dd className={styles.offerPrice}>{money(deal.deal_price_krw)}</dd></div>
              <div><dt className={styles.srOnly}>정가</dt><dd><s>{money(deal.list_price_krw)}</s></dd></div>
            </dl>
            <p className={styles.srOnly}>
              {deal.starts_at ? <DealTime value={deal.starts_at} /> : '시작일 미확인'}
              {' ~ '}
              <DealTime value={deal.ends_at} />
            </p>
            <p className={styles.period} aria-hidden="true">{period}</p>
            <div className={styles.purchase}>
              <a className={styles.buy} href={deal.source_url} target="_blank" rel="nofollow noopener">
                구매하기<span className={styles.srOnly}> · {title}, 새 창에서 열려요</span>
              </a>
              <small>{dealsCopy.ad}</small>
            </div>
          </li>;
        })}
      </ul>}
  </section>;
}

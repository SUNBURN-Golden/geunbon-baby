import Link from 'next/link';
import { money } from '../../lib/data';
import { formatDealDate, priceGap, type InfluencerDeal } from '../../lib/deals';
import { dealsCopy } from '../../lib/deals-copy';
import { compactFollowers, influencerHref, influencerInitial, influencerName, influencerShortName, tierBandKey, type Influencer } from '../../lib/influencers';
import { influencerBandLabels, influencerProfileLabel } from '../../lib/influencer-labels';
import { cleanInfluencerText } from '../../shared/influencer-copy.mjs';
import styles from './influencers.module.css';

export function FollowerObservation({ account }: { account: Influencer }) {
  return <>{account.follower_date
    ? <><time dateTime={account.follower_date}>{account.follower_date}</time> 기준</>
    : '확인일 미확인'} · 출처 {account.follower_source || '미확인'}</>;
}

// Initials today; a supplied photo can replace them without changing either layout.
export function Avatar({ account, size = 'tile', photoSrc }: {
  account: Influencer; size?: 'tile' | 'profile'; photoSrc?: string;
}) {
  return <span className={styles.avatar} data-size={size} aria-hidden="true">
    {photoSrc
      // eslint-disable-next-line @next/next/no-img-element -- Optional decorative avatar, no image optimization or requests until supplied.
      ? <img src={photoSrc} alt="" width={size === 'profile' ? 96 : 56} height={size === 'profile' ? 96 : 56} />
      : influencerInitial(account)}
  </span>;
}

export function InfluencerChip({ account }: { account: Influencer }) {
  const name = influencerShortName(account);
  const followers = compactFollowers(account);
  return <Link className={styles.chip} href={influencerHref(account.handle)} prefetch={false}
    data-band={tierBandKey(account)} title={influencerName(account)}
    aria-label={influencerProfileLabel(name, account.followers === null ? influencerBandLabels.range.label : followers)}>
    <Avatar account={account} />
    <strong>{name}</strong>
    <span className={styles.followers}>{followers}</span>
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

function DealTime({ value, includeYear }: { value: string; includeYear: boolean }) {
  const full = formatDealDate(value, true);
  const date = full?.split(' ')[0].split('.').map(Number);
  const compact = date ? (includeYear ? date : date.slice(1)).join('.') : full;
  return <time dateTime={value} title={full ?? undefined} aria-label={full ? `${full}, 한국 시간` : undefined}>{compact}</time>;
}

export function InfluencerDeals({ deals }: { deals: InfluencerDeal[] }) {
  return <section className={styles.deals} aria-labelledby="influencer-deals">
    <h2 id="influencer-deals">진행 중인 공동구매</h2>
    {deals.length === 0 ? <p className={styles.empty}>{noInfluencerDeals}</p> :
      <ul className={styles.products}>
        {deals.map(deal => {
          const discount = discountText(deal.deal_price_krw, deal.list_price_krw);
          const cleanedTitle = cleanInfluencerText(deal.title);
          const title = cleanedTitle && !/계급|인공지능|\bAI\b/iu.test(cleanedTitle) ? cleanedTitle : '육아용품';
          const includeYear = !!deal.starts_at && formatDealDate(deal.starts_at)?.slice(0, 4) !== formatDealDate(deal.ends_at)?.slice(0, 4);
          const discountParts = discount?.replace('정가보다 ', '').split(/ (싸요|저렴해요)$/u);
          return <li key={deal.id} className={styles.product}>
            <h3>{title}</h3>
            {discount && discountParts && <p className={styles.discount}>
              <span className={styles.srOnly}>{discount}</span>
              <span aria-hidden="true"><strong>{discountParts[0]}</strong><span>{discountParts[1]}</span></span>
            </p>}
            <dl className={styles.prices}>
              <div><dt>공구가</dt><dd className={styles.offerPrice}>{money(deal.deal_price_krw)}</dd></div>
              <div><dt>정가</dt><dd><s>{money(deal.list_price_krw)}</s></dd></div>
            </dl>
            <p className={styles.period}>
              {deal.starts_at ? <DealTime value={deal.starts_at} includeYear={includeYear} /> : '시작일 미확인'}
              {' ~ '}
              <DealTime value={deal.ends_at} includeYear={includeYear} />
            </p>
            <div className={styles.purchase}>
              <a className={styles.buy} href={deal.source_url} target="_blank" rel="nofollow noopener"
                aria-label={`${title}, 구매하기, 새 창에서 열려요`}>구매하기</a>
              <small>{dealsCopy.ad}</small>
            </div>
          </li>;
        })}
      </ul>}
  </section>;
}

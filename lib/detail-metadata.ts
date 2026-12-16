import type { Metadata } from 'next';
import { isPlaceholderSeller } from './alert-target';
import { displayableOfficialPrice, money, type Deal, type Model, type Seller } from './data';
import { isDealPubliclyActive, sellerHref } from './deals';
import { dealUrl, siteOrigin } from './public-xml';
import { siteCopy } from './site-copy';

function publicName(value: string, fallback: string) {
  const name = value.replace(/[#＃]\S*/gu, '').replace(/\s+/gu, ' ').trim();
  return !name || /검수|게시|목록|사업자\s*(?:등록|번호)|대표자|\d{3}-\d{2}-\d{5}/u.test(name) ? fallback : name;
}

function unavailable(): Metadata {
  return { title: '페이지를 찾을 수 없어요', robots: { index: false, follow: false } };
}

function detail(label: string, description: string, url: string): Metadata {
  const title = `${label} | ${siteCopy.brand}`;
  return {
    title: { absolute: title },
    description,
    alternates: { canonical: url },
    openGraph: { title, description, url, locale: 'ko_KR' },
    twitter: { card: 'summary', title, description },
  };
}

export function modelMetadata(model: Pick<Model, 'id' | 'name' | 'official_price' | 'verify_level'> | null) {
  if (!model) return unavailable();
  const name = publicName(model.name, '육아용품');
  const price = displayableOfficialPrice(model);
  const official = price === null ? '' : `공식가격은 ${money(price)}이에요. `;
  return detail(`${name} 공구 가격·가격 기록`,
    `${official}${name}의 공구 가격 기록을 살펴보고 다음 공구 알림을 신청해 보세요.`,
    `${siteOrigin}/models/${encodeURIComponent(model.id)}`);
}

export function sellerMetadata(profile: { seller: Pick<Seller, 'name' | 'id' | 'handle'>; total: number } | null) {
  if (!profile?.seller.handle || isPlaceholderSeller(profile.seller.id)) return unavailable();
  const name = publicName(profile.seller.name, '판매자');
  const history = profile.total ? `공구 ${profile.total}회의 기록을 살펴보세요.` : '아직 공구 기록이 없어요.';
  return detail(`${name} 공구 이력·가격 기록`, `${name}의 판매자 정보를 확인해 보세요. ${history}`,
    siteOrigin + sellerHref(profile.seller.handle));
}

type PublicDeal = Pick<Deal, 'id' | 'title' | 'deal_price_krw' | 'starts_at' | 'ends_at' | 'orders_open' | 'source_ended'>;

export function dealMetadata(deal: PublicDeal | null, now: number) {
  if (!deal || !isDealPubliclyActive(deal, now)) return unavailable();
  const name = publicName(deal.title, '육아용품');
  const price = deal.deal_price_krw == null ? '' : `공구가는 ${money(deal.deal_price_krw)}이에요. `;
  return detail(`${name} 공구 가격·기간`, `${price}${name}의 공구 기간과 판매처를 확인해 보세요.`, dealUrl(deal.id));
}

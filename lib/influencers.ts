import data from '../data/influencer-tiers.json';

export const influencers = data.accounts;
export type Influencer = (typeof influencers)[number];

export const influencersTitle = '육아용품 인플루언서 계급도';
export const followersFootnote = '팔로워 수는 표시된 날짜 기준이며, 공개 정보를 바탕으로 정리했어요.';
export const influencerHref = (handle: string) => `/influencers/${encodeURIComponent(handle)}`;
export const influencerName = (account: Influencer) => account.display_name || `@${account.handle}`;
export const findInfluencer = (handle: string) => influencers.find(account => account.handle === handle.toLowerCase());
export const canShowInfluencerDeals = (account: Influencer) => account.tier !== 1 || account.gonggu_verified;

const followerBands = [
  { minimum: 1_000_000, label: '100만+' },
  { minimum: 500_000, label: '50만+' },
  { minimum: 300_000, label: '30만+' },
  { minimum: 200_000, label: '20만+' },
  { minimum: 150_000, label: '15만+' },
  { minimum: 100_000, label: '10만+' },
  { minimum: 70_000, label: '7만+' },
  { minimum: 50_000, label: '5만+' },
  { minimum: 30_000, label: '3만+' },
  { minimum: 20_000, label: '2만+' },
  { minimum: 10_000, label: '1만+' },
  { minimum: 0, label: '1만 미만' },
];
const uncountedBand = { minimum: null, label: '구간만 확인' };

export function followerBand(count: number | null) {
  return (count === null ? undefined : followerBands.find(({ minimum }) => count >= minimum)) ?? uncountedBand;
}

export function influencerBands(accounts: readonly Influencer[]) {
  const bands = [...followerBands, uncountedBand].map(band => ({ ...band, accounts: [] as Influencer[] }));
  const byMinimum = new Map(bands.map(band => [band.minimum, band.accounts]));
  const sorted = [...accounts].sort((a, b) => (b.followers ?? -1) - (a.followers ?? -1) || a.handle.localeCompare(b.handle));
  for (const account of sorted) byMinimum.get(followerBand(account.followers).minimum)!.push(account);
  return bands.filter(band => band.accounts.length);
}

// Keep the observed precision rather than recalculating from raw counts.
export const compactFollowers = (account: Influencer) => account.followers === null
  ? '구간만' : account.followers_label.replace(/^약\s+/u, '');

export function influencerInitial(account: Influencer) {
  const initial = account.display_name.normalize('NFC').match(/[가-힣a-z]/iu)?.[0]
    ?? account.handle.normalize('NFC').match(/[가-힣a-z0-9]/iu)?.[0]
    ?? '?';
  return initial.toUpperCase();
}

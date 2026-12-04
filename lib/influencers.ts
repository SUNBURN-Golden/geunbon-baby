import data from '../data/influencer-tiers.json';
import { influencerBandLabels, influencerShortNames, uncountedFollowersLabel } from './influencer-labels';

export { influencersTitle, followersFootnote } from './influencer-labels';

export const influencers = data.accounts;
export type Influencer = (typeof influencers)[number];

export const influencerHref = (handle: string) => `/influencers/${encodeURIComponent(handle)}`;
export const influencerName = (account: Influencer) => account.display_name || `@${account.handle}`;
export const findInfluencer = (handle: string) => influencers.find(account => account.handle === handle.toLowerCase());
export const canShowInfluencerDeals = (account: Influencer) => account.tier !== 1 || account.gonggu_verified;

const followerBands = [
  1_000_000, 500_000, 300_000, 200_000, 150_000, 100_000,
  70_000, 50_000, 30_000, 20_000, 10_000, 0,
].map(minimum => ({ minimum, ...influencerBandLabels[minimum] }));
const uncountedBand = { minimum: null, ...influencerBandLabels.range };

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
  ? uncountedFollowersLabel : account.followers_label.replace(/^약\s+/u, '');

export const influencerShortName = (account: Influencer) => influencerShortNames[account.handle] ?? influencerName(account);
export const tierBandKey = (account: Influencer) => String(followerBand(account.followers).minimum ?? 'range');

export function influencerInitial(account: Influencer) {
  const name = influencerShortName(account).normalize('NFC');
  const initial = name.match(/[가-힣]/u)?.[0]
    ?? name.match(/[a-z]/iu)?.[0]
    ?? account.handle.normalize('NFC').match(/[가-힣a-z0-9]/iu)?.[0]
    ?? '?';
  return initial.toUpperCase();
}

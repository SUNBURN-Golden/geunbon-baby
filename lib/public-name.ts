import { cleanInfluencerText } from '../shared/influencer-copy.mjs';

export function publicName(value: string | null | undefined, fallback = '육아용품'): string {
  return cleanInfluencerText(value) || fallback;
}

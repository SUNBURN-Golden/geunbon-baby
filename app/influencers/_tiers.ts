import { followerBand, influencerName, type Influencer } from '../../lib/influencers';

// Short tile names only; profile identities retain their full source names.
const shortNames: Readonly<Record<string, string>> = {
  'maybe_yeon': '유은우',
  'yoo_may_': '이 진',
  'a_yun_daily': '이슬기',
  'taeyomine': '이윤아',
  'lovemomo0209': '러브모모',
  'yuyutime_': '유유댁',
  'habom_official': '하봄',
  'seohui_jeong': '또니맘',
  'du_ri_nee': '두리니',
  'oxo._.dduddu': '주원맘',
  'kelley_mom_dad': '켈리맘',
  'kangyoon_mom': '강윤맘',
  'bonheur_0926': '도하상점',
  'ainhouse_': '아인하우스',
  'ksd_mom': '산들맘',
  'greatburgundy': '버건디홈',
};

export const influencerShortName = (account: Influencer) => shortNames[account.handle] ?? influencerName(account);
export const tierBandKey = (account: Influencer) => String(followerBand(account.followers).minimum ?? 'range');
export const shortFollowersFootnote = '팔로워 수는 확인한 날 기준이에요.';

// The title is a placeholder; page, navigation and band labels are all swappable here.
export const influencersTitle = '육아 인플루언서 지도';
export const influencersNavLabel = '인플루언서';
export const influencersBackLabel = '지도로 돌아가기';
export const influencersDescription = '육아·가족 인플루언서를 Instagram 팔로워 수 구간별로 살펴봐요.';
export const followersLabel = '팔로워';
export const uncountedFollowersLabel = '구간만';

type BandLabel = { readonly label: string; readonly name: string };
export const influencerBandLabels: Readonly<Record<string, BandLabel>> = {
  1000000: { label: '100만+', name: '' },
  500000: { label: '50만+', name: '' },
  300000: { label: '30만+', name: '' },
  200000: { label: '20만+', name: '' },
  150000: { label: '15만+', name: '' },
  100000: { label: '10만+', name: '' },
  70000: { label: '7만+', name: '' },
  50000: { label: '5만+', name: '' },
  30000: { label: '3만+', name: '' },
  20000: { label: '2만+', name: '' },
  10000: { label: '1만+', name: '' },
  0: { label: '1만 미만', name: '' },
  range: { label: '구간만 확인', name: '' },
};

export const influencerProfileLabel = (name: string, followers: string) => `${name}, ${followersLabel} ${followers}`;
export const influencerInstagramLabel = 'Instagram 프로필을 새 창에서 열어요';
export const influencerProfileDescription = (handle: string) => `@${handle}의 Instagram 팔로워 정보를 확인해요.`;

// Display names shared by the map and profiles.
export const influencerShortNames: Readonly<Record<string, string>> = {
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

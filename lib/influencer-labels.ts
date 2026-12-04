// The title is a placeholder; page, navigation and band labels are all swappable here.
export const influencersTitle = '육아 인플루언서 지도';
export const influencersNavLabel = '인플루언서';
export const influencersBackLink = '← 지도로 돌아가기';
export const influencersIntro = '궁금한 얼굴을 눌러 봐요.';
export const influencersDescription = '육아·가족 인플루언서를 Instagram 팔로워 수 구간별로 살펴봐요.';
export const shortFollowersFootnote = '팔로워 수는 확인한 날 기준이에요.';
export const followersFootnote = '팔로워 수는 표시된 날짜 기준이며, 공개 정보를 바탕으로 정리했어요.';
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
export const influencerInstagramLabel = (handle: string) => `@${handle}, Instagram, 새 창에서 열려요`;
export const influencerProfileDescription = (handle: string) => `@${handle}의 Instagram 팔로워 정보를 확인해요.`;

// Short tile names only; profile identities retain their full source names.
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

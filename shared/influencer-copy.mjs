const privateCopy = /검수|게시|목록|사업자\s*(?:등록|번호|명)|대표자|법인\s*(?:명|번호)|회사\s*명|상호\s*명|business_reg_no|company_name|representative(?:_name)?|\b\d{3}\s*[-–]?\s*\d{2}\s*[-–]?\s*\d{5}\b/iu;

export function cleanInfluencerText(value) {
  // Removing a hashtag first can strip a private label and leave the name behind.
  if (typeof value !== 'string' || privateCopy.test(value)) return '';
  const text = value.replace(/[#＃][^\s,;]+/gu, '').replace(/[#＃]/gu, '').replace(/\s+/gu, ' ').trim();
  return privateCopy.test(text) ? '' : text;
}

import { filterText } from '../../../shared/privacy-rules';
import { offerUrl } from '../../../shared/verified-offer';
import { normalizeMoney, readCaptionSchedule } from '../../lib/deal-fact-check';
import { decodeEntities, parseHtml, selectAll, type El } from '../../lib/external/parse';
import { ParseBudget } from '../../lib/external/parse-budget';
import { isDeniedHost, isHardBlockedPath } from '../../lib/external/robots';
import { parseHandle } from '../../lib/selectors';
import { matchCatalogProduct, type GeunbonCatalog } from '../deepseek-web/catalog';

export function priorityHashtags(markdown: string) {
  const tags = new Map<number, string>();
  let section = false;
  let level = 0;
  for (const line of markdown.split(/\r?\n/)) {
    const heading = /^\s{0,3}(#{1,6})\s+(.+)/.exec(line);
    if (heading) {
      if (section && heading[1].length <= level) break;
      if (!section && heading[2].includes('크롤 우선순위')) {
        section = true;
        level = heading[1].length;
      }
      continue;
    }
    if (!section) continue;
    const match = /^\s*\|\s*(\d+)\s*\|\s*[\x60*]*#([\p{L}\p{M}\p{N}_]+)[\x60*]*\s*\|/u.exec(line);
    if (match && +match[1] >= 1 && +match[1] <= 14 && !tags.has(+match[1])) tags.set(+match[1], match[2]);
  }
  return [...new Set([...tags].sort(([a], [b]) => a - b).map(([, tag]) => tag))];
}

export function followerCount(value: unknown): number | null {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value >= 0 ? value : null;
  if (typeof value !== 'string') return null;
  const input = value.normalize('NFKC').trim();
  const match = /^(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d+))?\s*([만천KM])?$/i.exec(input);
  if (!match || match[2] && !match[3]) return null;
  const multiplier = ({ 만: 10_000, 천: 1_000, K: 1_000, M: 1_000_000 })[match[3]?.toUpperCase() as '만' | '천' | 'K' | 'M'] ?? 1;
  const count = Math.round(Number(match[1].replaceAll(',', '') + (match[2] ? '.' + match[2] : '')) * multiplier);
  return Number.isSafeInteger(count) ? count : null;
}

const countPart = String.raw`(\d[\d,]*(?:\.\d+)?\s*[만천KM]?)`;
const followerLabel = '(?:팔로워|Followers?)(?![a-z])';
export function profileFollowers(header: string[], descriptions: string[]) {
  const exact = (value: string) => followerCount(value) !== null && /^\d[\d,]*$/.test(value.trim());
  const values = header.filter(value => followerCount(value) !== null);
  for (const description of descriptions) {
    const text = description.normalize('NFKC');
    const match = new RegExp(followerLabel + '\\s*[:：]?\\s*' + countPart, 'i').exec(text) ??
      new RegExp(countPart + '\\s*' + followerLabel, 'i').exec(text);
    if (match) values.push(match[1]);
  }
  return followerCount(values.find(exact) ?? values.find(value => followerCount(value) !== null));
}

export function externalLink(raw: string) {
  try {
    let url = new URL(raw, 'https://www.instagram.com');
    if (url.hostname === 'l.instagram.com' && url.pathname === '/') url = new URL(url.searchParams.get('u') ?? '');
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.port ||
      /(?:^|\.)instagram\.com$/.test(url.hostname) || isDeniedHost(url.hostname) || isHardBlockedPath(url.pathname)) return null;
    const safe = offerUrl('https://' + url.host + url.pathname + url.search);
    if (!safe) return null;
    const result = new URL(safe);
    if (url.pathname.endsWith('/') && result.pathname !== '/') result.pathname += '/';
    result.protocol = url.protocol;
    return result.href;
  } catch { return null; }
}

const groupBuy = /공구(?![함상])|공동\s*구매/i;
const campaignDate = /(?<![\d\w])(?:\d{4}\s*[-./년]\s*)?\d{1,2}\s*[-./월]\s*\d{1,2}(?![\d.,])/;
const priceNumber = String.raw`(?:₩\s*)?\d[\d,]*(?:\.\d+)?(?:\s*[만천](?:\s*\d[\d,]*(?:\s*천)?)?)?\s*(?:원|KRW)?`;
export function readCaptionOffer(caption: string, observedAt: string | null, catalog: GeunbonCatalog) {
  const lines = caption.split(/\r?\n/);
  const text = lines.map(line => line.replace(/https?:\/\/[^\s<>"']+/gi, '').trim()).join('\n').normalize('NFKC');
  const dated = campaignDate.test(text);
  // Keep group-buy announcements with missing facts for manual review.
  if (!groupBuy.test(text) && !(/오픈|마감/.test(text) && dated)) return null;
  const amount = (label: string) => {
    const pattern = new RegExp('(?:' + label + ')[ \\t]*[:：=]?[ \\t]*(' + priceNumber + ')', 'gi');
    const values = new Set<number>();
    for (const match of text.matchAll(pattern)) {
      const tail = text.slice(match.index + match[0].length);
      if (/^(?:[\d.,%]|[ \t]*(?:부터|이상|미만|~|～|[-–—]\s*\d|할인|\/\s*월))/.test(tail)) continue;
      const value = normalizeMoney(match[1]);
      if (value) values.add(value);
    }
    return values.size === 1 ? [...values][0] : null;
  };
  const label = (keys: string) => filterText(new RegExp('^\\s*(?:' + keys + ')\\s*[:：=]\\s*([^\\n]+)', 'im').exec(text)?.[1] ?? '', 120) || null;
  const title = lines.find(line => /\p{L}/u.test(line)) ?? '';
  const match = matchCatalogProduct({ title, category_text: '', text }, catalog);
  const links = lines.flatMap(line => [...line.matchAll(/https?:\/\/[^\s<>"']+/gi)].flatMap(match => {
    const url = externalLink(match[0].replace(/[),.;!?\]}]+$/, ''));
    return url ? [{ url, purchase: /구매|주문|공구\s*링크|구입/i.test(line) }] : [];
  }));
  return {
    brand: label('브랜드') ?? match?.brand ?? null,
    product: label('상품명|제품명|상품|제품|모델') ?? match?.product_line ?? null,
    gonggu_price: amount('공구\\s*(?:가격|가)|공동\\s*구매\\s*가(?:격)?|그룹\\s*구매가'),
    regular_price: amount('정상가(?:격)?|정가|소비자가|공식가'),
    ...readCaptionSchedule(text, observedAt),
    purchase_link: (links.find(link => link.purchase) ?? links.at(0))?.url ?? null,
  };
}
export type CaptionOffer = NonNullable<ReturnType<typeof readCaptionOffer>>;

type Account = Record<string, unknown> & { handle: string };
type Roster = { accounts: Account[]; wrap: (accounts: Account[]) => unknown };
export function parseRoster(value: unknown): Roster {
  const object = value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
  const accounts = object ? object.accounts : value;
  if (!Array.isArray(accounts) || accounts.some(account => !account || typeof account !== 'object' || Array.isArray(account) ||
    typeof account.handle !== 'string' || !/^[a-z0-9._]{1,30}$/i.test(account.handle.trim().replace(/^@/, '')) ||
    !parseHandle('/' + account.handle.trim().replace(/^@/, '') + '/'))) throw new Error('invalid_influencer_roster');
  return { accounts, wrap: next => object ? { ...object, accounts: next } : next };
}

export function retierAccount(account: Account) {
  const count = followerCount(account.ig_crawl_followers) ?? followerCount(account.followers);
  if (count === null) return account;
  const level = count >= 1_000_000 ? 1 : count >= 200_000 ? 2 : count >= 100_000 ? 3 : count >= 50_000 ? 4 : 5;
  return { ...account, previous_tier: account.tier ?? null, tier: typeof account.tier === 'string' ? 'T' + level : level };
}

export type Business = {
  verification_status: 'confirmed' | 'platform_footer_only' | 'unverified' | 'blocked' | 'unavailable';
  name: string | null;
  registration_number: string | null;
  mail_order_number: string | null;
  smartstore_grade: string | null;
};
export const emptyBusiness = (verification_status: Business['verification_status']): Business =>
  ({ verification_status, name: null, registration_number: null, mail_order_number: null, smartstore_grade: null });

const invisible = (node: El) => ['script', 'style', 'template', 'noscript'].includes(node.tag) || 'hidden' in node.attrs ||
  node.attrs['aria-hidden'] === 'true' || /display\s*:\s*none|visibility\s*:\s*hidden/i.test(node.attrs.style ?? '');
function visible(node: El): boolean {
  return !invisible(node) && (!node.parent || visible(node.parent));
}
function nodeText(node: El | string): string {
  if (typeof node === 'string') return decodeEntities(node);
  if (invisible(node)) return '';
  return node.children.map(nodeText).join(['span', 'strong', 'b', 'em', 'a'].includes(node.tag) ? '' : ' ') + ' ';
}
const tidy = (node: El) => nodeText(node).replace(/\s+/g, ' ').trim();
const operatorName = /코지로지|CozyCart|주식회사\s*네이버|네이버\s*주식회사|(?:\(주\)|㈜)\s*네이버|카페24\s*(?:주식회사|\(주\)|㈜)/i;
const intermediary = /통신\s*판매\s*중개|플랫폼\s*운영(?:사|자)|다양한\s*판매자/i;
const gradeNames = '(플래티넘|프리미엄|빅\\s*파워|파워|새싹|씨앗)';
function businessFields(footer: string) {
  const name = /(?:상호(?:명|명칭)?|법인명)\s*[:：]?\s*(.{1,100}?)(?=\s*(?:대표(?:자|이사)?\s*[:：]?|사업자\s*등록|통신\s*판매|주소\s*[:：]|전화\s*[:：]|[|]|$))/.exec(footer)?.[1]?.trim() ?? null;
  const registration = /사업자\s*등록\s*번호\s*[:：]?\s*(\d{3})[-\s]?(\d{2})[-\s]?(\d{5})(?!\d)/.exec(footer);
  const mailOrder = /통신\s*판매업\s*(?:신고|등록)\s*(?:번호)?\s*[:：]?\s*(제?\s*\d{4}\s*[-–]\s*[가-힣\d -]{1,35}?\s*[-–]\s*\d{1,8}\s*호?)/.exec(footer);
  return { name: name && filterText(name, 100) || null,
    registration_number: registration?.slice(1).join('-') ?? null, mail_order_number: mailOrder?.[1].trim().replace(/\s+/g, '') ?? null };
}

export function parseBusiness(html: string, finalUrl: string): Business {
  const root = parseHtml(html.replace(/<!doctype html\s+[^>]+>/gi, '<!doctype html>'), new ParseBudget(undefined, undefined, 32 * 1024));
  const text = tidy(root);
  if (/captcha|로봇이 아닙니다|자동입력 방지|보안 확인|접근이 제한되었습니다|access denied|too many requests|verify (?:that )?you are human/i.test(text) ||
      selectAll(root, 'iframe').some(frame => visible(frame) && /captcha/i.test(frame.attrs.src ?? ''))) return emptyBusiness('blocked');
  const url = new URL(finalUrl);
  const smartstore = /^(?:smartstore|brand)\.naver\.com$/.test(url.hostname) &&
    /^\/(?!main(?:\/|$)|home(?:\/|$)|search(?:\/|$))[\w-]+/.test(url.pathname);
  const scopes = selectAll(root, 'footer, [role="contentinfo"], #footer, #mallInfo, .xans-layout-footer, .business-info, [class]')
    .filter(node => visible(node) && (['footer'].includes(node.tag) || /^(?:footer|mallInfo)$/.test(node.attrs.id ?? '') ||
      node.attrs.role === 'contentinfo' || /xans-layout-footer|business-info|sellerinfo/i.test(node.attrs.class ?? '')))
    .map(node => ({ text: tidy(node), sellerScope: /sellerinfo/i.test(node.attrs.class ?? '') }));
  const footers = scopes.flatMap(scope => scope.text.split(/(?=(?:상호(?:명|명칭)?|법인명)\s*[:：])/).map(text => ({ ...scope, text })))
    .map(scope => ({ ...scope, fields: businessFields(scope.text) }));
  const operator = footers.find(footer => footer.fields.name && operatorName.test(footer.fields.name)) ??
    footers.find(footer => operatorName.test(footer.text) && footer.fields.registration_number);
  const seller = footers.find(footer => footer.fields.name && footer.fields.registration_number && !operatorName.test(footer.fields.name) &&
    (!intermediary.test(footer.text) || smartstore && footer.sellerScope));
  const evidence = seller ?? operator ?? footers.find(footer => footer.fields.name || footer.fields.registration_number || footer.fields.mail_order_number);
  const cafe24 = /^(?!www\.|m\.|support\.|help\.)[\w-]+\.cafe24\.com$/.test(url.hostname) || /xans-layout-footer|xans-product/i.test(html);
  const storefront = /장바구니|바로\s*구매/.test(text) && /상품\s*(?:상세|목록)|공구몰/.test(text);
  const ownStore = seller && (smartstore || (cafe24 || storefront) && !operator && !intermediary.test(text));
  const status = ownStore ? 'confirmed' : operator || scopes.some(scope => intermediary.test(scope.text)) ? 'platform_footer_only' : 'unverified';
  let grade: string | undefined;
  if (smartstore) {
    grade = new RegExp('(?:스토어\\s*등급|판매자\\s*등급|등급)\\s*[:：]?\\s*' + gradeNames + '|' + gradeNames + '\\s*(?:등급|스토어)').exec(text)?.slice(1).find(Boolean);
    const exactBadge = new RegExp('^(?:스마트스토어\\s*등급\\s*)?' + gradeNames + '(?:\\s*등급)?$');
    grade ??= selectAll(root, '[alt], [aria-label], [title], [class]').filter(visible).map(node => {
      const badgeText = /grade|badge|seller.?level/i.test(node.attrs.class ?? '') ? tidy(node) : '';
      return [node.attrs.alt, node.attrs['aria-label'], node.attrs.title, badgeText]
        .map(value => exactBadge.exec(value ?? '')?.[1]).find(Boolean);
    }).find(Boolean);
  }
  const fields = evidence?.fields;
  const namedOperator = operator && /(?:\(주\)|㈜|주식회사)\s*코지로지|CozyCart/i.exec(operator.text)?.[0];
  return { ...emptyBusiness(status), ...(fields ?? {}), name: fields?.name ?? namedOperator ?? null,
    smartstore_grade: grade?.replace(/\s+/g, '') ?? null };
}

// Instagram UI 언어·A/B 테스트에 대비한 다중 후보 셀렉터 도우미.
// aria role·버튼/링크 이름 정규식(한국어+영어)을 우선하고 CSS 셀렉터는 마지막 대안으로 쓴다.
// 후보가 하나도 잡히지 않으면 selector_miss 상태 로그를 남기고 진행하거나(soft) 상위에서 중단한다.
import type { Locator, Page } from 'playwright';
import { canonicalPost, RESERVED } from './util';
import { QuietWindowError } from './quiet-window';

export async function firstVisible(candidates: Locator[]): Promise<Locator | null> {
  for (const candidate of candidates) {
    try {
      for (let i = 0; i < await candidate.count(); i++) {
        const match = candidate.nth(i);
        if (await match.isVisible()) return match;
      }
    } catch (error) {
      if (error instanceof QuietWindowError) throw error;
      /* 렌더링 교체 중 사라진 후보는 건너뛴다 */
    }
  }
  return null;
}

export async function clickFirst(candidates: Locator[]): Promise<boolean> {
  for (const candidate of candidates) {
    const target = await firstVisible([candidate]);
    if (!target) continue;
    try { await target.click({ timeout: 5000 }); return true; }
    catch (error) {
      if (error instanceof QuietWindowError) throw error;
      /* Detached or covered: try the next selector. */
    }
  }
  return false;
}

export async function hasText(page: Page, pattern: RegExp): Promise<boolean> {
  try {
    const hit = page.getByText(pattern).first();
    return (await hit.count()) > 0 && await hit.isVisible();
  } catch (error) {
    if (error instanceof QuietWindowError) throw error;
    return false;
  }
}

// Require an email verification instruction together with a code-entry control.
// A generic mention of a code (for example a promotion) is not a challenge.
export async function emailCodeChallenge(page: Page): Promise<boolean> {
  return await hasText(page, /이메일을? 확인(?:하세요|해)|이메일(?: 주소)?로 (?:보낸|전송된|받은).{0,40}코드|Check your (?:e-?mail|inbox)|(?:code.{0,40}(?:sent|send).{0,40}e-?mail)|(?:enter.{0,20}code.{0,40}e-?mail)/i) &&
    !!await firstVisible([
      page.getByRole('textbox', { name: /^(?:코드|확인 코드|이메일 코드|Code|Confirmation code|Email code)$/i }),
      page.locator('input[name="code"], input[name="email_code"], input[name="confirmationCode"], input[name="confirmation_code"], input[name="emailCode"], input[inputmode="numeric"]'),
    ]);
}

// The result contains no page text or input values. Failed reads are unknown,
// never evidence of a blank page. Keep this callback self-contained for Playwright.
export async function blankLoginSurface(page: Page): Promise<boolean> {
  try {
    return await page.locator('body').evaluate(body => {
      const controls = body.querySelectorAll('input:not([type="hidden"]), button, a[href], select, textarea, [role="button"], [role="link"], [role="textbox"], [role="dialog"], [role="alertdialog"], [contenteditable="true"]');
      return !(body as HTMLElement).innerText.trim() && !Array.from(controls).some(element => {
        const style = getComputedStyle(element);
        return style.visibility !== 'hidden' && style.display !== 'none' && element.getClientRects().length > 0;
      });
    }, undefined, { timeout: 1000 }) === true;
  } catch (error) {
    if (error instanceof QuietWindowError) throw error;
    return false;
  }
}

const usernameLabel = /^(?:phone number|username|e-?mail|전화번호|사용자\s*이름|이메일)(?:\s*(?:[,/]|or\b|또는|및).*)?$/i;
const passwordLabel = /^(?:Password|비밀번호)$/i;
const loginButton = /^(?:Log in|로그인)$/i;

export const loginUsernameInputs = (page: Page) => [
  page.getByRole('textbox', { name: usernameLabel }),
  page.getByLabel(usernameLabel),
  page.locator('input[name="username"]'),
  page.locator('input[name="email"]'),
  page.locator('input[autocomplete="username"]'),
];

export const loginPasswordInputs = (page: Page) => [
  page.getByLabel(passwordLabel),
  page.locator('input[name="password"]'),
  page.locator('input[name="pass"]'),
  page.locator('input[type="password"]'),
];

export const loginInputs = (page: Page) => [...loginUsernameInputs(page), ...loginPasswordInputs(page)];

export const loginSubmit = (page: Page, password: Locator) => {
  const form = password.locator('xpath=ancestor::form[1]');
  return firstVisible([
    form.getByRole('button', { name: loginButton }),
    form.locator('button[type="submit"], input[type="submit"]'),
    page.getByRole('button', { name: loginButton }),
    page.locator('button[type="submit"]'),
  ]);
};

export const loginEntry = (page: Page) => firstVisible([
  page.getByRole('link', { name: loginButton }),
  page.getByRole('button', { name: loginButton }),
]);

export const passwordRejected = (page: Page) => firstVisible([page.getByText(
  /(?:incorrect|wrong|invalid) password|password (?:you entered )?(?:was |is )?(?:incorrect|wrong|invalid)|잘못된 비밀번호|비밀번호(?:가|를)?\s*(?:잘못|올바르지|틀렸|일치하지)/i,
)]);

export async function loginConsent(page: Page) {
  const dismiss = await firstVisible([
    page.getByRole('button', { name: /^(?:Decline optional cookies|선택(?:적| 사항)? 쿠키 (?:거부|허용 안 함))$/i }),
    page.getByRole('button', { name: /^(?:Allow all cookies|모든 쿠키 허용)$/i }),
  ]);
  return dismiss ? { kind: 'cookies', dismiss } : null;
}

export async function savedLoginPrompt(page: Page) {
  const title = /^(?:Continue as\s+.+|Log in as\s+.+|.+(?:으)?로 계속(?:하기)?|.+님(?:으)?로 로그인)$/i;
  if (!await hasText(page, title) && !await firstVisible([
    page.getByRole('button', { name: title }),
    page.getByRole('link', { name: title }),
  ])) return null;
  const switchAccount = /^(?:Switch accounts?|Use another account|Log in to (?:another|a different) account|계정 전환|다른 계정(?:으로 로그인| 사용)(?:하기)?)$/i;
  const dismiss = await firstVisible([
    page.getByRole('link', { name: switchAccount }),
    page.getByRole('button', { name: switchAccount }),
  ]);
  return { kind: 'saved-account', dismiss };
}

export const authenticatedNavigation = (page: Page) => [
  page.getByRole('link', { name: /^(프로필|Profile)$/i }),
  page.getByRole('link', { name: /^(메시지|Messages|Direct)$/i }),
  page.locator('a[href^="/direct/inbox"]'),
  page.getByRole('link', { name: /^(알림|Notifications)$/i }),
  page.getByRole('button', { name: /^(알림|Notifications)$/i }),
];

const loginPrompts = [
  { kind: 'save', title: /Save (?:your )?login info(?:rmation)?|로그인 정보를? 저장|로그인 정보 저장/i },
  { kind: 'notifications', title: /Turn on notifications|알림 (?:설정|켜기)|알림을 (?:설정|켜)/i },
] as const;

export async function loginPrompt(page: Page) {
  for (const prompt of loginPrompts) {
    if (!await hasText(page, prompt.title)) continue;
    // Scope an exact dismissal to the recognized dialog/full-page prompt.
    const scope = await firstVisible([
      page.getByRole('dialog').filter({ hasText: prompt.title }),
      page.locator('main, [role="main"]').filter({ hasText: prompt.title }),
      // Older save-info pages have no semantic container. Only allow the
      // whole page on the known interstitial route, never on an ordinary feed.
      ...(/\/accounts\/onetap\/?(?:\?|$)/i.test(page.url()) && prompt.kind === 'save'
        ? [page.locator('body').filter({ hasText: prompt.title })] : []),
    ]);
    const dismiss = scope && await firstVisible([
      scope.getByRole('button', { name: /^(Not now|나중에 하기|나중에)$/i }),
      scope.getByRole('link', { name: /^(Not now|나중에 하기|나중에)$/i }),
    ]);
    return { kind: prompt.kind, dismiss };
  }
  return null;
}

export const followButton = (page: Page) => [
  page.getByRole('button', { name: /^(Follow|팔로우)$/ }),
  page.getByRole('button', { name: /팔로우 하기/ }),
  page.getByRole('button', { name: /^Follow$/i }),
  page.locator('header [role="button"]').filter({ hasText: /^(Follow|팔로우)$/i }),
];
export const followingButton = (page: Page) => [
  page.getByRole('button', { name: /^(Following|팔로잉|Requested|요청됨)(?:\s|$)/i }),
  page.getByRole('button', { name: /^Following$/i }),
];
export const nextStoryButton = (page: Page) => [
  page.getByRole('button', { name: /^(Next|다음)$/ }),
  page.getByRole('button', { name: /다음 스토리|Next story/i }),
  page.locator('button[aria-label*="Next" i]'),
];
// 프로필 링크만 남긴다(explore/reels/direct/accounts/stories/p/tv 등 예약 경로 제외).
export const HANDLE_HREF = /^\/([A-Za-z0-9._]{1,30})\/?$/;
export { RESERVED } from './util';
export function parseHandle(href: string): string | null {
  try {
    const url = new URL(href, 'https://www.instagram.com/');
    if (!['instagram.com', 'www.instagram.com'].includes(url.hostname) || url.protocol !== 'https:' || url.username || url.password) return null;
    const handle = HANDLE_HREF.exec(url.pathname)?.[1]?.toLowerCase();
    return handle && !RESERVED.test(handle) ? handle : null;
  } catch { return null; }
}
export async function visibleHandles(page: Page, scope?: Locator): Promise<string[]> {
  const base = scope ?? page.locator('body');
  const hrefs = await base.locator('a[href]').evaluateAll(links => links.map(a => a.getAttribute('href') ?? ''));
  return [...new Set(hrefs.map(parseHandle).filter((h): h is string => h !== null))];
}
export const PROFILE_ARTICLES = 'main article, [role="main"] article';
export const POST_ANCHORS = 'a[href*="/p/"], a[href*="/reel/"]';
export async function postLinksDetailed(page: Page, scope?: { profile: string }): Promise<{ links: string[]; anchors: number; scopeMissing?: boolean }> {
  let base: Page | Locator = page;
  if (scope) {
    const articles = page.locator(PROFILE_ARTICLES);
    // A profile grid is a single visible article, not a feed post or a
    // recommendation module. Unknown/ambiguous layouts have no broad fallback.
    const indices = await articles.evaluateAll(elements => elements.flatMap((element, index) => {
      if (element.closest('nav, header, aside, section, [role="navigation"], [role="dialog"], [role="region"], [role="complementary"], [hidden], [aria-hidden="true"]') ||
          element.parentElement?.closest('article') || element.querySelector('header, h1, h2, h3, h4, h5, h6')) return [];
      const rect = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden' ? [index] : [];
    }));
    if (indices.length !== 1) return { links: [], anchors: 0, scopeMissing: true };
    base = articles.nth(indices[0]);
  }
  const hrefs = await base.locator(POST_ANCHORS).evaluateAll((links, scoped) => links.filter(link => !scoped ||
    !link.closest('nav, header, aside, section, [role="navigation"], [role="dialog"], [role="region"], [role="complementary"]'))
    .map(a => a.getAttribute('href') ?? ''), Boolean(scope));
  const candidates = scope ? hrefs.filter(href => {
    try {
      // Check the prefix before canonicalPost discards this discovery hint.
      const prefix = /^\/([A-Za-z0-9._]{1,30})\/(?:p|reel)\//.exec(new URL(href, 'https://www.instagram.com/').pathname)?.[1];
      return !prefix || prefix.toLowerCase() === scope.profile.toLowerCase();
    } catch { return false; }
  }) : hrefs;
  return { links: [...new Set(candidates.map(canonicalPost).filter((url): url is string => url !== null))], anchors: hrefs.length };
}

export function parseStoryHandle(href: string): string | null {
  try {
    const url = new URL(href, 'https://www.instagram.com/');
    if (!['instagram.com', 'www.instagram.com'].includes(url.hostname) || url.protocol !== 'https:') return null;
    const handle = /^\/stories\/([A-Za-z0-9._]{1,30})(?:\/\d+)?\/?$/.exec(url.pathname)?.[1];
    return handle && !['highlights', 'archive'].includes(handle) ? handle.toLowerCase() : null;
  } catch { return null; }
}

export async function postLinks(page: Page): Promise<string[]> {
  return (await postLinksDetailed(page)).links;
}

export function parseProfilePictureAlt(alt: string): string | null {
  const handle = /^(.+?)(?:'s profile picture|님의 프로필 사진)$/.exec(alt)?.[1];
  return handle && HANDLE_HREF.test(`/${handle}/`) ? parseHandle(`/${handle}/`) : null;
}

async function trayAttributes(page: Page, selector: string, attribute: string): Promise<string[]> {
  return page.locator(selector).evaluateAll((elements, attribute) => elements.filter(el => {
    if (el.closest('article') !== null) return false;
    const main = el.closest('main');
    const tray = main && [...main.querySelectorAll('ul')].find(ul => ul.closest('article') === null && ul.querySelectorAll('img[alt]').length >= 3);
    return !tray || tray.contains(el);
  }).map(el => el.getAttribute(attribute) ?? ''), attribute);
}

export async function storyTrayHandles(page: Page, ownHandle?: string): Promise<string[]> {
  const hrefs = await page.locator('a[href*="/stories/"]').evaluateAll(links => links.map(el => el.getAttribute('href') ?? ''));
  let handles = hrefs.map(parseStoryHandle).filter((handle): handle is string => handle !== null);
  // Prefer explicit story links; do not read avatars from recommendation modules.
  if (!handles.length) {
    const alts = await trayAttributes(page, 'main [role="button"] img[alt], main li img[alt]', 'alt');
    const labels = await trayAttributes(page, 'main [role="button"][aria-label]', 'aria-label');
    handles = [...alts, ...labels].map(parseProfilePictureAlt).filter((handle): handle is string => handle !== null);
  }
  return [...new Set(handles)].filter(handle => handle !== ownHandle?.toLowerCase()).slice(0, 30);
}

export async function profileLink(page: Page, username?: string): Promise<string | null> {
  for (const candidate of [
    page.getByRole('link', { name: /(?:^|\s)(Profile|프로필)$/i }),
    page.locator('a:has(svg[aria-label="프로필"]), a:has(svg[aria-label="Profile"])'),
  ]) {
    const link = await firstVisible([candidate]);
    const handle = link && parseHandle(await link.getAttribute('href') ?? '');
    if (handle) return handle;
  }
  const ownHandle = username && HANDLE_HREF.test(`/${username}/`) && parseHandle(`/${username}/`);
  if (!ownHandle) return null;
  const exact = await firstVisible([page.locator(`a[href="/${username}/"]`)]);
  const handle = exact && parseHandle(await exact.getAttribute('href') ?? '');
  if (handle) return handle;
  const avatars = await page.locator('nav a[href] img[alt]').evaluateAll(images => images.map(img => ({
    alt: img.getAttribute('alt') ?? '', href: img.closest('a[href]')?.getAttribute('href') ?? '',
  })));
  for (const avatar of avatars) {
    if (parseProfilePictureAlt(avatar.alt) !== ownHandle) continue;
    const handle = parseHandle(avatar.href);
    if (handle) return handle;
  }
  return null;
}

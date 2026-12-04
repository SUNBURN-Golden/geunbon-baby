import { isIP } from 'node:net';
import type { Browser, Page } from 'playwright';
import { assertHuman, ensureLogin, HaltError, launchBrowser } from '../../lib/browser';
import type { Settings } from '../../lib/config';
import { readCaption, postAuthor, postPublishedAt, verifiedPost } from '../../lib/collect';
import { POST_ANCHORS, parseHandle, profileLink } from '../../lib/selectors';
import { canonicalPost, sleep } from '../../lib/util';
import { externalLink, profileFollowers } from './parse';

export class ResearchError extends Error {
  constructor(readonly code: string) { super(code); }
}

export function researchUser(value: string | undefined) {
  const handle = (value ?? 'agamajung').trim().replace(/^@/, '').toLowerCase();
  if (handle === 'hanset.mag') throw new ResearchError('forbidden_instagram_account');
  if (!/^[a-z0-9._]{1,30}$/.test(handle)) throw new ResearchError('invalid_instagram_account');
  return handle;
}

export function chromiumProxy(raw: string | undefined) {
  try {
    const proxy = new URL(raw ?? '');
    if (!['socks5:', 'socks5h:'].includes(proxy.protocol) || proxy.username || proxy.password || !proxy.port ||
        proxy.search || proxy.hash || proxy.pathname !== '' && proxy.pathname !== '/') throw new Error();
    return 'socks5://' + proxy.host;
  } catch { throw new ResearchError('invalid_or_missing_socks_proxy'); }
}

export async function assertEgress(browser: Browser, expected: string | undefined, log: (ip: string) => void) {
  const context = await browser.newContext({ javaScriptEnabled: false, serviceWorkers: 'block' });
  let ip: string;
  try {
    const endpoint = 'https://api.ipify.org/';
    await context.route('**/*', route => route.request().url() === endpoint ? route.continue() : route.abort());
    const page = await context.newPage();
    const response = await page.goto(endpoint, { timeout: 15_000 });
    if (!response?.ok() || page.url() !== endpoint) throw new Error();
    ip = (await page.locator('body').innerText({ timeout: 3_000 })).trim();
    if (!isIP(ip)) throw new Error();
  } catch { throw new ResearchError('proxy_egress_unavailable'); }
  finally { await context.close(); }
  log(ip);
  if (expected !== undefined && ip !== expected.trim()) throw new ResearchError('proxy_egress_mismatch');
}

const instagramHost = /^(?:www\.|i\.)?instagram\.com$/;
const instagramAssets = /^(?:static\.cdninstagram\.com|static(?:\.[a-z0-9-]+)?\.fbcdn\.net)$/;
const sessionEndpoint = /^\/(?:api\/v1\/web\/)?accounts\/login\/ajax\/?$/;
export async function serialInstagram(page: Page) {
  // Fetch interception applies to each redirect. Network IDs are retained
  // across redirects and released only after the last response body completes.
  const devtools = await page.context().newCDPSession(page);
  const waiting = new Map<string, string>();
  let active: string | undefined;
  let loginRequest: string | undefined;
  let login = true;
  let suspended = false;
  let stopped: HaltError | undefined;
  let transportFailed = false;
  const command = async (requestId: string, proceed: boolean) => {
    try {
      if (proceed) await devtools.send('Fetch.continueRequest', { requestId });
      else await devtools.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' });
    } catch { /* The page or suspended request already closed. */ }
  };
  const advance = () => {
    if (active || suspended || stopped || transportFailed) return;
    const first = waiting.entries().next().value;
    if (!first) return;
    const [networkId, requestId] = first;
    waiting.delete(networkId);
    active = networkId;
    void command(requestId, true);
  };
  const finish = (id: string) => {
    if (waiting.delete(id)) return;
    if (id !== active) return;
    active = undefined;
    advance();
  };
  const rejectWaiting = () => {
    for (const requestId of waiting.values()) void command(requestId, false);
    waiting.clear();
  };
  devtools.on('Fetch.requestPaused', ({ requestId, networkId, request, resourceType }) => {
    let allowed = false;
    try {
      const url = new URL(request.url);
      const sameSite = instagramHost.test(url.hostname);
      const read = request.method === 'GET' || request.method === 'HEAD';
      const authenticating = sameSite && login && request.method === 'POST' && sessionEndpoint.test(url.pathname);
      const asset = instagramAssets.test(url.hostname) && url.pathname.startsWith('/rsrc.php/');
      allowed = url.protocol === 'https:' && !url.username && !url.password && !url.port &&
        (sameSite && ['Document', 'Script', 'Stylesheet', 'XHR', 'Fetch'].includes(resourceType) && (read || authenticating) ||
        asset && ['Script', 'Stylesheet'].includes(resourceType) && read);
      if (allowed && authenticating) loginRequest = networkId;
      if (allowed && sameSite && !stopped) {
        const path = url.pathname;
        if (!login && /^\/accounts\/login(?:\/|$)/.test(path) && resourceType === 'Document') stopped = new HaltError('login', 'login_wall', url.href);
        if (/\/accounts\/(?:suspended|disabled)(?:\/|$)/i.test(path)) stopped = new HaltError('blocked', 'account_disabled', url.href);
        if (/\/two_factor(?:\/|$)/i.test(path)) stopped = new HaltError('challenge', 'two_factor', url.href);
        if (/\/(?:challenge|checkpoint|auth_platform\/codeentry)(?:\/|$)/i.test(path)) stopped = new HaltError('challenge', 'checkpoint', url.href);
      }
    } catch { /* Ignore non-HTTP targets. */ }
    if (stopped) rejectWaiting();
    if (!allowed || !networkId || stopped || transportFailed) { void command(requestId, false); return; }
    if (networkId === active) { void command(requestId, true); return; }
    waiting.set(networkId, requestId);
    advance();
  });
  devtools.on('Network.responseReceived', ({ response, type }) => {
    if (!stopped && (response.status === 429 || response.status === 403 || response.status === 401 && type === 'Document')) {
      stopped = response.status === 401 ? new HaltError('login', 'login_wall', response.url) :
        new HaltError('blocked', response.status === 429 ? 'rate_limited' : 'access_blocked', response.url);
      rejectWaiting();
    }
  });
  devtools.on('Network.loadingFinished', async ({ requestId }) => {
    if (requestId === loginRequest && !stopped) {
      loginRequest = undefined;
      try {
        const result = await devtools.send('Network.getResponseBody', { requestId });
        const body = result.base64Encoded ? Buffer.from(result.body, 'base64').toString('utf8') : result.body;
        const hasSignal = (signal: string) => new RegExp('"(?:' + signal + ')"\\s*(?::\\s*true|[,}])', 'i').test(body);
        const detail = hasSignal('two_factor_required') ? 'two_factor' :
          hasSignal('checkpoint_required|challenge_required') ? 'checkpoint' :
          hasSignal('captcha_required') ? 'captcha' : hasSignal('suspicious_login') ? 'suspicious_login' : null;
        if (detail) {
          stopped = new HaltError('challenge', detail, 'https://www.instagram.com/accounts/login/');
          rejectWaiting();
        }
      } catch { /* The login DOM remains guarded if Chromium drops the response body. */ }
    }
    finish(requestId);
  });
  devtools.on('Network.loadingFailed', ({ requestId, errorText }) => {
    if (/ERR_(?:PROXY|SOCKS|TUNNEL)/.test(errorText)) {
      transportFailed = true;
      rejectWaiting();
    }
    finish(requestId);
  });
  await devtools.send('Network.enable');
  await devtools.send('Network.setCacheDisabled', { cacheDisabled: true });
  await devtools.send('Fetch.enable', { patterns: [{ urlPattern: '*' }] });
  await page.context().routeWebSocket('**/*', socket => { void socket.close().catch(() => {}); });
  const check = () => {
    if (stopped) throw stopped;
    if (transportFailed) throw new ResearchError('proxy_connection_failed');
  };
  return {
    authenticated: () => { login = false; },
    check,
    halt: (error: HaltError) => { stopped ??= error; rejectWaiting(); },
    withoutTraffic: async <T>(task: () => Promise<T>) => {
      suspended = true;
      try {
        const deadline = Date.now() + 15_000;
        while (active) {
          check();
          if (Date.now() >= deadline) throw new ResearchError('instagram_request_unsettled');
          await sleep(100);
        }
        check();
        return await task();
      } finally { suspended = false; advance(); }
    },
  };
}

export async function openResearchBrowser(dir: string, settings: Settings, username: string, proxy: string, register: (page: Page) => void,
  log: (ip: string) => void) {
  const ready = await launchBrowser(dir, undefined, {
    sessionName: 'research',
    launch: { headless: true, ignoreDefaultArgs: ['--disable-popup-blocking'], args: [
      '--proxy-server=' + proxy, '--proxy-bypass-list=<-loopback>', '--disable-background-networking', '--disable-quic',
      '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
    ] },
    context: { serviceWorkers: 'block', acceptDownloads: false },
    beforeContext: browser => assertEgress(browser, process.env.AGAMAJUNG_EXPECTED_EGRESS_IP, log),
  });
  const raw = ready.diagnosticPage;
  register(raw);
  try {
    ready.context.on('page', page => { if (page !== raw) void page.close().catch(() => {}); });
    const network = await serialInstagram(raw);
    const pacing: [number, number] = [6000, 18000];
    const loginSettings = { ...settings, delays_ms: { navigation: pacing, action: pacing, login: pacing } };
    await ensureLogin(ready.context, raw, loginSettings, username, ready.sessionFile, network.check);
    network.authenticated();
    await assertHuman(raw);
    network.check();
    const actual = await profileLink(raw);
    if (!actual || actual !== username) throw new HaltError('challenge', 'account_identity_mismatch', raw.url());
    const inspect = async () => {
      network.check();
      try { await assertHuman(raw); }
      catch (error) {
        if (error instanceof HaltError) network.halt(error);
        throw error;
      }
      network.check();
    };
    const pause = async (min: number, max: number) => {
      const due = Date.now() + min + Math.random() * (max - min);
      for (;;) {
        await inspect();
        const left = due - Date.now();
        if (left <= 0) return;
        await sleep(Math.min(1_000, left));
      }
    };
    return {
      page: raw,
      inspect,
      visit: async (url: string) => {
        await pause(...pacing);
        try {
          const response = await raw.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 });
          if (response?.status() === 401) throw new HaltError('login', 'login_wall', raw.url());
          await pause(1_000, 2_000);
          return response?.ok() ?? false;
        } catch (error) {
          await inspect();
          if (error instanceof HaltError || error instanceof ResearchError) throw error;
          throw new ResearchError('instagram_navigation_failed');
        }
      },
      scroll: async () => {
        await inspect();
        await raw.evaluate(() => window.scrollBy(0, Math.floor(window.innerHeight * 0.8)));
        await pause(2_000, 4_000);
      },
      withPublicRead: async <T>(task: () => Promise<T>) => {
        await pause(...pacing);
        return network.withoutTraffic(task);
      },
      close: () => ready.browser.close(),
    };
  } catch (error) {
    const url = raw.url();
    await ready.browser.close().catch(() => {});
    if (error instanceof HaltError && !error.url) throw new HaltError(error.reason, error.detail, url);
    throw error;
  }
}

type ResearchBrowser = Awaited<ReturnType<typeof openResearchBrowser>>;
export async function tagPosts(browser: ResearchBrowser, tag: string, limit: number) {
  const path = '/explore/tags/' + encodeURIComponent(tag) + '/';
  if (!await browser.visit('https://www.instagram.com' + path)) return [];
  const collected = new Set<string>();
  const selectors = POST_ANCHORS.split(', ').flatMap(anchor => ['main ', '[role="main"] '].map(base => base + anchor));
  for (let scrolls = 0; scrolls <= 4; scrolls++) {
    if (decodeURIComponent(new URL(browser.page.url()).pathname.replace(/\/$/, '')) !== '/explore/tags/' + tag) break;
    const hrefs = await browser.page.locator(selectors.join(', ')).evaluateAll(links => links.flatMap(link =>
      link.closest('nav, aside, [hidden], [aria-hidden="true"]') || !link.getClientRects().length ? [] : [link.getAttribute('href') ?? '']));
    const before = collected.size;
    for (const href of hrefs) {
      const url = canonicalPost(href);
      if (url) collected.add(url);
      if (collected.size >= limit) break;
    }
    await browser.inspect();
    if (collected.size >= limit || scrolls === 4 || scrolls >= 2 && collected.size === before) break;
    await browser.scroll();
  }
  return [...collected];
}

export async function readResearchPost(browser: ResearchBrowser, url: string) {
  if (!await browser.visit(url) || canonicalPost(browser.page.url()) !== url) return null;
  const page = browser.page;
  const owner = await postAuthor(page);
  if (!owner) { await browser.inspect(); return null; }
  const caption = await readCaption(page, { strict: true });
  const timestamp = await postPublishedAt(page, url);
  const stable = await verifiedPost(page, url, owner) && caption === await readCaption(page, { strict: true });
  await browser.inspect();
  if (!caption || !stable) return null;
  return { caption, owner, timestamp };
}

export async function readResearchProfile(browser: ResearchBrowser, handle: string) {
  const page = browser.page;
  if (!await browser.visit('https://www.instagram.com/' + handle + '/') || parseHandle(page.url()) !== handle) return null;
  const meta = await page.locator('meta[name="description"], meta[property="og:description"]').evaluateAll(elements =>
    elements.map(element => element.getAttribute('content') ?? ''));
  const header = await page.locator('main header, [role="main"] header').first().evaluate(element => {
    const followers = 'a[href$="/followers/"], a[href$="/followers"]';
    const all = Array.from(element.querySelectorAll(followers + ', [title], [aria-label]'));
    const counts = all.flatMap(el => {
      if (!el.closest(followers) && !/followers?|팔로워/i.test(el.textContent ?? '')) return [];
      return [el.getAttribute('title'), el.getAttribute('aria-label'), ...Array.from(el.querySelectorAll('[title]')).map(span => span.getAttribute('title'))]
        .filter((value): value is string => Boolean(value));
    });
    const bio = element.querySelector('[data-testid*="bio"], [data-bio], h1 + div, section > div:last-child [dir="auto"]');
    const links = [...element.querySelectorAll('a[href]')].filter(anchor => anchor.getClientRects().length > 0).map(anchor => anchor.getAttribute('href') ?? '');
    return { counts, bio: (bio as HTMLElement | null)?.innerText ?? '', text: (element as HTMLElement).innerText, links };
  }, undefined, { timeout: 5_000 }).catch(() => null);
  await browser.inspect();
  if (parseHandle(page.url()) !== handle) return null;
  const bioFromMeta = meta.map(text => /(?:on Instagram:\s*["“]?|Instagram 사진 및 동영상\s*[-–]\s*)(.+?)["”]?$/.exec(text)?.[1]).find(Boolean);
  const links = [...new Set((header?.links ?? []).map(externalLink).filter((link): link is string => Boolean(link)))];
  const followers = profileFollowers(header?.counts ?? [], [...(header?.counts ?? []), ...meta, ...(header ? [header.text] : [])]);
  const bio = header?.bio || bioFromMeta || null;
  return followers === null && !bio && links.length === 0 ? null : { followers, bio, links };
}

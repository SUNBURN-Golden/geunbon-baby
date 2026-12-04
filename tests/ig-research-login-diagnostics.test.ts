import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import type { Browser } from 'playwright';
import { expect, test, vi } from 'vitest';
import { ensureLogin, HaltError, launchBrowser } from '../crawler/lib/browser';
import { main } from '../crawler/src/ig-research/cli';
import { mockPage } from './helpers/page';

vi.mock('../crawler/managed-env.mjs', () => ({ loadCrawlerEnv: vi.fn() }));
vi.mock('../crawler/lib/browser', async importOriginal => ({
  ...await importOriginal<typeof import('../crawler/lib/browser')>(),
  ensureLogin: vi.fn(),
  launchBrowser: vi.fn(),
}));

test.each([true, false])('a startup login halt writes sanitized local diagnostics with screenshot available=%s', async screenshotAvailable => {
  const root = await mkdtemp(join(tmpdir(), 'ig-login-diagnostics-'));
  const previousExitCode = process.exitCode;
  try {
    const rawDir = join(root, 'raw');
    const roster = join(root, 'roster.json');
    const username = 'offline.fixture';
    const password = 'fixture-only-password';
    const cookie = 'fixture-only-cookie';
    const opaque = 'fixture-only-query';
    await writeFile(roster, JSON.stringify([{ handle: 'fixture_seller' }]));
    vi.stubEnv('COLLECTOR_RAW_DIR', rawDir);
    vi.stubEnv('DEEPSEEK_WEB_STATE_DIR', join(root, 'state'));
    vi.stubEnv('COLLECTOR_DB', '');
    vi.stubEnv('AGAMAJUNG_IG_DAILY_PROFILES', '1');
    vi.stubEnv('AGAMAJUNG_IG_USER', username);
    vi.stubEnv('AGAMAJUNG_IG_PASSWORD', password);
    vi.stubEnv('AGAMAJUNG_PROXY', 'socks5://127.0.0.1:1080');
    vi.stubEnv('AGAMAJUNG_EXPECTED_EGRESS_IP', undefined);
    const printed = vi.spyOn(console, 'log').mockImplementation(() => {});

    const url = 'https://www.instagram.com/accounts/login/?next=' + opaque;
    const png = Buffer.from('89504e470d0a1a0a', 'hex');
    const mock = mockPage();
    mock.setUrl(url);
    const hide = vi.fn();
    const evaluate = vi.fn(async (read: (body: unknown, selector: string) => string, selector: string) => read({
      matches: () => false,
      getClientRects: () => [{}],
      querySelectorAll: () => [{ style: { setProperty: hide }, get value() { throw new Error('input value must not be read'); } }],
      get innerText() {
        expect(hide).toHaveBeenCalledWith('display', 'none', 'important');
        return `잘못된 비밀번호\n${username} ${password} sessionid=${cookie} ${'x'.repeat(1600)}`;
      },
    }, selector));
    const screenshot = vi.fn(async () => {
      if (!screenshotAvailable) throw new Error(opaque);
      return png;
    });
    const events = new EventEmitter();
    const context = { on: vi.fn(), newCDPSession: async () => ({ on: events.on.bind(events), send: vi.fn() }), routeWebSocket: vi.fn() };
    const page = Object.assign(mock.page, { context: () => context, screenshot });
    const locator = page.locator.bind(page);
    page.locator = vi.fn(selector => selector === 'body' ? { evaluate } as unknown as ReturnType<typeof locator> : locator(selector));
    const close = vi.fn(async () => {});
    const egressPage = {
      goto: vi.fn(async () => ({ ok: () => true })),
      url: () => 'https://api.ipify.org/',
      locator: () => ({ innerText: async () => '203.0.113.3' }),
    };
    const browser = { close, newContext: async () => ({ route: vi.fn(), newPage: async () => egressPage, close: vi.fn() }) } as unknown as Browser;
    vi.mocked(launchBrowser).mockImplementation(async (_dir, _check, options) => {
      await options?.beforeContext?.(browser);
      return { browser, context, diagnosticPage: page } as unknown as Awaited<ReturnType<typeof launchBrowser>>;
    });
    vi.mocked(ensureLogin).mockRejectedValue(new HaltError('login', 'password_rejected', url));

    await main(['profiles', '--file', roster]);

    expect(process.exitCode).toBe(75);
    expect(egressPage.goto).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
    expect(close.mock.invocationCallOrder[0]).toBeGreaterThan(evaluate.mock.invocationCallOrder[0]);
    expect(screenshot).toHaveBeenCalledWith(expect.objectContaining({
      type: 'png', style: expect.stringContaining('input, textarea'), mask: expect.any(Array),
    }));
    expect(evaluate.mock.calls[0][1]).toContain('[contenteditable]');
    const paths = printed.mock.calls.map(([path]) => path as string);
    const written = await readdir(rawDir);
    expect(paths.map(path => basename(path)).sort()).toEqual(written.sort());
    expect(paths.every(path => path.startsWith(rawDir + '/'))).toBe(true);
    const report = paths.find(path => basename(path).startsWith('report-'))!;
    const metadata = paths.find(path => /login-halt-.*\.json$/.test(path))!;
    const validUrl = 'https://www.instagram.com/accounts/login';
    expect(JSON.parse(await readFile(report, 'utf8'))).toMatchObject({ status: 'halted', halt: {
      reason: 'login', detail: 'password_rejected', url: validUrl,
    } });
    const diagnostic = await readFile(metadata, 'utf8');
    const snapshot = JSON.parse(diagnostic);
    expect(snapshot.url).toBe(validUrl);
    expect(snapshot.excerpt).toHaveLength(1500);
    expect(snapshot.excerpt).toMatch(/^잘못된 비밀번호 \[redacted\] \[redacted\] sessionid=\[redacted\]/);
    for (const secret of [password, username, cookie, opaque]) expect(diagnostic + paths.join('\n')).not.toContain(secret);
    const image = paths.find(path => path.endsWith('.png'));
    if (screenshotAvailable) expect(await readFile(image!)).toEqual(png);
    else expect(image).toBeUndefined();
    for (const path of paths) expect((await stat(path)).mode & 0o777).toBe(0o600);
  } finally {
    process.exitCode = previousExitCode;
    await rm(root, { recursive: true, force: true });
  }
});

import { expect, test, vi } from 'vitest';
import { offerConfig } from '../crawler/src/offers/config';
import { publicReader } from '../crawler/src/offers/frontier';
import { OfferRunner } from '../crawler/src/offers/runner';
import { discover, discoveryFixture } from './helpers/source-discovery';
import { offerTransport, type OfferTransport, type TransportResponse } from '../crawler/src/offers/transport';
import { temporaryOfferStore } from './helpers/offer-store';

const origin = 'https://shop.example.com';
const page = origin + '/product/1';
const robots = origin + '/robots.txt';
const reply = (url: string, status = 200, body = '', headers: Record<string, string> = {}): TransportResponse =>
  ({ body, bytes: Buffer.from(body), status, finalUrl: url, headers, cookies: [] });

test.each([
  ['User-agent: *\nAllow: /\nUser-agent: AgamajungCollector\nDisallow: /product/*', 200, 'robots_denied'],
  ['User-agent: *\nDisallow: /%70roduct/1$', 200, 'robots_denied'],
  ['<html>Error</html>', 200, 'robots_unavailable'],
  ['', 302, 'robots_unavailable'], ['', 403, 'robots_unavailable'], ['', 502, 'robots_unavailable'],
] as const)('public and exact official requests check robots before the page (%s / %i)', async (body, status, code) => {
  const f = temporaryOfferStore(() => 0);
  try {
    const transport = vi.fn<OfferTransport>(async url => reply(url, status, body));
    const read = publicReader(f.store, offerConfig(), transport);
    for (const allow of [undefined, (url: string) => page === url])
      await expect(read({ url: page, lane: 'public' }, undefined, allow)).rejects.toThrow(code);
    expect(transport.mock.calls.length).toBeGreaterThan(0);
    expect(transport.mock.calls.every(([url]) => url === robots)).toBe(true);
    const recorded = f.store.db.prepare("SELECT data FROM offer_metric_events WHERE kind='fetch_failed'").get()!;
    expect(JSON.parse(String(recorded.data))).toEqual({ code, hosts: { 'shop.example.com': 2 } });
  } finally { f.close(); }
});

test('follows only public redirects that pass destination rules and refreshes previously allowed rules', async () => {
  let now = 0;
  const f = temporaryOfferStore(() => now);
  const target = 'https://other.example.com';
  try {
    const transport = vi.fn<OfferTransport>(async url => {
      if (url === robots) return reply(url, 200, now ? 'User-agent: *\nDisallow: /' : '');
      if (url === page) return reply(url, 302, '', { location: target + '/상품' });
      return reply(url, 200, 'User-agent: *\nDisallow: /상품');
    });
    const read = publicReader(f.store, offerConfig(), transport);
    await expect(read({ url: page, lane: 'public' })).rejects.toThrow('robots_denied');
    expect(transport.mock.calls.map(([url]) => url)).toEqual([robots, page, target + '/robots.txt']);
    now += 15 * 60_000;
    await expect(read({ url: page, lane: 'public' })).rejects.toThrow('robots_denied');
    expect(transport.mock.calls.map(([url]) => url)).toEqual([robots, page, target + '/robots.txt', robots]);
  } finally { f.close(); }
});

test.each(['https://www.instagram.com/post/1', 'https://www.threads.com/sample', 'https://www.momcalendar.com/path',
  'https://www.gonggumoa.com/path', origin + '/%61pi/v1', origin + '/login', origin + '/checkpoint', origin + '/%63heckpoint'])(
  'redirected restricted targets never receive a request (%s)', async target => {
    const f = temporaryOfferStore(() => 0);
    try {
      const transport = vi.fn<OfferTransport>(async url => url === robots ? reply(url, 404) : reply(url, 302, '', { location: target }));
      const read = publicReader(f.store, offerConfig(), transport);
      const result = await read({ url: page, lane: 'public' }).catch(() => null);
      expect(result?.response).toBeUndefined();
      expect(transport.mock.calls.map(([url]) => url)).toEqual([robots, page]);
    } finally { f.close(); }
  });

test.each(['login', 'captcha', 'forbidden'] as const)('transport holds the host after a %s response, even without HTML headers', async mode => {
  const f = temporaryOfferStore(() => 0);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const request = vi.fn(async (url: URL) => {
      if (url.href === robots) return reply(robots, 200, 'User-agent: *\nDisallow: /captcha');
      if (mode === 'forbidden') return reply(page, 403);
      if (mode === 'captcha') return reply(page, 200, 'captcha');
      return reply(page, 302, '', { location: '/login' });
    });
    const transport = offerTransport(f.store, f.dir, '', {
      addresses: async () => [{ address: '93.184.216.34', family: 4 }], request,
    });
    const read = publicReader(f.store, offerConfig(), transport);
    const first = read({ url: page, lane: 'public' });
    const code = mode === 'forbidden' ? 'source_backoff' : mode === 'captcha' ? 'access_restricted' : 'login_required';
    if (mode === 'forbidden') expect((await first).response?.status).toBe(403);
    else await expect(first).rejects.toThrow(code);
    await expect(read({ url: page + '2', lane: 'public' })).rejects.toThrow(code);
    expect(request.mock.calls.map(([url]) => url.href)).toEqual([robots, page]);
  } finally { f.close(); }
});

test('a pending discovery is never fetched via the frontier or a redirect, including after restart', async () => {
  const f = discoveryFixture();
  try {
    await discover(f);
    const candidate = f.store.db.prepare(`SELECT c.canonical_url AS url FROM source_discovery_paths p
      JOIN source_candidate_evidence e ON e.id=p.evidence_id JOIN source_candidates c ON e.candidate_id=c.id
      WHERE p.deferred_reason='approval_required' AND c.canonical_url IS NOT NULL`).get() as { url: string };
    expect(candidate.url).toContain('new-gear.example.org');
    f.reopen();
    const transport = vi.fn<OfferTransport>(async url => url === robots ? reply(url, 404) : reply(url, 302, '', { location: candidate.url }));
    const config = offerConfig();
    const runner = new OfferRunner({ store: f.store, dir: f.dir, origin: 'https://site.example.org', transport, config,
      site: vi.fn().mockResolvedValue({ status: 404 }) });
    await runner.tick();
    expect(f.store.db.prepare('SELECT url FROM offer_frontier WHERE url=?').get(candidate.url)).toBeUndefined();
    transport.mockClear();
    const read = publicReader(f.store, config, transport);
    await expect(read({ url: candidate.url, lane: 'public' })).rejects.toThrow('source_blocked');
    await expect(read({ url: page, lane: 'public' })).rejects.toThrow('source_blocked');
    expect(transport.mock.calls.map(([url]) => url)).toEqual([robots, page]);
  } finally { f.close(); }
});

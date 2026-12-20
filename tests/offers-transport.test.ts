import type { LookupAddress, LookupAllOptions } from 'node:dns';
import { lookup } from 'node:dns/promises';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { kstMidnight } from '../crawler/src/offers/metrics';
import { offerTransport, TransportError, type TransportResponse } from '../crawler/src/offers/transport';
import { temporaryOfferStore } from './helpers/offer-store';

vi.mock('node:dns/promises', () => ({ lookup: vi.fn() }));

const body = (url: URL, text = 'Fixture HTML', status = 200): TransportResponse => ({ finalUrl: url.href, status,
  body: text, bytes: Buffer.from(text), cookies: [], headers: { 'content-type': 'text/html' } });
const addresses = async () => [{ address: '93.184.216.34', family: 4 }];
const dns = vi.mocked(lookup as (host: string, options: LookupAllOptions) => Promise<LookupAddress[]>);

test('pins configured egress for public pages and the service catalog', async () => {
  const f = temporaryOfferStore(Date.now);
  vi.stubEnv('COLLECTOR_TRUSTED_EGRESS_CIDRS', '198.18.0.0/15');
  const request = vi.fn(async (url: URL, address: string) => {
    expect(address).toBe('198.18.0.1');
    return body(url);
  });
  const url = 'https://seller.example.com/deal';
  const catalog = 'https://catalog.example.com/api/v1/models';
  dns.mockResolvedValue([{ address: '198.18.0.1', family: 4 }]);
  try {
    const transport = offerTransport(f.store, f.dir, '', { request });
    vi.stubEnv('COLLECTOR_TRUSTED_EGRESS_CIDRS', '');
    expect((await transport(url, { lane: 'public' })).status).toBe(200);
    expect((await transport(catalog, { lane: 'service' })).status).toBe(200);
    expect(request.mock.calls.map(([target, address]) => [target.href, address])).toEqual([
      [url, '198.18.0.1'], [catalog, '198.18.0.1'],
    ]);
  } finally { f.close(); }
});

test('rejects untrusted DNS results and keeps Instagram and Threads outside trusted egress', async () => {
  const f = temporaryOfferStore(Date.now);
  vi.stubEnv('COLLECTOR_TRUSTED_EGRESS_CIDRS', '');
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const request = vi.fn(async (url: URL) => body(url));
  const url = 'https://seller.example.com/deal';
  try {
    dns.mockResolvedValue([{ address: '198.18.0.1', family: 4 }]);
    const unconfigured = offerTransport(f.store, f.dir, '', { request });
    await expect(unconfigured(url, { lane: 'public' })).rejects.toThrow('private_network');

    const trusted = offerTransport(f.store, f.dir, '', { request, trustedEgressCidrs: '198.18.0.0/15' });
    await expect(trusted('https://www.instagram.com/p/abc', { lane: 'instagram' })).rejects.toThrow('private_network');
    await expect(trusted('https://www.threads.net/@account/post/1', { lane: 'threads' })).rejects.toThrow('private_network');
    for (const address of ['10.0.0.1', '127.0.0.1']) {
      dns.mockResolvedValue([{ address: '198.18.0.1', family: 4 }, { address, family: 4 }]);
      await expect(trusted(url, { lane: 'public' })).rejects.toThrow('private_network');
    }
    expect(request).not.toHaveBeenCalled();
    dns.mockResolvedValue([{ address: '198.18.0.1', family: 4 }]);
    expect((await trusted(url, { lane: 'public' })).status).toBe(200);
  } finally { f.close(); }
});

test('proxy setup failure gets one direct socket; Threads stays direct and origin denials never retry', async () => {
  const f = temporaryOfferStore(() => Date.parse('2026-11-23T23:30:00+09:00'));
  try {
    const tunnel = vi.fn(async () => { throw new TransportError('proxy_setup_failed'); });
    const request = vi.fn(async (url: URL) => body(url, 'Denied', url.hostname === 'seller.example.com' ? 403 : 200));
    const transport = offerTransport(f.store, f.dir, 'http://proxy.example.com:8080', { addresses, tunnel, request });
    const response = await transport('https://seller.example.com/deal', { lane: 'public' });
    expect(response.status).toBe(403);
    expect(tunnel).toHaveBeenCalledOnce();
    expect(request).toHaveBeenCalledOnce();
    await expect(transport('https://seller.example.com/other', { lane: 'public' })).rejects.toThrow('source_backoff');
    await transport('https://www.threads.net/@account/post/1', { lane: 'threads' });
    expect(request).toHaveBeenCalledTimes(2);
    expect(tunnel).toHaveBeenCalledOnce();
  } finally { f.close(); }
});

test.each([200, 429])('Instagram HTTP %s opens no waiting socket and resumes only at the next KST midnight', async status => {
  let now = Date.parse('2026-11-23T23:30:00+09:00');
  const f = temporaryOfferStore(() => now);
  try {
    let complete!: () => void, arrive!: () => void;
    const arrived = new Promise<void>(resolve => { arrive = resolve; });
    const hold = new Promise<void>(resolve => { complete = resolve; });
    const request = vi.fn(async (url: URL) => {
      if (!url.hostname.endsWith('instagram.com')) return body(url);
      arrive();
      await hold;
      return body(url, status === 200 ? '<html><h1>Checkpoint required</h1></html>' : 'Rate limited', status);
    });
    const first = offerTransport(f.store, f.dir, '', { addresses, request });
    const second = offerTransport(f.store, f.dir, '', { addresses, request });
    const pending = first('https://www.instagram.com/p/abc', { lane: 'instagram' });
    await arrived;
    const waiting = expect(second('https://cdninstagram.com/image.jpg', { lane: 'instagram' })).rejects.toThrow('instagram_stopped');
    complete();
    await pending;
    await waiting;
    expect(request).toHaveBeenCalledOnce();
    f.reopen();
    const restarted = offerTransport(f.store, f.dir, '', { addresses, request });
    await expect(restarted('https://www.instagram.com/p/def', { lane: 'instagram' })).rejects.toThrow('instagram_stopped');
    await restarted('https://seller.example.com/deal', { lane: 'public' });
    expect(request).toHaveBeenCalledTimes(2);
    expect(readFileSync(join(f.dir, 'metrics-hourly.jsonl'), 'utf8').match(/"type":"instagram_stop"/g)).toHaveLength(1);
    now = kstMidnight(now);
    request.mockImplementationOnce(async url => body(url));
    expect((await restarted('https://www.instagram.com/p/def', { lane: 'instagram' })).status).toBe(200);
    expect(request).toHaveBeenCalledTimes(3);
  } finally { f.close(); }
});

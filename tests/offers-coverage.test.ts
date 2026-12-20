import { expect, test, vi } from 'vitest';
import { loadDeepSeekWebConfig } from '../crawler/src/deepseek-web/config';
import { officialLegacySources } from '../crawler/src/deepseek-web/official-sources';
import { priceSourceAuthority } from '../crawler/src/deal-prices/runtime';
import { scopeSnapshot, syncPriceSources } from '../crawler/src/deal-prices/source-sync';
import { productText } from '../crawler/src/deal-prices/verify';
import { loadRegistrySeed } from '../crawler/src/source-registry/seed';
import { SourceRegistryStore } from '../crawler/src/source-registry/store';
import { offerConfig } from '../crawler/src/offers/config';
import type { SiteClient } from '../crawler/src/offers/delivery';
import { catalogSnapshot } from '../crawler/src/offers/evidence';
import { OfferRunner } from '../crawler/src/offers/runner';
import type { OfferTransport } from '../crawler/src/offers/transport';
import { models } from '../seed/models.json';
import { api, migrate } from './helpers/deal-timestamps';
import { memoryD1 } from './helpers/sqlite';
import { temporaryOfferStore } from './helpers/offer-store';
import { checkedAt } from './helpers/verified-deal-prices';
import { verifiedFixture } from './helpers/verified-offer';

test('configured variants bind to catalog identities and distinct official product URLs', () => {
  const config = loadDeepSeekWebConfig();
  const variants = config.official_sources.filter(source => source.enabled).flatMap(source =>
    source.price_variants?.map(variant => ({ source, variant })) ?? []);
  expect(variants.map(({ variant }) => variant.site_model_id)).toEqual(
    ['model-1', 'model-2', 'model-10', 'model-12', 'model-25', 'model-26', 'model-27', 'model-28', 'model-29', 'model-42', 'model-56']);
  for (const { source, variant } of variants) {
    const seed = models[Number(variant.site_model_id?.slice(6)) - 1];
    if (seed) expect(variant.configuration.model).toBe(seed.model);
    if (source.brand !== '하베브릭스') expect(source.url).toBe(seed.source_url);
    expect(source.fields).toContain('official_msrp');
  }
});

test('only registry-approved exact official variants produce scopes', () => {
  const now = Date.parse(checkedAt);
  const f = temporaryOfferStore(() => now);
  try {
    const config = loadDeepSeekWebConfig();
    const registry = new SourceRegistryStore(f.store, officialLegacySources(config, loadRegistrySeed()));
    const authority = priceSourceAuthority(f.store, config, registry);
    expect(authority.scopes()).toEqual([]);
    for (const id of ['official:babybjorn:www.babybjorn.kr', 'official:habebrix:whittlezip.com', 'official:bugaboo:www.bugaboo.com']) {
      const base = registry.get(id)!;
      registry.approveRevision({
        source_id: id, base_revision: base.revision, approved_at: checkedAt, expires_at: '2027-01-01T00:00:00.000Z',
        decided_by: 'fixture-reviewer', evidence: 'fixture official source', entry: {
          ...base, revision: base.revision + 1, reevaluate_at: '2027-01-01T00:00:00.000Z',
          permission: {
            robots: { status: 'allowed', checked_at: checkedAt, evidence: 'fixture robots' },
            terms: { status: 'allowed', checked_at: checkedAt, evidence: 'fixture terms' },
          },
        },
      });
    }
    const approved = authority.scopes();
    expect(approved.map(({ scope }) => scope.variant?.site_model_id))
      .toEqual(['model-10', 'model-12', 'model-25', 'model-26', 'model-27', 'model-28', 'model-29', 'model-42', 'model-56']);
    const mobile = approved.find(({ scope }) => scope.variant?.site_model_id === 'model-56')!;
    expect(authority.approvedScope(mobile.source, mobile.scope.url)).toMatchObject({ revision: 2 });
    expect(authority.approvedScope(mobile.source, mobile.scope.url.replace(/\/74$/, '/48'))).toBeNull();
    expect(mobile.scope.variant?.configuration.bundle).toBe('모빌풀세트');
  } finally { f.close(); }
});

test('official captures quote the selected product and reject sale-only comparisons', () => {
  const config = loadDeepSeekWebConfig();
  const source = (id: string) => config.official_sources.find(item => item.id === id)!.url;
  const mobile = '<main><h2 class="item_name">하베브릭스 신생아 아기 모빌</h2><div class="xans-product-detaildesign">' +
    '<table><tr><th>브랜드</th><td>하베브릭스</td></tr><tr><th>소비자가</th><td>￦200,000</td></tr>' +
    '<tr><th>판매가</th><td>￦147,000</td></tr><tr><th>상품구성</th><td>모빌풀세트</td></tr></table></div></main>';
  expect(productText(mobile, source('habebrix-two-way-mobile'), true)).toBe(
    '[상품] 하베브릭스 신생아 아기 모빌\n상품구성: 모빌풀세트\n소비자가 ₩200,000');
  expect(productText(mobile.replace('소비자가', '회원가'), source('habebrix-two-way-mobile'), true)).toBe('');

  const baby = '<title>베이비뵨 바운서 블리스 | BabyBjörn</title><section><h1>바운서 블리스</h1>' +
    '<form class="space-y-4"><div><p>색상:</p><p>라이트 베이지</p></div><div><p>스타일:</p><p>3D 저지</p></div></form>' +
    '<p class="bb-text-display-h5!">₩310,000</p></section>';
  expect(productText(baby, source('babybjorn-bouncer-bliss'), true)).toBe(
    '[상품] BabyBjörn 바운서 블리스\n옵션: 라이트 베이지 / 3D 저지\n[공식 판매가] ₩310,000');
  expect(productText(baby.replace('</section>', '<del>₩310,000</del></section>'), source('babybjorn-bouncer-bliss'), true)).toBe('');
});

test('empty scope sync fails before a POST and snapshot receipt binds site, revision, digest and count', async () => {
  const endpoint = new URL('https://fixture.example.com/');
  await expect(syncPriceSources('/unread-fixture-state', endpoint, 'fixture-token', [], true)).rejects.toThrow('price_sources_not_ready');
  const { scope } = await verifiedFixture();
  const now = Date.parse(checkedAt);
  const snapshot = await scopeSnapshot([scope], endpoint.origin, now);
  expect(snapshot.receipt).toMatchObject({ site: endpoint.origin, revision: checkedAt, scopes: 1, digest: expect.stringMatching(/^[a-f0-9]{64}$/) });
  expect((await scopeSnapshot([],endpoint.origin,now)).receipt.digest).not.toBe(snapshot.receipt.digest);
});

function approveStokke(registry: SourceRegistryStore, approved_at: string, expires_at: string) {
  const source_id = 'official:stokke:www.stokke.com';
  const base = registry.get(source_id)!;
  registry.approveRevision({
    source_id, base_revision: base.revision, approved_at, expires_at,
    decided_by: 'fixture-reviewer', evidence: 'fixture official source', entry: {
      ...base, revision: base.revision + 1, reevaluate_at: expires_at,
      permission: {
        robots: { status: 'allowed', checked_at: approved_at, evidence: 'fixture robots' },
        terms: { status: 'allowed', checked_at: approved_at, evidence: 'fixture terms' },
      },
    },
  });
}

function catalogStore(clock: () => number) {
  const f = temporaryOfferStore(clock);
  const catalog = catalogSnapshot([
    ...models.slice(0, 3).map((row, index) => ({ ...row, id: 'model-' + (index + 1), name: row.model })),
    { id: 'model-missing', brand: 'Fixture', name: 'No source', category: 'stroller' },
    { id: 'model-variant', brand: 'Stokke', name: 'No variant', category: 'high_chair' },
  ])!;
  f.store.db.prepare('INSERT INTO offer_catalog_snapshot VALUES (1,?,?,?)').run(catalog.revision, JSON.stringify(catalog), clock());
  const transport = vi.fn<OfferTransport>().mockRejectedValue(new Error('catalog_offline'));
  const runner = (site: SiteClient) => new OfferRunner({ ...f, config: offerConfig(), transport, site, origin: 'http://localhost' });
  return { ...f, runner };
}

test('coverage distinguishes policy, source and configuration gaps and fails closed on a bad site receipt', async () => {
  let clock = Date.parse(checkedAt);
  const f = catalogStore(() => clock);
  try {
    const site = vi.fn<SiteClient>().mockResolvedValue({ status: 404, data: null });
    const runner = f.runner(site);
    await runner.tick();
    expect(runner.coverage()).toMatchObject({
      ready_official_variants: [], official_sync_status: 'synced',
      official_coverage_reasons: { 'model-1': 'official_permission_unknown', 'model-2': 'official_permission_unknown',
        'model-missing': 'official_source_unmapped', 'model-variant': 'official_variant_unmapped' },
    });
    expect(site.mock.calls.map(([, method]) => method)).toEqual(['GET']);
    clock += 15 * 60_000;
    site.mockResolvedValue({ status: 200, data: { site: 'http://localhost', digest: 'broken' } });
    await runner.tick();
    expect(runner.coverage()).toMatchObject({ ready_official_variants: [], official_sync_status: 'site_sync_failed',
      official_coverage_reasons: { 'model-1': 'official_site_sync_failed' } });
  } finally { f.close(); }
});

test('expired exact variants renew once through registry approval and site CAS, revocations survive a fresh runner', async () => {
  let clock = Date.parse(checkedAt);
  vi.spyOn(Date, 'now').mockImplementation(() => clock);
  const f = catalogStore(() => clock);
  const { db, close } = memoryD1();
  try {
    await migrate(db);
    const request = api(db);
    const site = vi.fn<SiteClient>(async (path, method, input) => {
      const response = await request(path.replace('/api/v1/', ''), method === 'GET' ? undefined : input);
      return { status: response.status, data: (await response.json<{ data: unknown }>()).data };
    });
    const registry = new SourceRegistryStore(f.store);
    const expiry = clock + 15 * 60_000;
    approveStokke(registry, checkedAt, new Date(expiry).toISOString());
    const runner = f.runner(site);
    await runner.tick();
    expect(runner.coverage().ready_official_variants).toEqual(['model-1', 'model-2']);
    const posts = () => site.mock.calls.filter(([, method]) => method === 'POST').map(([, , body]) => body);
    expect(posts()).toEqual([expect.objectContaining({ expected_revision: null })]);
    clock = expiry;
    expect(runner.coverage()).toMatchObject({ ready_official_variants: [],
      official_coverage_reasons: { 'model-1': 'official_approval_expired' } });
    const renewedAt = new Date(clock).toISOString();
    approveStokke(registry, renewedAt, '2027-01-01T00:00:00.000Z');
    await runner.tick();
    expect(runner.coverage().ready_official_variants).toEqual(['model-1', 'model-2']);
    expect(posts()).toHaveLength(2);
    expect(posts()[1]).toMatchObject({ expected_revision: checkedAt, scopes: [{ revision: 3 }, { revision: 3 }] });

    const scopes = priceSourceAuthority(f.store).scopes().map(({ scope }) => scope);
    const partial = new Date(++clock).toISOString();
    expect((await request('admin/price-sources', { observed_at: partial, revoke_at_revision: renewedAt, scopes: [scopes[1]] })).status).toBe(200);
    clock += 15 * 60_000;
    const restarted = f.runner(site);
    await restarted.tick();
    expect(restarted.coverage()).toMatchObject({ ready_official_variants: ['model-2'],
      official_coverage_reasons: { 'model-1': 'official_site_revoked' } });
    const next = new Date(clock).toISOString();
    expect((await request('admin/price-sources', { observed_at: next, expected_revision: partial, scopes })).status).toBe(409);
    expect((await request('admin/price-sources', { observed_at: next, revoke_at_revision: partial, scopes: [] })).status).toBe(200);
    clock += 15 * 60_000;
    await restarted.tick();
    expect(restarted.coverage()).toMatchObject({ ready_official_variants: [], official_sync_status: 'site_revoked',
      official_coverage_reasons: { 'model-1': 'official_site_revoked', 'model-2': 'official_site_revoked' } });
    expect(posts()).toHaveLength(2);
  } finally { f.close(); close(); }
});

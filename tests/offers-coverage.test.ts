import { expect, test } from 'vitest';
import { loadDeepSeekWebConfig } from '../crawler/src/deepseek-web/config';
import { officialLegacySources } from '../crawler/src/deepseek-web/official-sources';
import { priceSourceAuthority } from '../crawler/src/deal-prices/runtime';
import { scopeSnapshot, syncPriceSources } from '../crawler/src/deal-prices/source-sync';
import { productText } from '../crawler/src/deal-prices/verify';
import { loadRegistrySeed } from '../crawler/src/source-registry/seed';
import { SourceRegistryStore } from '../crawler/src/source-registry/store';
import { models } from '../seed/models.json';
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

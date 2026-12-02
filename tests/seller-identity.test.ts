import { expect, test } from 'vitest';
import { sellerIdentity } from '../shared/seller-identity';
import { offerUrl, sellerHandle } from '../shared/verified-offer';

test.each(['https://department.ssg.com', 'https://www.babyseatmall.net/'])(
  'recognizes the storefront root %s', source => {
    const url = new URL(source);
    expect(sellerIdentity(source)).toEqual({
      platform: 'storefront', identity: url.origin, handle: sellerHandle(url.href), url: url.href,
    });
    expect(offerUrl(source)).toBe(url.href);
  },
);

test.each([
  'https://www.ssg.com/item/dealItemView.ssg?itemId=1000886333521&salestrNo=1002&siteNo=6009',
  'https://www.babyseatmall.net/?act=shop.goods_view&CM=1',
  'https://www.ssg.com/brandShop.ssg?brandId=1',
  'https://www.babyseatmall.net/?id=1',
  'https://www.babyseatmall.net/goods/view',
  'https://department.ssg.com/items/1',
  'https://department.ssg.com/shop/%70roducts/1',
  'https://department.ssg.com/post/1',
  'https://department.ssg.com/#product',
  'http://department.ssg.com/',
  'https://192.0.2.1/',
])('rejects a product, post or invalid seller URL %s', source => {
  expect(sellerIdentity(source)).toBeNull();
});

test('preserves storefront paths and social profile rules', () => {
  expect(sellerIdentity('https://smartstore.naver.com/daiichi/')).toEqual({
    platform: 'storefront', identity: 'https://smartstore.naver.com/daiichi',
    handle: 'daiichi', url: 'https://smartstore.naver.com/daiichi',
  });
  expect(sellerIdentity('https://www.instagram.com/Daiichi/')).toMatchObject({
    platform: 'instagram', handle: 'daiichi', url: 'https://www.instagram.com/daiichi/',
  });
  expect(sellerIdentity('https://www.threads.net/@Daiichi')).toMatchObject({
    platform: 'threads', handle: 'daiichi', url: 'https://www.threads.com/@daiichi',
  });
  for (const source of [
    'https://www.instagram.com/', 'https://www.instagram.com/p/1/', 'https://www.instagram.com/Daiichi/?id=1',
    'https://www.threads.com/', 'https://www.threads.com/@Daiichi/post/1', 'https://www.threads.com/Daiichi',
  ]) expect(sellerIdentity(source)).toBeNull();
});

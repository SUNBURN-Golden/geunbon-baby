import { placeholderSellerSql } from '../../lib/alert-target';
import { all, environment } from '../../lib/db';
import { publicDealIds, sellerHref } from '../../lib/deals';
import { influencerHref, influencers } from '../../lib/influencers';
import { dealUrl, siteOrigin, xml, xmlResponse } from '../../lib/public-xml';

export const dynamic = 'force-dynamic';

function entry(url: string, checked?: string) {
  const lastmod = checked && /^\d{4}-\d{2}-\d{2}$/.test(checked) && Number.isFinite(Date.parse(checked))
    ? `<lastmod>${checked}</lastmod>` : '';
  return `<url><loc>${xml(url)}</loc>${lastmod}</url>`;
}

export async function GET() {
  const db = environment().DB;
  const [deals, models, sellers] = await Promise.all([
    publicDealIds(db),
    all<{ id: string; checked: string }>(db, "SELECT id, checked FROM models WHERE trim(id) <> '' ORDER BY id"),
    all<{ handle: string }>(db, `SELECT s.handle FROM sellers s JOIN canonical_sellers c ON c.id=s.id
      WHERE c.canonical_id=s.id AND trim(s.handle) <> '' AND NOT ${placeholderSellerSql('s.id')} ORDER BY s.handle`),
  ]);
  const paths = ['/deals', '/models', '/calendar', '/sellers', '/influencers', ...influencers.map(account => influencerHref(account.handle))];
  const entries = [
    entry(siteOrigin),
    ...paths.map(path => entry(siteOrigin + path)),
    ...models.map(model => entry(`${siteOrigin}/models/${encodeURIComponent(model.id)}`, model.checked)),
    ...sellers.map(seller => entry(siteOrigin + sellerHref(seller.handle))),
    ...deals.map(deal => entry(dealUrl(deal.id))),
  ];
  return xmlResponse(`<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${entries.join('')}</urlset>`, 'application/xml');
}

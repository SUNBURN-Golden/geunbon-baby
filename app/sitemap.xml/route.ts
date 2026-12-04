import { environment } from '../../lib/db';
import { publicDealIds } from '../../lib/deals';
import { influencerHref, influencers } from '../../lib/influencers';
import { dealUrl, siteOrigin, xml, xmlResponse } from '../../lib/public-xml';

export const dynamic = 'force-dynamic';

export async function GET() {
  const deals = await publicDealIds(environment().DB);
  const paths = ['/deals', '/models', '/calendar', '/sellers', '/influencers', ...influencers.map(account => influencerHref(account.handle))];
  const urls = [siteOrigin, ...paths.map(path => siteOrigin + path), ...deals.map(deal => dealUrl(deal.id))];
  return xmlResponse(`<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${urls.map(url => `<url><loc>${xml(url)}</loc></url>`).join('')}</urlset>`, 'application/xml');
}

import { decodeEntities, parseHtml, selectAll, type El } from '../../lib/external/parse';
import { ParseBudget } from '../../lib/external/parse-budget';
import { filterOfferCapture, officialStorePricePath } from '../../../shared/deal-price-evidence';

const hidden = (node: El) => 'hidden' in node.attrs || node.attrs['aria-hidden'] === 'true' ||
  /(?:^|\s)displaynone(?:\s|$)/.test(node.attrs.class ?? '') ||
  /display\s*:\s*none|visibility\s*:\s*hidden/i.test(node.attrs.style ?? '');
function content(node: El | string): string {
  if (typeof node === 'string') return decodeEntities(node);
  return hidden(node) || /^(?:script|style|template|noscript)$/.test(node.tag) ? '' : node.children.map(content).join(' ');
}
const line = (node: El) => content(node).replace(/\s+/g, ' ').trim();
function unique(values: string[]) {
  const items = [...new Set(values.filter(Boolean))];
  return items.length === 1 ? items[0] : '';
}
const krw = /^(?:[₩￦]\s*[\d,]+|[\d,]+\s*원)$/;
const cafe24 = /^\/product\/[^/]+\/(?:48|74)\/?$/;

function whittle(root: El) {
  const title = unique(selectAll(root, 'h2.item_name').map(line));
  const fields = new Map<string, string[]>();
  for (const row of selectAll(root, '.xans-product-detaildesign tr').filter(node => !hidden(node))) {
    const label = line(selectAll(row, 'th')[0] ?? row);
    const cells = selectAll(row, 'td');
    if (cells.length === 1) fields.set(label, [...fields.get(label) ?? [], line(cells[0])]);
  }
  const brand = unique(fields.get('브랜드') ?? []), regular = unique(fields.get('소비자가') ?? []);
  const bundle = unique(fields.get('상품구성') ?? []);
  return brand && title && krw.test(regular) && bundle
    ? ['[상품] ' + (title.startsWith(brand) ? title : brand + ' ' + title), '상품구성: ' + bundle, '소비자가 ' + regular] : [];
}

function bugaboo(html: string, root: El) {
  // The product header lives inside the storefront form. Only parse its
  // public heading and price block, before the wishlist/order controls.
  const [start] = [...html.matchAll(/<div class="pdp-header__intro pdp-header__grid-item pdp-header__intro--desktop">/g)];
  if (!start) return [];
  const end = html.indexOf('<div class="pdp-header__wishlist', start.index);
  if (end <= start.index || end - start.index > 16_384) return [];
  const group = parseHtml(html.slice(start.index, end), new ParseBudget());
  const title = unique(selectAll(group, 'h1.pdp-header__title').map(line));
  const prices = selectAll(group, '.price__item');
  if (prices.length !== 1 || !selectAll(group, '.price__item--sales').length || selectAll(group, 's,del').length) return [];
  const price = unique(selectAll(prices[0], '.price__value').map(line));
  const tab = unique(selectAll(root, 'title').map(line));
  const suffix = ' | Bugaboo';
  const option = tab.startsWith(title + ' ') && tab.endsWith(suffix)
    ? tab.slice(title.length + 1, -suffix.length) : '';
  return title && option && krw.test(price) ? ['[상품] ' + title, '옵션: ' + option, '[공식 판매가] ' + price] : [];
}

function babyBjorn(html: string, root: El) {
  const prices = selectAll(root, 'p[class]').filter(node => (node.attrs.class ?? '').split(/\s+/).includes('bb-text-display-h5!'));
  if (prices.length !== 1) return [];
  const current = prices[0];
  let section = current.parent;
  while (section && section.tag !== 'section') section = section.parent;
  if (!section || selectAll(section, 's,del').length ||
      selectAll(section, '[class]').some(node => (node.attrs.class ?? '').split(/\s+/).includes('line-through'))) return [];
  const title = unique(selectAll(section, 'h1').map(line));
  const tab = unique(selectAll(root, 'title').map(line));
  const brand = tab.includes('| BabyBjörn') ? 'BabyBjörn' : '';
  const marker = '<form class="space-y-4">';
  const start = html.indexOf(marker);
  const end = html.indexOf('</form>', start + marker.length);
  if (start < 0 || end < start || end - start > 65_536 || html.indexOf(marker, end) >= 0) return [];
  const options = parseHtml(html.slice(start + marker.length, end), new ParseBudget());
  const paragraphs = selectAll(options, 'p');
  const option = (label: string) => unique(paragraphs.filter(node => line(node).replace(/\s*:\s*$/, '') === label && node.parent)
    .flatMap(node => selectAll(node.parent!, 'p').filter(item => item !== node).map(line)));
  const color = option('색상'), fabric = option('스타일'), price = line(current);
  const otherMoney = selectAll(section, 'p,span').filter(node => node !== current && krw.test(line(node)));
  return title && brand && color && fabric && krw.test(price) && !otherMoney.length
    ? ['[상품] ' + brand + ' ' + title, '옵션: ' + color + ' / ' + fabric, '[공식 판매가] ' + price] : [];
}

// Only the primary item and its selected option enter these captures. The
// marker identifies the price displayed by the official storefront itself.
export function officialProductText(html: string, url: string): string | null {
  const target = new URL(url);
  const isWhittle = target.hostname === 'whittlezip.com' && cafe24.test(target.pathname);
  if (!isWhittle && !officialStorePricePath(target)) return null;
  try {
    const root = parseHtml(html, new ParseBudget(undefined, undefined, 32 * 1024));
    const lines = isWhittle ? whittle(root) : target.hostname === 'www.bugaboo.com' ? bugaboo(html, root) : babyBjorn(html, root);
    return filterOfferCapture(lines.join('\n'));
  } catch { return ''; }
}

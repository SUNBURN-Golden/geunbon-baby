import { offerUrl } from '../../../shared/verified-offer';
import type { CollectorStore } from '../store';

// A display placeholder is discovery evidence only. Its key is used to
// associate it with an observed display/1 URL, never to invent a request.
export function sourceIdentity(raw: string) {
  const url = offerUrl(raw);
  if (!url) return null;
  const target = new URL(url);
  const path = target.pathname;
  const numbers = [...target.searchParams].filter(([key]) => /^product_no$/i.test(key)).map(([, value]) => value);
  const decoded = decodeURIComponent(path);
  if (/\/product\/detail\.html$/i.test(decoded) && (numbers.length !== 1 || !/^[1-9]\d*$/.test(numbers[0]))) return null;
  if (!decoded.includes('{$js-href}')) return { url, template: false };
  const item = /^\/product\/(?:[^/]+\/)?([1-9]\d*)\/(?:category\/\d+\/)?display\/([^/]+)$/.exec(path);
  if (!item || decodeURIComponent(item[2]) !== '{$js-href}' || numbers.length > 1 || numbers.some(value => value !== item[1])) return null;
  target.pathname = path.slice(0, -item[2].length) + '1';
  if (decodeURIComponent(target.pathname).includes('{$js-href}')) return null;
  return { url: target.href, template: true };
}

// Discovery order is arbitrary. Only link a template to a real, observed
// frontier row with the same origin, slug, number, category and full query.
export function linkDisplayAliases(store: CollectorStore, canonical: string, template?: string) {
  if (!template && !/\/display\/1(?:\?|$)/.test(canonical)) return;
  const key = 'pending_display:' + canonical;
  const pending = store.db.prepare('SELECT value FROM offer_runtime WHERE key=?').get(key);
  if (!pending && !template) return;
  const paths = new Set<string>(pending ? JSON.parse(String(pending.value)) : []);
  if (template) paths.add(template);
  if (!store.db.prepare('SELECT 1 FROM offer_frontier WHERE url=?').get(canonical)) {
    store.db.prepare('INSERT OR REPLACE INTO offer_runtime(key,value) VALUES (?,?)').run(key, JSON.stringify([...paths]));
    return;
  }
  for (const path of paths) store.db.prepare(`INSERT OR IGNORE INTO offer_discovery_edges(parent,destination,relation,locator,observed_at)
    VALUES (?,?,'display_alias','display',?)`).run(path, canonical, store.now());
  if (pending) store.db.prepare('DELETE FROM offer_runtime WHERE key=?').run(key);
}

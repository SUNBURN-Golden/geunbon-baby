import { claimScheduledSeed, publishSeedSummary } from '../schedule-seeds';
import { randomUUID } from 'node:crypto';
import { offerUrl } from '../../../shared/verified-offer';
import type { CollectorStore } from '../store';
import { matchedPrefix } from '../source-registry/policy';
import { SourceRegistryStore } from '../source-registry/store';
import { decide, parseRobots, robotsAllows, type Robots } from '../../lib/external/robots';
import { ParseBudget } from '../../lib/external/parse-budget';
import { hash } from './evidence';
import { sourceLimits, type OfferConfig } from './config';
import { recordOfferFetchFailure } from './metrics';
import { linkDisplayAliases, sourceIdentity } from './source-identity';
import { sourceLane, isAccessPath, isMomcalendarHost, PUBLIC_AGENT_TOKEN, TransportError, type OfferTransport } from './transport';

export type FrontierJob = { url: string; source: string; category: string; lane: 'public' | 'threads' | 'instagram'; depth: number;
  due_at: number; cursor: number; content_digest: string | null; lease: string };

type SourceInput = {
  destination: string; parent: string; relation: string; locator: string; depth: number; source: string; category: string;
};

export function enqueueSource(store: CollectorStore, config: OfferConfig, input: SourceInput, publicOnly = false) {
  const url = offerUrl(input.destination);
  if (!url || isAccessPath(url) || isMomcalendarHost(new URL(url).hostname)) return;
  const lane = sourceLane(url);
  if (publicOnly && lane !== 'public') return;
  const { max_queue_urls, max_depth } = sourceLimits(config, input.source);
  const edge = store.db.prepare('INSERT OR IGNORE INTO offer_discovery_edges(parent,destination,relation,locator,observed_at) VALUES (?,?,?,?,?)');
  const added = edge.run(input.parent, url, input.relation, input.locator, store.now());
  const identity = sourceIdentity(url);
  if (!identity) return;
  if (identity.template) {
    linkDisplayAliases(store, identity.url, url);
    return;
  }
  if (max_depth !== null && input.depth > max_depth) return;
  const active = max_queue_urls !== null && (store.db.prepare('SELECT count(*) n FROM offer_frontier WHERE source=? AND gone=0')
    .get(input.source) as { n: number }).n >= max_queue_urls;
  // Admission limits defer work durably with the same discovery provenance.
  store.db.prepare(`INSERT INTO offer_frontier(url,source,lane,category,depth,due_at,gone) VALUES (?,?,?,?,?,?,?)
    ON CONFLICT(url) DO UPDATE SET depth=min(offer_frontier.depth,excluded.depth)`)
    .run(url, input.source, lane, input.category, input.depth, store.now(), active ? 2 : 0);
  if (added.changes && input.relation === 'purchase')
    store.db.prepare('UPDATE offer_frontier SET due_at=min(due_at,?) WHERE url=? AND gone=0 AND lease IS NULL').run(store.now(), url);
  linkDisplayAliases(store, url);
  return url;
}
export function enqueuePublicSource(store: CollectorStore, config: OfferConfig, input: SourceInput) {
  return enqueueSource(store, config, input, true);
}

export function retireExcludedSources(store: CollectorStore) {
  store.db.prepare(`UPDATE offer_frontier SET gone=1,lease=NULL,lease_until=0 WHERE gone<>1 AND
    (lane IN ('instagram', 'threads') OR url GLOB 'https://momcalendar.com/*' OR url GLOB 'https://*.momcalendar.com/*'
      OR url GLOB 'https://momcalendar.com./*' OR url GLOB 'https://*.momcalendar.com./*')`).run();
  // Older writers accepted display templates and unnumbered detail pages.
  // Retain their discovery edges, history and URLs without re-fetching them.
  const rows = store.db.prepare(`SELECT url FROM offer_frontier WHERE lane='public' AND gone<>1
    AND (url LIKE '%js-href%' OR url LIKE '%/product/detail.html%') AND lease_until<=?`).all(store.now()) as { url: string }[];
  for (const { url } of rows) {
    const identity = sourceIdentity(url);
    if (identity && !identity.template) continue;
    if (identity) linkDisplayAliases(store, identity.url, url);
    store.db.prepare('UPDATE offer_frontier SET gone=1,lease=NULL,lease_until=0 WHERE url=?').run(url);
  }
}

export function enqueueConfigured(store: CollectorStore, config: OfferConfig, configuredSources: string[] = [], callId?: string) {
  const inputs = [...config.seed_urls, ...configuredSources];
  let seeds = 0;
  const inserted = store.transaction(() => {
    retireExcludedSources(store);
    const size = () => Number(store.db.prepare('SELECT count(*) n FROM offer_frontier').get()!.n);
    const before = size();
    for (const destination of inputs) {
      const url = offerUrl(destination);
      if (!url) continue;
      const admitted = enqueuePublicSource(store, config, { destination: url, parent: '', relation: 'seed', locator: 'seed',
        depth: 0, source: new URL(url).hostname, category: '' });
      if (!admitted) continue;
      seeds++;
      if (callId) store.db.prepare('INSERT OR IGNORE INTO collection_schedule_seeds(call_id,url) VALUES (?,?)').run(callId, admitted);
    }
    return size() - before;
  });
  return { seeds, inputs: inputs.length, inserted, duplicates: seeds - inserted };
}

export const offerCycle = (now: number) => String(Math.floor(now / 3_600_000));

export function reserveDetail(store: CollectorStore, cycle: string, source: string, limit: number | null) {
  return store.db.prepare(`INSERT INTO offer_work_counters(cycle,source,details) SELECT ?,?,1 WHERE ? IS NULL OR ?>0
    ON CONFLICT(cycle,source) DO UPDATE SET details=details+1 WHERE ? IS NULL OR details<?`)
    .run(cycle, source, limit, limit, limit, limit).changes === 1;
}

export function sellerScheduleKey(url: string) {
  return /^https:\/\/(?:link\.inpock\.co\.kr|inpk\.link)\//.test(url) ? 'seller-schedule:v1:' + hash(url) : null;
}

export function claimSource(store: CollectorStore, lane: 'web' | 'instagram', config: OfferConfig, cycle = offerCycle(store.now())) {
  let scheduled: ReturnType<typeof claimScheduledSeed>;
  const claimed = store.transaction(() => {
    const now = store.now(), token = randomUUID();
    const job = store.db.prepare(`WITH due AS (
        SELECT f.url FROM offer_frontier f WHERE f.lane=? AND f.gone=0
          AND f.due_at<=? AND f.lease_until<=?
          AND NOT EXISTS (SELECT 1 FROM offer_network_stops n
            WHERE n.host=rtrim(substr(f.url,9,instr(substr(f.url,9),'/')-1),'.')
              AND (n.until IS NULL OR n.until>?))
          AND coalesce((SELECT pages FROM offer_work_counters w WHERE w.cycle=? AND w.source=f.source),0) <
          coalesce(CASE WHEN EXISTS (SELECT 1 FROM json_each(?) s, json_each(s.value) field
            WHERE s.key=f.source AND field.key='max_pages')
            THEN (SELECT json_extract(s.value,'$.max_pages') FROM json_each(?) s WHERE s.key=f.source)
            ELSE ? END,9007199254740991)
        ORDER BY EXISTS (SELECT 1 FROM offer_discovery_edges e WHERE e.destination=f.url AND e.relation='purchase'
            AND (f.last_claimed IS NULL OR e.observed_at>f.last_claimed)) DESC,
          coalesce((SELECT max(last_claimed) FROM offer_frontier x WHERE x.source=f.source AND x.category=f.category),0),
          coalesce(f.last_claimed,0),f.due_at,f.url LIMIT 1
      )
      UPDATE offer_frontier SET lease=?,lease_until=?,last_claimed=? WHERE url IN (SELECT url FROM due) RETURNING *`)
      .get(lane === 'web' ? 'public' : 'instagram', now, now, now, cycle, JSON.stringify(config.source_limits), JSON.stringify(config.source_limits),
        config.limits.max_pages, token, now + 180_000, now) as FrontierJob | undefined;
    if (job) store.db.prepare(`INSERT INTO offer_work_counters(cycle,source,pages) VALUES (?,?,1)
      ON CONFLICT(cycle,source) DO UPDATE SET pages=pages+1`).run(cycle, job.source);
    // Invalidate even if the worker dies before reading or finishing this claim.
    const key = job && sellerScheduleKey(job.url);
    if (key) store.db.prepare('INSERT OR REPLACE INTO offer_runtime(key,value) VALUES (?,?)')
      .run(key, JSON.stringify({ version: 1, available: false, attemptedAtMs: now }));
    if (job) scheduled = claimScheduledSeed(store, job.url, job.lease);
    return job;
  });
  if (scheduled) publishSeedSummary(store, scheduled);
  return claimed;
}
export function finishSource(store: CollectorStore, job: FrontierJob, input: { delay: number; cursor?: number; digest?: string; gone?: boolean }) {
  return store.db.prepare(`UPDATE offer_frontier SET lease=NULL,lease_until=0,due_at=?,cursor=?,content_digest=?,gone=? WHERE url=? AND lease=?`)
    .run(store.now() + input.delay, input.cursor ?? 0, input.digest ?? job.content_digest, input.gone ? 1 : 0, job.url, job.lease).changes === 1;
}
export function activateDeferred(store: CollectorStore, config: OfferConfig) {
  store.transaction(() => {
    const rows = store.db.prepare("SELECT url,source FROM offer_frontier WHERE gone=2 AND lane='public' ORDER BY due_at,url LIMIT 100")
      .all() as Pick<FrontierJob, 'url' | 'source'>[];
    for (const row of rows) {
      const limit = sourceLimits(config, row.source).max_queue_urls;
      const active = (store.db.prepare('SELECT count(*) n FROM offer_frontier WHERE source=? AND gone=0').get(row.source) as { n: number }).n;
      if (limit === null || active < limit) store.db.prepare('UPDATE offer_frontier SET gone=0 WHERE url=?').run(row.url);
    }
  });
}

const ROBOTS_REFRESH_MS = 15 * 60_000;

// Discovery evidence is not permission to visit a destination. Old frontier
// entries can outlive the approval that queued them, so check at request time.
export function deferredSource(store: CollectorStore, url: string) {
  const row = store.db.prepare("SELECT id FROM source_candidates WHERE profile_id='agamajung' AND canonical_url=?")
    .get(url) as { id: string } | undefined;
  return !!row && !!store.db.prepare(`SELECT 1 FROM source_candidate_evidence e JOIN source_discovery_paths p ON p.evidence_id=e.id
    WHERE e.candidate_id=? AND p.deferred_reason='approval_required' LIMIT 1`).get(row.id);
}

export function registryAllows(store: CollectorStore, target: URL, approvalRequired: boolean) {
  const registry = new SourceRegistryStore(store, store.settings.sources);
  const entries = registry.list().filter(entry => matchedPrefix(entry, target));
  if (entries.some(entry => entry.status === 'excluded' ||
      [entry.permission.terms, entry.permission.robots].some(check => check.status === 'disallowed'))) return false;
  return !approvalRequired || entries.some(entry => entry.kind === 'group_buy' &&
    registry.decide(entry.source_id, target.href, []).allowed);
}

export function publicTargetAllowed(config: OfferConfig, target: URL) {
  return !isMomcalendarHost(target.hostname) && decide(target, target.origin).allowed &&
    sourceLimits(config, target.hostname).max_pages !== 0;
}

export function publicReader(store: CollectorStore, config: OfferConfig, transport: OfferTransport) {
  const robots = new Map<string, { rules: Robots; expires: number }>();
  const robotsFailure = (host: string, code: 'robots_denied' | 'robots_unavailable') => {
    // Transport failures already have their own counters. These decisions
    // happen after transport, including on secondary and retail reads.
    recordOfferFetchFailure(store, host, code);
    return new TransportError(code);
  };
  const rulesFor = async (origin: string, signal?: AbortSignal) => {
    const entry = robots.get(origin);
    if (entry && store.now() < entry.expires) return entry.rules;
    const path = new URL('/robots.txt', origin).href;
    const response = await transport(path, { lane: 'public', signal }).catch(error => {
      if (signal?.aborted || error instanceof TransportError && ['access_restricted', 'login_required',
        'source_backoff', 'source_blocked', 'emergency_stop', 'request_cancelled'].includes(error.code)) throw error;
      throw new TransportError('robots_unavailable');
    });
    // A redirect or an HTML error page cannot establish permission.
    if (response.finalUrl !== path || ![200, 404, 410].includes(response.status) ||
        response.status === 200 && (/^\s*</.test(response.body) || /html/i.test(response.headers['content-type'] ?? '')))
      throw robotsFailure(new URL(origin).hostname, 'robots_unavailable');
    const rules = parseRobots(response.status === 200 ? response.body : '', PUBLIC_AGENT_TOKEN);
    robots.set(origin, { rules, expires: store.now() + ROBOTS_REFRESH_MS });
    return rules;
  };
  const { maxBytes } = new ParseBudget();
  return async ({ url, lane }: Pick<FrontierJob, 'url' | 'lane'>, signal?: AbortSignal, allow: (url: string) => boolean = () => true) => {
    if (lane !== 'public') throw new TransportError('wrong_reader');
    const visited = new Set<string>();
    let approvalRequired = false;
    for (let hop = 0; hop < 8; hop++) {
      const identity = sourceIdentity(url);
      const safe = identity && !identity.template ? identity.url : null;
      if (!safe || !allow(safe) || isAccessPath(safe)) throw new TransportError('unsafe_redirect');
      const reader = sourceLane(safe);
      if (reader !== lane) return { dispatch: safe } as const;
      const target = new URL(safe);
      if (!publicTargetAllowed(config, target)) throw new TransportError('source_blocked');
      approvalRequired ||= deferredSource(store, safe);
      if (!registryAllows(store, target, approvalRequired)) throw new TransportError('source_blocked');
      // Some storefronts redirect the canonical path to a directory URL.
      // Keep the slash on the wire and preserve the same frontier identity.
      if (target.pathname !== '/' && url === target.origin + target.pathname + '/' + target.search) target.pathname += '/';
      const pageUrl = target.href;
      if (visited.has(pageUrl)) throw new TransportError('unsafe_redirect');
      visited.add(pageUrl);
      const press = config.press[target.hostname];
      const key = `press:${target.hostname}`;
      if (press) {
        const last = store.db.prepare('SELECT value FROM offer_runtime WHERE key=?').get(key) as { value: string } | undefined;
        if (last && Number(last.value) + press.interval_ms > store.now()) throw new TransportError('press_interval', Number(last.value) + press.interval_ms);
      }
      const rules = await rulesFor(target.origin, signal);
      if (!robotsAllows(rules, target.pathname + target.search)) throw robotsFailure(target.hostname, 'robots_denied');
      signal?.throwIfAborted();
      if (!allow(safe)) throw new TransportError('unsafe_redirect');
      if (!registryAllows(store, target, approvalRequired)) throw new TransportError('source_blocked');
      if (press) store.db.prepare('INSERT INTO offer_runtime(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, String(store.now()));
      const response = await transport(pageUrl, { lane: reader, signal, maxBytes });
      if (response.status < 300 || response.status >= 400) return { response: { ...response, finalUrl: safe }, pageUrl } as const;
      if (!response.headers.location) throw new TransportError('unsafe_redirect');
      url = new URL(response.headers.location, pageUrl).href;
    }
    throw new TransportError('redirect_limit');
  };
}

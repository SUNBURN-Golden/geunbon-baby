import { randomUUID } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { Page } from 'playwright';
import { filterText } from '../../../shared/privacy-rules';
import { loadCrawlerEnv } from '../../managed-env.mjs';
import { HaltError } from '../../lib/browser';
import { loadConfig } from '../../lib/config';
import { kstDate } from '../../lib/kst';
import { loadGeunbonCatalog } from '../deepseek-web/catalog';
import { stateDir } from '../deepseek-web/config';
import { openRuntimeCollectorStore } from '../deepseek-web/runtime-store';
import { submitInstagramResearch } from '../offers/instagram-research';
import { socialEvidence } from '../offers/social';
import { instagramStopped, lockHost, stopInstagram } from '../offers/transport';
import { chromiumProxy, openResearchBrowser, readResearchPost, readResearchProfile, ResearchError, researchUser, tagPosts } from './browser';
import { captureLoginDiagnostics } from './diagnostics';
import { counters, DailyBudget, exclusiveJsonl, outputFile, recordHalt, reportSummary, writeJson, type Caps, type RunReport } from './local';
import { parseRoster, priorityHashtags, readCaptionOffer, retierAccount } from './parse';
import { readBioPage } from './public-page';

const crawlerDir = resolve(import.meta.dirname, '../..');
const usage = 'Usage: node crawler/ig-research.mjs hashtags|profiles|retier --file <path> [--dry-run] [--limit N] [--write]\n' +
  '       node crawler/ig-research.mjs report [--limit N]';
const defaults: Caps = { hashtags: 14, posts: 12, profiles: 60, bio_pages: 30 };
const capKeys = { hashtags: 'AGAMAJUNG_IG_DAILY_HASHTAGS', posts: 'AGAMAJUNG_IG_POSTS_PER_HASHTAG',
  profiles: 'AGAMAJUNG_IG_DAILY_PROFILES', bio_pages: 'AGAMAJUNG_IG_DAILY_BIO_PAGES' } as const;

const readCount = (raw: string, code: string) => {
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value)) throw new ResearchError(code);
  return value;
};
function caps(): Caps {
  return Object.fromEntries(Object.entries(capKeys).map(([key, env]) =>
    [key, process.env[env] === undefined ? defaults[key as keyof Caps] : readCount(process.env[env], 'invalid_daily_cap')])) as Caps;
}

export function parseArgs(argv: string[]) {
  const [command, ...flags] = argv;
  if (command !== 'hashtags' && command !== 'profiles' && command !== 'retier' && command !== 'report') throw new ResearchError('usage');
  let dry = false, overwrite = false, file: string | undefined, limit = Infinity;
  const seen = new Set<string>();
  for (let i = 0; i < flags.length; i++) {
    const flag = flags[i];
    if (seen.has(flag)) throw new ResearchError('usage');
    seen.add(flag);
    if (flag === '--dry-run') dry = true;
    else if (flag === '--write' && (command === 'profiles' || command === 'retier')) overwrite = true;
    else if (flag === '--limit' && flags[i + 1]) limit = readCount(flags[++i], 'invalid_limit');
    else if (flag === '--file' && command !== 'report' && flags[i + 1] && !flags[i + 1].startsWith('--')) file = flags[++i];
    else throw new ResearchError('usage');
  }
  if (command !== 'report' && !file) throw new ResearchError('usage');
  return { command, dry, overwrite, file, limit } as const;
}

const rawDirectory = () => resolve(process.env.COLLECTOR_RAW_DIR || join(crawlerDir, '.cache', 'ig'));
const handleOf = (account: { handle: string }) => account.handle.trim().replace(/^@/, '').toLowerCase();

export async function main(argv: string[]) {
  try {
    if (!argv.length || argv[0] === '--help' || argv[0] === '-h') { console.log(usage); return; }
    const options = parseArgs(argv);
    const { command, dry, overwrite, limit } = options;
    if (command === 'report') {
      // Report and retier remain usable on hosts without Instagram credentials.
      try { loadCrawlerEnv(); } catch { /* Use the local report directory. */ }
      console.log(JSON.stringify(await reportSummary(rawDirectory(), limit), null, 2));
      return;
    }
    const file = options.file!;
    const input = await readFile(file, 'utf8');
    const roster = command === 'hashtags' ? null : parseRoster(JSON.parse(input));
    const tags = command === 'hashtags' ? priorityHashtags(input) : [];
    if (command === 'hashtags' && !tags.length) throw new ResearchError('priority_hashtags_not_found');
    const id = new Date().toISOString().replace(/[:.]/g, '-') + '-' + randomUUID().slice(0, 8);
    if (command === 'retier') {
      const source = roster!;
      const accounts = source.accounts.map((account, index) => index < limit ? retierAccount(account) : account);
      if (!dry) await writeJson(outputFile(file, 'retiered', id, overwrite), source.wrap(accounts), overwrite);
      console.log(JSON.stringify({ command, dry_run: dry, accounts: Math.min(accounts.length, limit),
        changed: accounts.filter((account, index) => account.tier !== source.accounts[index].tier).length }));
      return;
    }
    // A dry-run performs only local parsing and never opens a browser or store.
    if (dry) {
      researchUser(process.env.AGAMAJUNG_IG_USER);
      const configured = caps();
      const selected = command === 'hashtags' ? Math.min(tags.length, limit, configured.hashtags) :
        Math.min(roster!.accounts.length, limit, configured.profiles);
      console.log(JSON.stringify({ command, dry_run: true, selected }));
      return;
    }
    researchUser(process.env.AGAMAJUNG_IG_USER);
    try { loadCrawlerEnv(undefined, { requireCollectorDb: command === 'hashtags' }); }
    catch (error) { throw new ResearchError(error instanceof Error && error.message === 'collector_db_required' ? 'collector_db_required' : 'crawler_env_unavailable'); }

    const dir = rawDirectory();
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const report: RunReport = { command, started_at: new Date().toISOString(), completed_at: null, status: 'complete', counts: { ...counters } };
    const count = report.counts;
    const output = roster ? outputFile(file, 'ig-crawl', id, overwrite) : null;
    let resource: { page: Page; close: () => Promise<void>; username: string } | undefined;
    let egressIp: string | undefined;
    let store: ReturnType<typeof openRuntimeCollectorStore> | undefined;
    let release: Awaited<ReturnType<typeof lockHost>> | undefined;
    let jsonl: Awaited<ReturnType<typeof exclusiveJsonl>> | undefined;
    const accounts = roster?.accounts.slice();
    try {
      const username = researchUser(process.env.AGAMAJUNG_IG_USER);
      const proxy = chromiumProxy(process.env.AGAMAJUNG_PROXY);
      const configured = caps();
      const hostLocks = join(stateDir(), 'host-locks');
      const budget = new DailyBudget(join(hostLocks, 'instagram-research-daily.json'), configured);
      const chosenTags = tags.slice(0, limit);
      const selectedProfiles = accounts?.slice(0, limit) ?? [];
      if ((command === 'hashtags' && chosenTags.length && configured.hashtags && configured.posts) ||
          (command === 'profiles' && selectedProfiles.length && configured.profiles)) {
        try { release = await lockHost(hostLocks, 'instagram-session-owner', AbortSignal.timeout(15_000)); }
        catch { throw new ResearchError('instagram_session_busy'); }
        if (command === 'hashtags' || process.env.COLLECTOR_DB) store = openRuntimeCollectorStore();
        if (store && instagramStopped(store)) throw new HaltError('blocked', 'instagram_stopped');
        const { settings } = await loadConfig(crawlerDir);
        const active = await openResearchBrowser(crawlerDir, settings, username, proxy, (page, close) => { resource = { page, close, username }; },
          ip => { egressIp = ip; });
        const profiles = new Map<string, Awaited<ReturnType<typeof readResearchProfile>>>();
        const getProfile = async (handle: string) => {
          if (profiles.has(handle)) return profiles.get(handle) ?? null;
          if (!await budget.reserve('profiles')) return null;
          count.profiles++;
          const result = await readResearchProfile(active, handle);
          profiles.set(handle, result);
          if (result) count.profiles_read++;
          return result;
        };

        if (command === 'hashtags') {
          const catalog = loadGeunbonCatalog();
          jsonl = await exclusiveJsonl(join(dir, 'hashtags-' + id + '.jsonl'));
          const posts = new Set<string>();
          for (const tag of chosenTags) {
            const remaining = await budget.postsRemaining(tag);
            if (!remaining) continue;
            if (!await budget.reserve('hashtags')) break;
            count.hashtags++;
            for (const url of await tagPosts(active, tag, remaining)) {
              if (!await budget.reserve('posts', tag)) break;
              if (posts.has(url)) continue;
              posts.add(url);
              count.posts++;
              const result = await readResearchPost(active, url);
              if (!result) continue;
              count.posts_read++;
              const capturedAt = new Date().toISOString();
              const caption = socialEvidence(result.caption);
              const excerpt = Array.from(caption).slice(0, 300).join('');
              const candidate = readCaptionOffer(result.caption, result.timestamp, catalog);
              if (candidate && !candidate.purchase_link) candidate.purchase_link = (await getProfile(result.owner))?.links[0] ?? null;
              const source = { source_type: 'instagram_post' as const, seller_handle: result.owner,
                published_at: result.timestamp, caption_excerpt: excerpt };
              await jsonl.writeFile(JSON.stringify({ ...source, source_url: url, hashtag: tag,
                captured_at: capturedAt, caption, offer: candidate }) + '\n');
              if (!candidate || !excerpt || !store) continue;
              count.candidates++;
              if (!candidate.gonggu_price || !candidate.regular_price || !candidate.ends_at) count.incomplete_candidates++;
              submitInstagramResearch(store, url, caption, capturedAt, { ...candidate, ...source });
              count.submitted++;
            }
          }
        } else if (accounts) {
          const businesses = new Map<string, Awaited<ReturnType<typeof readBioPage>>>();
          for (let index = 0; index < selectedProfiles.length; index++) {
            const account = accounts[index];
            const profile = await getProfile(handleOf(account));
            if (!profile) continue;
            const link = profile.links[0] ?? null;
            accounts[index] = { ...account, ig_crawl_followers: profile.followers,
              ig_crawl_date: kstDate(Date.now()), ig_crawl_bio: profile.bio === null ? null : filterText(profile.bio, 2000),
              bio_link: link, bio_links: profile.links };
            if (link !== account.bio_link) delete accounts[index].business;
            if (!link) continue;
            let business = businesses.get(link);
            if (!business && await budget.reserve('bio_pages')) {
              count.bio_pages++;
              business = await active.withPublicRead(() => readBioPage(link, proxy));
              businesses.set(link, business);
              if (business.verification_status === 'blocked') count.bio_blocked++;
              if (business.verification_status === 'confirmed') count.business_confirmed++;
              if (business.verification_status === 'platform_footer_only') count.platform_footer_only++;
            }
            if (business) accounts[index].business = business;
          }
        }
      }
    } catch (error) {
      if (error instanceof HaltError) {
        recordHalt(report, error, resource?.page.url());
        process.exitCode = 75;
        if (error.reason === 'login' && resource) {
          const paths = await captureLoginDiagnostics(join(dir, 'login-halt-' + id), resource.page, resource.username, error.url).catch(() => []);
          for (const path of paths) console.log(path);
        }
        if (store && error.detail !== 'instagram_stopped') {
          const stopCode = error.detail === 'rate_limited' ? 'rate_limited' : error.detail === 'two_factor' ? 'two_factor' :
            error.reason === 'challenge' ? 'checkpoint' : 'identity';
          stopInstagram(store, stateDir(), stopCode);
        }
      } else {
        report.status = 'failed';
        report.error = error instanceof ResearchError ? error.code : 'ig_research_failed';
        process.exitCode = 1;
      }
    } finally {
      try {
        try {
          try { await resource?.close(); }
          finally { await jsonl?.close(); }
        } finally {
          try { store?.close(); }
          finally { await release?.(); }
        }
      } catch {
        if (report.status === 'complete') report.status = 'failed';
        report.error ??= 'run_cleanup_failed';
        process.exitCode ||= 1;
      }
      try {
        if (accounts && roster && output && (report.status === 'complete' || count.profiles_read > 0)) {
          await writeJson(output, roster.wrap(accounts), overwrite);
        }
      } catch {
        if (report.status === 'complete') report.status = 'failed';
        report.error = 'profile_output_failed';
        process.exitCode ||= 1;
      } finally {
        report.completed_at = new Date().toISOString();
        const reportPath = join(dir, 'report-' + id + '.json');
        await writeJson(reportPath, report);
        if (report.halt?.reason === 'login') console.log(reportPath);
        else {
          if (egressIp) console.log(JSON.stringify({ event: 'proxy_egress', ip: egressIp }));
          console.log(JSON.stringify(report));
        }
      }
    }
  } catch (error) {
    const code = error instanceof ResearchError ? error.code : 'ig_research_failed';
    console.error(code === 'usage' ? usage : code);
    process.exitCode ||= 1;
  }
}

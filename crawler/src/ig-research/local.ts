import { randomUUID } from 'node:crypto';
import { open, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { kstDate } from '../../lib/kst';
import type { HaltError } from '../../lib/browser';
import { safeHaltLocation } from '../../lib/halt';

export async function writeJson(path: string, value: unknown, replace = false) {
  const text = JSON.stringify(value, null, 2) + '\n';
  if (!replace) {
    await writeFile(path, text, { mode: 0o600, flag: 'wx' });
    return;
  }
  const temporary = join(dirname(path), '.ig-' + randomUUID() + '.tmp');
  try {
    await writeFile(temporary, text, { mode: 0o600, flag: 'wx' });
    await rename(temporary, path);
  } finally { await rm(temporary, { force: true }); }
}

export const counters = {
  hashtags: 0, posts: 0, posts_read: 0, candidates: 0, incomplete_candidates: 0, submitted: 0,
  profiles: 0, profiles_read: 0, bio_pages: 0, bio_blocked: 0, business_confirmed: 0, platform_footer_only: 0,
};
export type RunReport = {
  command: 'hashtags' | 'profiles'; started_at: string; completed_at: string | null;
  counts: typeof counters; status: 'complete' | 'halted' | 'failed';
  halt?: { reason: string; detail?: string; url: string | null }; error?: string;
};
export function recordHalt(report: RunReport, error: HaltError, fallback?: string) {
  report.status = 'halted';
  report.halt = {
    reason: error.reason === 'login' ? 'login' : error.detail ?? error.reason,
    detail: error.detail,
    url: safeHaltLocation(error.url ?? fallback),
  };
}
export async function reportSummary(dir: string, limit: number) {
  const files = await readdir(dir).catch(error => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  const reports = files.filter(file => /^report-[\dTZ-]+-[a-f0-9]{8}\.json$/.test(file)).sort().reverse().slice(0, limit);
  const summary = { runs: 0, complete: 0, halted: 0, failed: 0, counts: { ...counters } };
  for (const file of reports) {
    const data = JSON.parse(await readFile(join(dir, file), 'utf8')) as RunReport;
    summary.runs++;
    summary[data.status]++;
    for (const key of Object.keys(counters) as (keyof typeof counters)[]) summary.counts[key] += data.counts[key] ?? 0;
  }
  return summary;
}

export function exclusiveJsonl(path: string) {
  return open(path, 'wx', 0o600);
}

export function outputFile(file: string, suffix: string, id: string, overwrite: boolean) {
  return overwrite ? resolve(file) : resolve(file.replace(/\.json$/i, '') + '.' + suffix + '.' + id + '.json');
}

export type Caps = { hashtags: number; posts: number; profiles: number; bio_pages: number };
type DailyCounts = Omit<Caps, 'posts'> & { day: string; posts: Record<string, number> };

export class DailyBudget {
  constructor(private path: string, readonly caps: Caps, private now = Date.now) {}

  private async read() {
    const day = kstDate(this.now());
    const empty: DailyCounts = { day, hashtags: 0, profiles: 0, bio_pages: 0, posts: {} };
    try {
      const counts = JSON.parse(await readFile(this.path, 'utf8')) as DailyCounts;
      if (counts.day !== day) return empty;
      if (![counts.hashtags, counts.profiles, counts.bio_pages, ...Object.values(counts.posts)]
        .every(count => Number.isSafeInteger(count) && count >= 0)) throw new Error('invalid_research_daily_budget');
      return counts;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return empty;
      throw error;
    }
  }

  async postsRemaining(tag: string) {
    const counts = await this.read();
    return Math.max(0, this.caps.posts - (Object.hasOwn(counts.posts, tag) ? counts.posts[tag] : 0));
  }

  async reserve(kind: 'hashtags' | 'profiles' | 'bio_pages' | 'posts', tag = '') {
    const counts = await this.read();
    if (kind === 'posts') {
      const used = Object.hasOwn(counts.posts, tag) ? counts.posts[tag] : 0;
      if (used >= this.caps.posts) return false;
      counts.posts = { ...counts.posts, [tag]: used + 1 };
    } else {
      if (counts[kind] >= this.caps[kind]) return false;
      counts[kind]++;
    }
    await writeJson(this.path, counts, true);
    return true;
  }
}

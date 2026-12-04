import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { cleanInfluencerText } from '../shared/influencer-copy.mjs';

const output = new URL('../data/influencer-tiers.json', import.meta.url);
const accountKeys = [
  'handle', 'display_name', 'tier', 'followers', 'followers_label', 'follower_source',
  'follower_date', 'categories', 'gonggu_verified', 'public_description',
];
const tierKeys = ['tier', 'key', 'label'];
const sourceNames = ['Adit Lens', '공구팡팡', '맘캘린더', '모아공구', '흥플', 'Instagram'];
const handlePattern = /^[a-z0-9._]{1,30}$/u;
const numberFormat = new Intl.NumberFormat('ko-KR');
const tenThousands = new Intl.NumberFormat('ko-KR', {
  minimumFractionDigits: 1,
  maximumFractionDigits: 1,
});

function checkedDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/u.test(value)) return null;
  const date = new Date(value);
  return Number.isFinite(+date) && date.toISOString().slice(0, 10) === value ? value : null;
}

function followerLabel(count) {
  if (count === null) return '수치 미확인';
  return count >= 10_000
    ? `약 ${tenThousands.format(count / 10_000)}만`
    : `약 ${numberFormat.format(count)}명`;
}

function privateNames(value) {
  if (!value || typeof value !== 'object') return [];
  return Object.entries(value).flatMap(([key, child]) => {
    if (/company.?name|representative|legal.?name|business.*(?:name|no|number)|사업자|대표자|상호|회사명/iu.test(key)
      && typeof child === 'string') return [child.trim().toLowerCase()].filter(Boolean);
    return privateNames(child);
  });
}

export function assertPublicInfluencers(data, names = []) {
  function checkKeys(record, keys) {
    if (Object.keys(record).length !== keys.length || keys.some(key => !Object.hasOwn(record, key))) {
      throw new Error('Unexpected fields in public influencer data');
    }
  }

  function checkText(value) {
    if (typeof value !== 'string' || cleanInfluencerText(value) !== value
      || names.some(name => value.toLowerCase().includes(name))) {
      throw new Error('Unsafe text in public influencer data');
    }
  }

  checkKeys(data, ['tiers', 'accounts']);
  for (const tier of data.tiers) {
    checkKeys(tier, tierKeys);
    checkText(tier.key);
    checkText(tier.label);
  }
  for (const account of data.accounts) {
    checkKeys(account, accountKeys);
    for (const key of ['display_name', 'followers_label', 'follower_source', 'public_description']) checkText(account[key]);
    account.categories.forEach(checkText);
    if (!handlePattern.test(account.handle)
      || !(account.follower_date === null || checkedDate(account.follower_date))
      || !(account.followers === null || Number.isSafeInteger(account.followers) && account.followers >= 0)
      || !Number.isInteger(account.tier)
      || typeof account.gonggu_verified !== 'boolean') {
      throw new Error('Invalid public influencer data');
    }
  }
}

export function buildPublicInfluencers(source) {
  if (!Array.isArray(source.tiers) || !Array.isArray(source.accounts)) {
    throw new Error('The source must contain tiers and accounts arrays');
  }
  const names = [...new Set(source.accounts.flatMap(account => privateNames(account.business)))];
  function clean(value) {
    const text = cleanInfluencerText(value);
    return names.some(name => text.toLowerCase().includes(name)) ? '' : text;
  }

  const tiers = source.tiers.map(({ tier, key, label }) => ({ tier, key: clean(key), label: clean(label) }));
  const tierIds = new Set(tiers.map(({ tier }) => tier));
  const handles = new Set();
  const accounts = source.accounts.map(account => {
    const handle = typeof account.handle === 'string' ? account.handle.trim().toLowerCase().replace(/^@+/u, '') : '';
    if (!handlePattern.test(handle) || handles.has(handle) || !tierIds.has(account.tier)) {
      throw new Error('Invalid or duplicate account handle or tier');
    }
    handles.add(handle);

    const crawlDate = checkedDate(account.ig_crawl_date);
    const crawlCount = account.ig_crawl_followers;
    const useCrawl = Number.isSafeInteger(crawlCount) && crawlCount >= 0 && crawlDate !== null;
    const followers = useCrawl ? crawlCount : account.followers ?? null;
    const followerSource = typeof account.follower_source === 'string' ? account.follower_source : '';
    const hideGonggu = account.tier === 1 && account.gonggu_verified !== true;
    const profileText = value => {
      const text = clean(value);
      return hideGonggu && /공구|공동\s*구매/u.test(text) ? '' : text;
    };

    return {
      handle,
      display_name: profileText(account.display_name),
      tier: account.tier,
      followers,
      followers_label: useCrawl ? followerLabel(followers) : clean(account.followers_label) || followerLabel(followers),
      follower_source: useCrawl ? 'Instagram' : sourceNames.filter(name => followerSource.includes(name)).join(' · ') || '공개 자료',
      follower_date: useCrawl ? crawlDate : checkedDate(account.follower_date),
      categories: [...new Set((account.categories ?? []).map(profileText).filter(Boolean))],
      gonggu_verified: account.gonggu_verified === true,
      public_description: profileText(account.public_description),
    };
  });

  const data = { tiers, accounts };
  assertPublicInfluencers(data, names);
  return data;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const sourcePath = process.argv[2];
    if (!sourcePath) throw new Error('Usage: node scripts/sync-influencers.mjs <source.json>');
    const source = JSON.parse(await readFile(sourcePath, 'utf8'));
    const data = buildPublicInfluencers(source);
    await writeFile(output, JSON.stringify(data, null, 2) + '\n');
    console.log(`Synced ${data.accounts.length} public influencer accounts.`);
  } catch (error) {
    console.error(error instanceof SyntaxError ? 'Invalid source JSON' : error.message);
    process.exitCode = 1;
  }
}

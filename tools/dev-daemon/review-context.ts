import { createHash } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import { lstat, open, readlink } from 'node:fs/promises';
import { resolve, sep } from 'node:path';
import { redactor, utf8Prefix } from './runner';
import type { Execute, Result } from './types';

export const REVIEW_CONTEXT_BYTES = 256 * 1024;
const imageExtensions = ['svg', 'png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'bmp', 'ico', 'tif', 'tiff', 'apng'];
const asset = (path: string) => path.toLowerCase().startsWith('public/img/') && imageExtensions.includes(path.split('.').at(-1)!.toLowerCase());
const omission = '\n[OMITTED: review evidence incomplete. Approval prohibited.]\n';
const sensitive = /(?:^|\/)(?:\.git|\.ssh|\.env(?:\..*)?|\.dev\.vars.*|\.npmrc|\.netrc|\.session|id_(?:rsa|ed25519).*|(?:credentials?|secrets?)(?:\..*)?|.*\.(?:pem|key|p12|pfx))(?:\/|$)/i;
export interface ReviewEvidence { text: string; bytes: number; complete: boolean; omissions: string[] }

export async function safeParents(cwd: string, path: string) {
  const parts = path.split('/');
  if (parts.some(part => !part || part === '.' || part === '..') || !resolve(cwd, path).startsWith(resolve(cwd) + sep)) return false;
  let parent = cwd;
  for (const part of parts.slice(0, -1)) {
    parent = resolve(parent, part);
    try { if (!(await lstat(parent)).isDirectory()) return false; }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') break; throw error; }
  }
  return true;
}

/** NUL-delimited Git records may be cut only at the collection limit. */
function records(result: Result): string[] {
  const text = result.stdout ?? result.answer;
  return text.slice(0, text.lastIndexOf('\0') + 1).split('\0').filter(Boolean);
}

export async function buildReviewEvidence(options: {
  cwd: string; base?: string; execute: Execute; log: (label: string) => string; maxBytes?: number;
  changes?: (paths: string[]) => string;
}): Promise<ReviewEvidence> {
  const maxBytes = options.maxBytes ?? REVIEW_CONTEXT_BYTES;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 256) throw new Error('Review context budget must be at least 256 bytes');
  const git = async (args: string[], label: string, limit = maxBytes): Promise<Result> => {
    const result = await options.execute({ bin: 'git', args, cwd: options.cwd,
      log: options.log(label), stdoutLimitBytes: limit });
    if (result.code !== 0) throw new Error(`${label} failed (exit ${result.code}); see task logs`);
    return result;
  };
  // Exclude assets before asking Git for any patch. No giant SVG patch is ever
  // materialized just to remove it later. Renames deliberately become D + A.
  const changed = await git(['diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--name-status', '-z', options.base ?? 'origin/main', '--'], 'review-changed-files');
  const untracked = await git(['ls-files', '--others', '--exclude-standard', '-z'], 'review-new-files');
  const fields = records(changed);
  const omissions = new Set<string>();
  const incompleteRecords = (result: Result) => {
    const text = result.stdout ?? result.answer;
    return result.stdoutTruncated || (text.length > 0 && !text.endsWith('\0'));
  };
  const unsafe = incompleteRecords(changed) || fields.length % 2 !== 0 || fields.some((path, i) => i % 2 && sensitive.test(path));
  if (unsafe) omissions.add('unsafe or incomplete tracked paths');
  if (incompleteRecords(untracked)) omissions.add('untracked paths truncated');
  const patch = unsafe ? undefined : await git(['diff', '--no-ext-diff', '--no-textconv', '--no-renames', options.base ?? 'origin/main', '--', '.',
    ...imageExtensions.map(ext => `:(exclude,icase,glob)public/img/**/*.${ext}`)], 'review-main-diff',
  Math.max(0, maxBytes - Buffer.byteLength(omission)));
  if (patch?.stdoutTruncated) omissions.add('tracked patch truncated');
  const patchText = patch?.stdout ?? patch?.answer ?? '';
  if (/^Binary files .* differ$/m.test(patchText)) omissions.add('binary patch');
  if (!patchText.trim() && fields.some((path, i) => i % 2 && !asset(path))) omissions.add('missing tracked patch');
  const scrub = redactor();
  let context = '', remaining = maxBytes - Buffer.byteLength(omission);
  const append = (text: string) => {
    const part = utf8Prefix(text, remaining);
    remaining -= Buffer.byteLength(part);
    context += part;
    if (part !== text) omissions.add('byte limit');
  };
  const newPaths = records(untracked);
  if (options.changes) {
    const paths = [...fields.filter((_, i) => i % 2), ...newPaths].filter(path => !sensitive.test(path));
    append(options.changes(paths));
  }
  append('\nTracked diff against origin/main (generated image patches excluded):\n');
  append(patchText);
  append('\nUntracked paths and contents:\n');
  if (!fields.length && !newPaths.length && !patchText.trim()) omissions.add('no changes supplied');
  for (const path of newPaths.filter(path => !asset(path))) {
    append(JSON.stringify(path) + '\n');
    if (remaining <= 0) { omissions.add('byte limit'); break; }
    if (sensitive.test(path) || !await safeParents(options.cwd, path)) {
      omissions.add('unsafe new file'); append('[OMITTED: unsafe path]\n'); continue;
    }
    const full = resolve(options.cwd, path);
    try {
      const info = await lstat(full);
      if (!info.isFile() || info.size > remaining) {
        omissions.add('non-regular or oversized new file'); append('[OMITTED: type or size]\n'); continue;
      }
      const file = await open(full, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const data = Buffer.alloc(info.size + 1);
        if (!(await file.stat()).isFile() || (await file.read(data)).bytesRead !== info.size || data.subarray(0, info.size).includes(0)) {
          omissions.add('binary or changed new file'); continue;
        }
        const text = new TextDecoder('utf8', { fatal: true }).decode(data.subarray(0, info.size));
        const safe = scrub(text);
        if (safe !== text) omissions.add('redacted new file');
        append(safe + '\n');
      } finally { await file.close(); }
    } catch { omissions.add('unreadable new file'); append('[OMITTED: unreadable]\n'); }
  }
  append('\nGenerated image summaries:\n');
  const images = new Map<string, string>();
  for (let index = 0; index + 1 < fields.length; index += 2) {
    if (asset(fields[index + 1])) images.set(fields[index + 1], fields[index]);
  }
  for (const path of newPaths.filter(asset)) images.set(path, 'untracked');
  for (const [path, status] of images) {
    if (remaining <= 0) { omissions.add('byte limit'); break; }
    if (sensitive.test(path) || !await safeParents(options.cwd, path)) { omissions.add('unsafe asset'); continue; }
    const fullPath = resolve(options.cwd, path);
    let info;
    try { info = await lstat(fullPath); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    if (!info) {
      const entry = await git(['ls-tree', '-l', '-z', options.base ?? 'origin/main', '--', `:(literal)${path}`], 'review-deleted-image');
      const header = (entry.stdout ?? entry.answer).split('\t')[0].trim().split(/\s+/);
      if (header.length !== 4 || header[1] !== 'blob') throw new Error('Cannot summarize deleted review asset');
      let lines = 'n/a';
      if (/\.svg$/i.test(path) && header[0] !== '120000') {
        const stats = await git(['diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--numstat', '-z', options.base ?? 'origin/main', '--', `:(literal)${path}`], 'review-deleted-image-lines');
        lines = (stats.stdout ?? stats.answer).split('\t')[1] ?? 'unknown';
      }
      append(`${JSON.stringify(path)} status=D bytes=${header[3]} git-blob=${header[2]} lines=${lines}${header[0] === '120000' ? ' symlink' : ''}\n`);
    } else if (info.isSymbolicLink()) {
      const link = await readlink(fullPath);
      append(`${JSON.stringify(path)} status=${status} symlink=${JSON.stringify(link)} bytes=${Buffer.byteLength(link)} sha256=${createHash('sha256').update(link).digest('hex')} lines=n/a\n`);
    } else if (info.isFile()) {
      const hash = createHash('sha256');
      let bytes = 0, newlines = 0, lastByte = -1;
      for await (const chunk of createReadStream(fullPath)) {
        const data = chunk as Buffer;
        hash.update(data); bytes += data.length;
        if (/\.svg$/i.test(path)) for (const byte of data) if (byte === 10) newlines++;
        if (data.length) lastByte = data[data.length - 1];
      }
      const lines = /\.svg$/i.test(path) ? String(newlines + (bytes > 0 && lastByte !== 10 ? 1 : 0)) : 'n/a';
      append(`${JSON.stringify(path)} status=${status} bytes=${bytes} sha256=${hash.digest('hex')} lines=${lines}\n`);
    } else omissions.add('non-regular asset');
  }
  const text = context + (omissions.size ? omission : '');
  return { text, bytes: Buffer.byteLength(text), complete: !omissions.size, omissions: [...omissions] };
}

export async function buildReviewContext(options: Parameters<typeof buildReviewEvidence>[0]) {
  return (await buildReviewEvidence(options)).text;
}

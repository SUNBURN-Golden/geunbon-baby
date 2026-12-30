import { createHash, randomUUID } from 'node:crypto';
import { lstat, open, readFile, readlink, realpath, unlink } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { oid } from './dependencies';
import { publishSummary, type Queue } from './queue';
import { safeParents } from './review-context';
import { checkTargetPath } from './worktrees';
import type { Execute, Task } from './types';

const hash = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');
function paths(text: string) {
  if (!text) return [];
  if (!text.endsWith('\0') || /\ufffd|\[REDACTED/.test(text)) throw new Error('Incomplete preservation paths');
  return text.slice(0, -1).split('\0');
}

// Read the index without refreshing it. Keep the files, index and registration
// in place, including ignored runtime data. Only names and hashes go in JSON.
export async function preserve(task: Task, queue: Queue, commonDir: string, execute: Execute) {
  const cwd = task.worktree;
  if (task.stage !== 'failed' || !/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/.test(task.id) ||
      cwd !== resolve(queue.root, 'worktrees', task.id) || task.file !== task.id + '.md' ||
      !await checkTargetPath(resolve(queue.root, 'parked'))) throw new Error('Unsafe preservation target');
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_OPTIONAL_LOCKS: '0' };
  const git = async (label: string, ...args: string[]) => {
    const result = await execute({ bin: 'git', args, cwd, env: { ...env },
      log: join(queue.root, 'logs', task.id, 'preserve-' + label + '.log') });
    if (result.code || result.stdoutTruncated) throw new Error('Preservation failed: ' + label);
    return result.stdout ?? result.answer;
  };
  const snapshot = async () => {
    if (!await checkTargetPath(cwd)) {
      if (task.lastStage && task.lastStage !== 'prepare' && task.lastStage !== 'failed' && !task.cleanup) {
        throw new Error('Missing worktree during preservation');
      }
      return { status: 'unavailable', changes: [] };
    }
    const root = (await git('root', 'rev-parse', '--show-toplevel')).trim();
    const common = (await git('common', 'rev-parse', '--path-format=absolute', '--git-common-dir')).trim();
    const branch = (await git('branch', 'branch', '--show-current')).trim();
    const head = (await git('head', 'rev-parse', 'HEAD')).trim();
    const base = task.run?.originalBase ?? task.validatedParent ?? head;
    if (root !== cwd || await realpath(common) !== await realpath(commonDir) ||
        branch !== task.branch || !oid(head) || !oid(base)) throw new Error('Preservation worktree identity mismatch');
    // Even a read-only "git diff" can refresh stat data in the index when
    // timestamps changed but content didn't. Give Git a private copy.
    const admin = (await git('admin', 'rev-parse', '--absolute-git-dir')).trim();
    const source = join(admin, 'index');
    if ((admin !== common && dirname(admin) !== join(common, 'worktrees')) ||
        !await checkTargetPath(admin) || !(await lstat(source)).isFile()) throw new Error('Unsafe preservation index');
    const original = await readFile(source);
    const scratch = join(queue.root, 'parked', randomUUID() + '.index');
    const handle = await open(scratch, 'wx', 0o600);
    try {
      try { await handle.writeFile(original); } finally { await handle.close(); }
      env.GIT_INDEX_FILE = scratch;
      return { status: 'in-place', branch, base, head, indexSha256: hash(original), changes: await inspect(base) };
    } finally {
      delete env.GIT_INDEX_FILE;
      await unlink(scratch);
    }
  };
  const inspect = async (base: string) => {
    const diff = ['--no-ext-diff', '--no-textconv', '--no-renames', '--name-only', '-z'];
    const staged = new Set(paths(await git('index-changes', 'diff', '--cached', ...diff, base, '--')));
    const unstaged = new Set(paths(await git('local-changes', 'diff', ...diff, '--')));
    const untracked = new Set(paths(await git('new', 'ls-files', '--others', '--exclude-standard', '-z')));
    const index = new Map<string, string[]>();
    for (const entry of paths(await git('index', 'ls-files', '--stage', '-z'))) {
      const tab = entry.indexOf('\t');
      const path = entry.slice(tab + 1), blob = entry.slice(0, tab);
      if (tab < 0 || !/^\d{6} (?:[a-f0-9]{40}|[a-f0-9]{64}) [0-3]$/.test(blob)) throw new Error('Invalid preservation index');
      index.set(path, [...index.get(path) ?? [], blob]);
    }
    const changes = [];
    for (const path of [...new Set([...staged, ...unstaged, ...untracked])].sort()) {
      if (!await safeParents(cwd, path)) throw new Error('Unsafe preservation path');
      const flags = { path, staged: staged.has(path), unstaged: unstaged.has(path), untracked: untracked.has(path),
        index: index.get(path) ?? [] };
      const full = join(cwd, path);
      const info = await lstat(full).catch(error => {
        if (error.code !== 'ENOENT' || flags.untracked) throw error;
      });
      if (!info) changes.push({ ...flags, deleted: true });
      else if (info.isFile() || info.isSymbolicLink()) {
        const bytes = info.isFile() ? await readFile(full) : await readlink(full, { encoding: 'buffer' });
        changes.push({ ...flags, mode: info.mode, sha256: hash(bytes) });
      } else throw new Error('Unsupported preservation file type');
    }
    return changes;
  };
  const files = await snapshot();
  const fingerprint = hash(JSON.stringify(files));
  const record = { id: task.id, branch: task.branch, worktree: cwd, title: task.title, stage: task.lastStage ?? task.stage,
    round: task.round, summary: task.summary, pr: task.pr, commit: task.commit, outputs: task.outputs,
    reviewHistory: task.reviewHistory, reviewProgress: task.reviewProgress, run: task.run,
    validatedTree: task.validatedTree, validatedParent: task.validatedParent, fingerprint, ...files };
  const content = queue.scrub(JSON.stringify(record, null, 2)) + '\n';
  if (hash(JSON.stringify(files)) !== hash(JSON.stringify(await snapshot()))) throw new Error('Worktree changed during preservation');
  // Exclusive, fsynced publication and byte comparison also cover a crash
  // between linking this file and saving the terminal checkpoint.
  await publishSummary(join(queue.root, 'parked', task.id + '.json'), content);
  task.parked = files.status;
}

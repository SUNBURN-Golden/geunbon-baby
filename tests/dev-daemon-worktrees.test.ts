import { ticket } from './helpers/daemon-review';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import config from '../tools/dev-daemon/models.json';
import { Daemon } from '../tools/dev-daemon/daemon';
import { atomicWrite, Queue } from '../tools/dev-daemon/queue';
import { ProcessRunner } from '../tools/dev-daemon/runner';
import { cleanupWorktree } from '../tools/dev-daemon/worktrees';
import type { Command, Execute, ModelsConfig, Result, Task } from '../tools/dev-daemon/types';

const run = promisify(execFile);
type Intercept = (command: Command) => Promise<Result | undefined>;
const temps: string[] = [];
const ok = (answer = ''): Result => ({ code: 0, output: answer, answer });
afterEach(async () => { await Promise.all(temps.splice(0).map(path => rm(path, { recursive: true, force: true }))); });

// Only temporary local repositories are used. No remotes, live queue, or model calls.
async function fixture(stage: 'done' | 'failed' = 'done') {
  const root = await mkdtemp(join(tmpdir(), 'daemon-worktrees-')); temps.push(root);
  const repo = join(root, 'repo');
  await mkdir(repo);
  const git = async (args: string[], cwd = repo) => (await run('git', ['-c', 'core.hooksPath=/dev/null',
    '-c', 'commit.gpgSign=false', '-c', 'user.name=Daemon Test', '-c', 'user.email=daemon@example.invalid', ...args],
  { cwd, env: { ...process.env, LC_ALL: 'C', LANG: 'C' } })).stdout;
  await git(['init', '-b', 'main']);
  await writeFile(join(repo, 'tracked.txt'), 'original\n');
  await writeFile(join(repo, '.gitignore'), 'node_modules/\nignored.txt\n');
  await git(['add', '.']);
  await git(['commit', '-m', 'Local test fixture']);
  const commonDir = join(repo, '.git');
  const queue = new Queue(join(root, 'queue'));
  await queue.init();
  const target = join(queue.root, 'worktrees', 'A');
  const sibling = join(queue.root, 'worktrees', 'AB');
  await git(['worktree', 'add', '-b', 'task-A', target]);
  await git(['worktree', 'add', '-b', 'task-AB', sibling]);
  const dirty = async (path: string) => {
    await writeFile(join(path, 'tracked.txt'), 'useful uncommitted edit\n');
    await writeFile(join(path, 'untracked.txt'), 'untracked\n');
    await writeFile(join(path, 'ignored.txt'), 'ignored\n');
    await mkdir(join(path, 'node_modules'), { recursive: true });
    await writeFile(join(path, 'node_modules', 'fixture'), 'dependency\n');
  };
  await dirty(target); await dirty(sibling);
  const task: Task = { id: 'A', file: 'A.md', title: 'Cleanup', body: 'Original task', branch: 'task-A',
    worktree: target, kind: 'task', stage, round: 2, outputs: { build: 'Completed build' }, attempts: 0,
    summary: stage === 'done' ? 'Merged successfully' : 'Validation failed', pr: 'https://example.invalid/pull/1' };
  await atomicWrite(join(queue.root, 'running', task.file), `---\ntitle: Cleanup\nbranch: task-A\n---\n\n${task.body}`);
  await atomicWrite(join(queue.root, 'logs', task.id, 'retained.log'), 'Retained log\n');
  await atomicWrite(join(queue.root, 'audits', 'retained.md'), 'Retained audit\n');
  const state = await queue.load();
  state.active = task; state.mergedPrs = 7; state.auditedThrough = 0;
  await queue.save(state);
  const calls: Command[] = [];
  const runner = new ProcessRunner(10000);
  let intercept: Intercept | undefined;
  const execute: Execute = async command => {
    calls.push(command);
    const intercepted = await intercept?.(command);
    return intercepted ?? runner.execute(command);
  };
  const options = { repo, commonDir, queueRoot: queue.root, task, execute,
    log: (label: string) => join(root, 'cleanup-logs', `${calls.length}-${label}.log`) };
  const daemonOptions = { repo, queue, config: config as ModelsConfig, execute };
  const daemon = new Daemon(daemonOptions); await daemon.init();
  const cleanup = () => cleanupWorktree(options);
  const nested = async () => {
    const path = join(target, 'nested', 'B');
    await mkdir(join(target, 'nested'), { recursive: true });
    await git(['worktree', 'add', '-b', 'task-B', path]);
    await dirty(path);
    return path;
  };
  const destructive = () => calls.filter(command => command.args[0] === 'worktree' &&
    ['remove', 'prune'].includes(command.args[1]));
  return { root, repo, commonDir, queue, target, sibling, task, options, daemon, daemonOptions, calls,
    execute, git, cleanup, nested, dirty, destructive,
    intercept: (handler: Intercept) => { intercept = handler; } };
}

describe('terminal cleanup with real local Git worktrees', () => {
  it.each(['done', 'failed'] as const)('only cleans successful work for %s task A, including dirty and ignored files, and archives after prune', async stage => {
    const f = await fixture(stage);
    await f.daemon.tick();
    expect(f.daemon.state.active).toBeUndefined();
    if (stage === 'failed') {
      expect(f.destructive()).toEqual([]);
      expect(await readFile(join(f.target, 'tracked.txt'), 'utf8')).toContain('useful uncommitted');
      expect(await readFile(join(f.target, 'untracked.txt'), 'utf8')).toBe('untracked\n');
      expect(await readFile(join(f.queue.root, 'failed', 'A.summary.md'), 'utf8')).toContain('Preservation: in-place');
      expect(await f.git(['worktree', 'list'])).toContain(f.target);
      await expect(f.cleanup()).rejects.toThrow('preserved work');
      return;
    }
    await expect(lstat(f.target)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readFile(join(f.sibling, 'tracked.txt'), 'utf8')).toContain('useful uncommitted');
    expect(await readFile(join(f.sibling, 'untracked.txt'), 'utf8')).toBe('untracked\n');
    expect(await readFile(join(f.repo, 'tracked.txt'), 'utf8')).toBe('original\n');
    const list = await f.git(['worktree', 'list', '--porcelain', '-z']);
    expect(list).not.toContain(`worktree ${f.target}\0`);
    expect(list).toContain(`worktree ${f.sibling}\0`);
    expect(await f.git(['show-ref', '--verify', 'refs/heads/task-A'])).toContain('refs/heads/task-A');
    expect(await readFile(join(f.queue.root, stage, 'A.md'), 'utf8')).toBe('---\ntitle: Cleanup\nbranch: task-A\n---\n\nOriginal task');
    expect(await readFile(join(f.queue.root, stage, 'A.summary.md'), 'utf8')).toContain(f.task.summary);
    expect(await readFile(join(f.queue.root, 'logs', 'A', 'retained.log'), 'utf8')).toBe('Retained log\n');
    expect(await readFile(join(f.queue.root, 'audits', 'retained.md'), 'utf8')).toBe('Retained audit\n');
    expect(f.daemon.state.mergedPrs).toBe(7);
    const commands = f.destructive().map(command => command.args);
    expect(commands).toEqual([
      ['worktree', 'prune', '--dry-run', '--verbose', '--expire', 'now'],
      ['worktree', 'remove', '--force', f.target],
      ['worktree', 'prune', '--dry-run', '--verbose', '--expire', 'now'],
      ['worktree', 'prune', '--expire', 'now'],
    ]);
    expect(f.destructive().every(command => command.cwd === f.repo)).toBe(true);
  });

  for (const stage of ['done', 'failed'] as const) {
    it.each(['present', 'locked', 'missing'] as const)(`protects nested B during ${stage} finalization when B is %s`, async condition => {
      const f = await fixture(stage);
      const nested = await f.nested();
      if (condition === 'locked') await f.git(['worktree', 'lock', nested]);
      if (condition === 'missing') await rm(nested, { recursive: true });
      const beforeList = await f.git(['worktree', 'list', '--porcelain', '-z']);
      await f.daemon.tick();
      // A nested repository cannot be hashed as an ordinary untracked file.
      const blocked = stage === 'failed' && condition !== 'missing';
      if (!blocked) {
        const note = await readFile(join(f.queue.root, stage, 'A.summary.md'), 'utf8');
        expect(note).toContain(stage === 'done' ? 'cleanup incomplete' : 'Preservation: in-place');
        if (stage === 'done') expect(note).toContain('another registered worktree');
        expect(note).toContain(f.task.summary);
      }
      for (const daemon of [f.daemon, new Daemon(f.daemonOptions)]) {
        if (daemon !== f.daemon) await daemon.init();
        if (blocked) expect(daemon.state.active?.stage).toBe('failed');
        else expect(daemon.state.active).toBeUndefined();
        expect(f.destructive()).toEqual([]);
        expect(await f.git(['worktree', 'list', '--porcelain', '-z'])).toBe(beforeList);
        expect(await readFile(join(f.target, 'tracked.txt'), 'utf8')).toContain('useful uncommitted');
        expect(await readFile(join(f.target, 'untracked.txt'), 'utf8')).toBe('untracked\n');
        if (condition !== 'missing') expect(await readFile(join(nested, 'untracked.txt'), 'utf8')).toBe('untracked\n');
        expect(daemon.state.mergedPrs).toBe(7);
        expect(await readdir(join(f.queue.root, stage))).toHaveLength(blocked ? 0 : 2);
      }
    });
  }

  it('rechecks the entire registration list immediately before remove', async () => {
    const f = await fixture();
    let lists = 0;
    f.intercept(async command => {
      if (command.args[0] === 'worktree' && command.args[1] === 'list' && ++lists === 2) await f.nested();
      return undefined;
    });
    await f.daemon.tick();
    expect(await readFile(join(f.queue.root, 'done', 'A.summary.md'), 'utf8')).toContain('another registered worktree');
    expect(f.destructive().map(command => command.args[1])).toEqual(['prune']);
    expect(f.destructive()[0].args).toContain('--dry-run');
    expect(f.daemon.state.active).toBeUndefined();
    expect(await readFile(join(f.target, 'untracked.txt'), 'utf8')).toBe('untracked\n');
  });

  it('refuses a locked target without a second force or a filesystem fallback', async () => {
    const f = await fixture('done');
    await f.git(['worktree', 'lock', f.target]);
    await f.daemon.tick();
    expect(f.destructive().filter(command => command.args[1] === 'remove').map(command => command.args))
      .toEqual([['worktree', 'remove', '--force', f.target]]);
    expect(await readFile(join(f.queue.root, 'done', 'A.summary.md'), 'utf8')).toContain('Merged successfully');
    expect(await readFile(join(f.target, 'untracked.txt'), 'utf8')).toBe('untracked\n');
    expect(await readdir(join(f.queue.root, 'done'))).toHaveLength(2);
  });

  it('refuses all deletion when another missing worktree would be pruned', async () => {
    const f = await fixture();
    await rm(f.sibling, { recursive: true });
    const before = await f.git(['worktree', 'list', '--porcelain', '-z']);
    await f.daemon.tick();
    expect(await readFile(join(f.queue.root, 'done', 'A.summary.md'), 'utf8')).toContain('Prune would affect another worktree');
    expect(f.destructive().map(command => command.args)).toEqual([
      ['worktree', 'prune', '--dry-run', '--verbose', '--expire', 'now'],
    ]);
    expect(await f.git(['worktree', 'list', '--porcelain', '-z'])).toBe(before);
    expect(await readFile(join(f.target, 'untracked.txt'), 'utf8')).toBe('untracked\n');
  });

  it('rechecks prune scope after remove and archives done with an incomplete cleanup note if a candidate appears', async () => {
    const f = await fixture();
    let previews = 0;
    f.intercept(async command => {
      if (command.args.includes('--dry-run') && ++previews === 2) await rm(f.sibling, { recursive: true });
      return undefined;
    });
    await f.daemon.tick();
    expect(await readFile(join(f.queue.root, 'done', 'A.summary.md'), 'utf8')).toContain('Prune would affect another worktree');
    expect(f.destructive().some(command => command.args[1] === 'prune' && !command.args.includes('--dry-run'))).toBe(false);
    expect(f.daemon.state.active).toBeUndefined();
    expect(f.daemon.state.mergedPrs).toBe(7);
    expect(await f.git(['worktree', 'list', '--porcelain', '-z'])).toContain(`worktree ${f.sibling}\0`);
  });

  it('recovers a missing target with stale metadata by pruning only its registration', async () => {
    const f = await fixture();
    await rm(f.target, { recursive: true });
    await f.daemon.tick();
    expect(f.daemon.state.active).toBeUndefined();
    expect(f.destructive().some(command => command.args[1] === 'remove')).toBe(false);
    expect(await f.git(['worktree', 'list', '--porcelain', '-z'])).not.toContain(`worktree ${f.target}\0`);
    expect(await readFile(join(f.sibling, 'untracked.txt'), 'utf8')).toBe('untracked\n');
  });

  it.each(['done', 'failed'] as const)('archives a terminal %s audit without changing its report or audit checkpoint', async stage => {
    const f = await fixture(stage);
    f.daemon.state.active!.kind = 'audit';
    f.daemon.state.active!.auditAt = 10;
    f.daemon.state.auditedThrough = 10;
    f.daemon.state.mergedPrs = 10;
    await f.queue.save(f.daemon.state);
    await atomicWrite(join(f.queue.root, 'audits', 'A.md'), 'Checkpointed audit report\n');
    await f.daemon.tick();
    expect(f.daemon.state.active).toBeUndefined();
    expect(f.daemon.state.auditedThrough).toBe(10);
    expect(f.daemon.state.mergedPrs).toBe(10);
    expect(await readFile(join(f.queue.root, 'audits', 'A.md'), 'utf8')).toBe('Checkpointed audit report\n');
    if (stage === 'done') await expect(lstat(f.target)).rejects.toMatchObject({ code: 'ENOENT' });
    else {
      expect((await lstat(f.target)).isDirectory()).toBe(true);
      expect(f.destructive()).toEqual([]);
    }
  });

  it('preserves a completed audit result and audit checkpoint when cleanup is blocked', async () => {
    const f = await fixture();
    await f.nested();
    f.daemon.state.active!.kind = 'audit';
    f.daemon.state.active!.auditAt = 10;
    f.daemon.state.auditedThrough = 10;
    f.daemon.state.mergedPrs = 10;
    await f.queue.save(f.daemon.state);
    await f.daemon.tick();
    expect((await f.queue.load()).active).toBeUndefined();
    expect(f.daemon.state.auditedThrough).toBe(10);
    expect(f.daemon.state.mergedPrs).toBe(10);
    expect(await readFile(join(f.queue.root, 'done', 'A.summary.md'), 'utf8')).toContain('cleanup incomplete');
    expect(f.destructive()).toEqual([]);
  });

  it.each(['after-remove', 'during-archive'] as const)('resumes %s without deleting twice or changing the result', async interruption => {
    const f = await fixture();
    if (interruption === 'after-remove') {
      let interrupted = false;
      f.intercept(async command => {
        if (!interrupted && command.args[1] === 'remove') {
          interrupted = true;
          await f.git(command.args);
          throw new Error('Daemon stopping');
        }
        return undefined;
      });
      await expect(f.daemon.tick()).rejects.toThrow('Daemon stopping');
    } else {
      const original = f.queue.finish.bind(f.queue);
      f.queue.finish = async state => {
        const task = state.active!;
        await rename(join(f.queue.root, 'running', task.file), join(f.queue.root, 'done', task.file));
        throw new Error('Interrupted archive');
      };
      expect(await f.daemon.tick()).toBe(30000);
      f.queue.finish = original;
    }
    const restarted = new Daemon(f.daemonOptions); await restarted.init();
    expect(restarted.state.active?.stage).toBe('done');
    expect(restarted.state.active?.outputs).toEqual(f.task.outputs);
    await restarted.tick();
    expect(restarted.state.active).toBeUndefined();
    expect(restarted.state.mergedPrs).toBe(7);
    expect(f.destructive().filter(command => command.args[1] === 'remove')).toHaveLength(1);
    expect(await readFile(join(f.queue.root, 'done', 'A.summary.md'), 'utf8')).toContain('Merged successfully');
  });
});

describe('worktree cleanup safety failures', () => {
  it.each(['', '.', '..', '../A', 'A/B', 'A\\B', 'A\0B'])('rejects unsafe task ID %j before Git commands', async id => {
    const f = await fixture(); f.calls.length = 0;
    f.task.id = id;
    await expect(f.cleanup()).rejects.toThrow('Unsafe task ID');
    expect(f.calls).toEqual([]);
  });

  it.each(['design', 'prepare', 'validate'] as const)('refuses to clean the running %s stage', async stage => {
    const f = await fixture(); f.calls.length = 0; f.task.stage = stage;
    await expect(f.cleanup()).rejects.toThrow('unfinished');
    expect(f.calls).toEqual([]);
  });

  it('rejects a mismatched or escaping saved path', async () => {
    const f = await fixture(); f.calls.length = 0; f.task.worktree = f.repo;
    await expect(f.cleanup()).rejects.toThrow('Unexpected task worktree');
    expect(f.calls).toEqual([]);
  });

  it.each(['target', 'parent'] as const)('rejects a symlink at the %s without touching its destination', async location => {
    const f = await fixture();
    if (location === 'target') {
      await f.git(['worktree', 'remove', '--force', f.target]);
      await symlink(f.sibling, f.target);
    } else {
      const parent = join(f.queue.root, 'worktrees');
      await rename(parent, join(f.root, 'moved-worktrees'));
      await symlink(join(f.root, 'moved-worktrees'), parent);
    }
    f.calls.length = 0;
    await expect(f.cleanup()).rejects.toThrow('Unsafe worktree path');
    expect(f.calls).toEqual([]);
    expect(await readFile(join(f.sibling, 'untracked.txt'), 'utf8')).toBe('untracked\n');
  });

  it.each(['repo', 'commonDir'] as const)('protects the configured %s and its ancestors', async field => {
    const f = await fixture(); f.calls.length = 0;
    f.options[field] = field === 'repo' ? f.target : join(f.target, '.git');
    // commonDir must exist as a directory for realpath; any descendant is protected.
    if (field === 'commonDir') { f.options.commonDir = join(f.target, 'node_modules'); }
    await expect(f.cleanup()).rejects.toThrow('protected location');
    expect(f.calls).toEqual([]);
  });

  it('protects the daemon current directory', async () => {
    const f = await fixture();
    vi.spyOn(process, 'cwd').mockReturnValue(f.target);
    await expect(f.cleanup()).rejects.toThrow('protected location');
    expect(f.destructive()).toEqual([]);
  });

  it('protects the Git main worktree even when it is inside the target', async () => {
    const f = await fixture();
    f.intercept(async command => command.args[1] === 'list' ? ok(
      `worktree ${f.target}\0HEAD abc123\0branch refs/heads/main\0\0`) : undefined);
    await expect(f.cleanup()).rejects.toThrow('protected location');
    expect(f.destructive()).toEqual([]);
  });

  it('preserves an unregistered ordinary directory', async () => {
    const f = await fixture();
    await f.git(['worktree', 'remove', '--force', f.target]);
    await mkdir(f.target);
    await writeFile(join(f.target, 'keep'), 'preserve');
    await expect(f.cleanup()).rejects.toThrow('unregistered directory');
    expect(f.destructive()).toEqual([]);
    expect(await readFile(join(f.target, 'keep'), 'utf8')).toBe('preserve');
  });

  it('preserves a registered path replaced by a worktree from a different repository', async () => {
    const f = await fixture();
    await rm(f.target, { recursive: true });
    const other = join(f.root, 'other'); await mkdir(other);
    await f.git(['init', '-b', 'other'], other);
    await f.git(['commit', '--allow-empty', '-m', 'Other local fixture'], other);
    await f.git(['worktree', 'add', '-b', 'other-task', f.target], other);
    await expect(f.cleanup()).rejects.toThrow('another repository');
    expect(f.destructive()).toEqual([]);
    expect(await f.git(['worktree', 'list', '--porcelain', '-z'], other)).toContain(`worktree ${f.target}\0`);
  });

  it.each(['alias', 'nested-alias', 'missing-nested'] as const)('protects another registration through %s path resolution', async kind => {
    const f = await fixture();
    const alias = join(f.root, 'alias');
    await symlink(f.target, alias);
    const path = kind === 'alias' ? alias : kind === 'nested-alias' ? join(alias, 'node_modules') : join(f.target, 'gone', 'B');
    const list = await f.git(['worktree', 'list', '--porcelain', '-z']);
    f.intercept(async command => command.args[1] === 'list' ? ok(list +
      `worktree ${path}\0HEAD abc123\0branch refs/heads/alias\0\0`) : undefined);
    await expect(f.cleanup()).rejects.toThrow('another registered worktree');
    expect(f.destructive()).toEqual([]);
  });

  it.each(['unterminated', 'unknown-field', 'duplicate', 'relative'] as const)('fails closed for %s registrations', async kind => {
    const f = await fixture();
    const list = await f.git(['worktree', 'list', '--porcelain', '-z']);
    const corrupt = kind === 'unterminated' ? list.slice(0, -1) : kind === 'unknown-field' ? list.replace('HEAD ', 'unknown ') :
      kind === 'duplicate' ? list + list : list.replace(`worktree ${f.repo}`, 'worktree relative');
    f.intercept(async command => command.args[1] === 'list' ? ok(corrupt) : undefined);
    await expect(f.cleanup()).rejects.toThrow(/parse|Ambiguous/);
    expect(f.destructive()).toEqual([]);
  });

  it('refuses an unparseable prune preview before removing the target', async () => {
    const f = await fixture();
    f.intercept(async command => command.args.includes('--dry-run') ? ok('unrecognized diagnostic\n') : undefined);
    await expect(f.cleanup()).rejects.toThrow('Cannot identify prune candidate');
    expect(f.destructive().every(command => command.args.includes('--dry-run'))).toBe(true);
    expect(await readFile(join(f.target, 'untracked.txt'), 'utf8')).toBe('untracked\n');
  });

  it.each(['list', 'remove', 'prune', 'signal'] as const)('preserves terminal results on %s failure', async failure => {
    const f = await fixture('done');
    f.intercept(async command => {
      const match = failure === 'signal' ? command.args[1] === 'remove' : command.args[1] === failure &&
        (failure !== 'prune' || !command.args.includes('--dry-run'));
      if (!match) return undefined;
      if (failure === 'signal') throw new Error('Daemon stopping');
      return { ...ok(), code: 1 };
    });
    if (failure === 'signal') {
      await expect(f.daemon.tick()).rejects.toThrow('Daemon stopping');
      const saved = await f.queue.load();
      expect(saved.active?.stage).toBe('done');
      expect(saved.active?.summary).toBe('Merged successfully');
      expect(saved.active?.cleanup).toBeUndefined();
      expect(await readdir(join(f.queue.root, 'done'))).toEqual([]);
    } else {
      await f.daemon.tick();
      expect(f.daemon.state.active).toBeUndefined();
      const note = await readFile(join(f.queue.root, 'done', 'A.summary.md'), 'utf8');
      expect(note).toContain('Merged successfully');
      expect(note).toContain('cleanup incomplete');
      const logs = await readdir(join(f.queue.root, 'logs', 'A'));
      expect(logs.some(file => basename(file).includes('worktree-cleanup-error'))).toBe(true);
    }
    const before = f.destructive().length;
    f.intercept(async () => undefined);
    const restarted = new Daemon(f.daemonOptions); await restarted.init(); await restarted.tick();
    expect(restarted.state.active).toBeUndefined();
    expect(restarted.state.mergedPrs).toBe(7);
    if (failure !== 'signal') expect(f.destructive()).toHaveLength(before);
  });
});

describe('terminal progress despite deferred cleanup', () => {
  it('archives the observed prune conflict once, then claims the next inbox task', async () => {
    const f = await fixture('done');
    await rm(f.sibling, { recursive: true });
    await writeFile(join(f.queue.root, 'inbox', 'next.md'), ticket('AGMJ-05A', 'Next task'));
    f.daemon.state.active!.wakeAt = '2099-01-01T00:00:00Z';
    await f.queue.save(f.daemon.state);
    await f.daemon.tick();
    expect(f.daemon.state.active).toBeUndefined();
    const note = await readFile(join(f.queue.root, 'done', 'A.summary.md'), 'utf8');
    expect(note).toContain('Merged successfully');
    expect(note).toContain('cleanup incomplete');
    expect(note).toContain('Prune would affect another worktree');
    expect(note).toContain('Known directory state: present');
    const cleanupCount = f.destructive().length;
    await f.daemon.tick();
    expect(f.daemon.state.active?.title).toBe('[AGMJ-05A] Next task');
    expect(f.destructive()).toHaveLength(cleanupCount);
    expect(await readdir(join(f.queue.root, 'done'))).toHaveLength(2);
    expect(await readFile(join(f.target, 'untracked.txt'), 'utf8')).toBe('untracked\n');
  });
  it('checkpoints cleanup before archival retries and never repeats deferred cleanup', async () => {
    const f = await fixture();
    await f.nested();
    const finish = f.queue.finish.bind(f.queue);
    f.queue.finish = async () => { throw new Error('storage unavailable'); };
    expect(await f.daemon.tick()).toBe(30000);
    expect((await f.queue.load()).active?.cleanup?.status).toBe('incomplete');
    const calls = f.calls.filter(c => c.log.includes('worktree-cleanup')).length;
    const restarted = new Daemon(f.daemonOptions); await restarted.init();
    expect(await restarted.tick()).toBe(30000);
    expect(f.calls.filter(c => c.log.includes('worktree-cleanup'))).toHaveLength(calls);
    f.queue.finish = finish;
    await restarted.tick();
    expect(restarted.state.active).toBeUndefined();
    expect(restarted.state.mergedPrs).toBe(7);
    expect(f.calls.filter(c => c.log.includes('worktree-cleanup'))).toHaveLength(calls);
    expect(await readFile(join(f.queue.root, 'done', 'A.summary.md'), 'utf8')).toContain('Merged successfully');
  });
  it('rechecks idempotent cleanup if interrupted before its outcome checkpoint', async () => {
    const f = await fixture();
    const save = f.queue.save.bind(f.queue);
    f.queue.save = async state => {
      if (state.active?.cleanup) throw new Error('Daemon stopping');
      await save(state);
    };
    await expect(f.daemon.tick()).rejects.toThrow('Daemon stopping');
    expect((await f.queue.load()).active?.cleanup).toBeUndefined();
    f.queue.save = save;
    const restarted = new Daemon(f.daemonOptions); await restarted.init(); await restarted.tick();
    expect(restarted.state.active).toBeUndefined();
    expect(f.destructive().filter(c => c.args[1] === 'remove')).toHaveLength(1);
    expect(restarted.state.mergedPrs).toBe(7);
  });
});

describe('in-place preservation on startup (08, 10)', () => {
  it.each(['review-fix', 'orphan'] as const)('parks the interrupted AGMJ-02 %s and holds originals through restart', async mode => {
    const f = await fixture('failed');
    const id = '20261229-retry-020-agmj-p0-routing-3812c935';
    const branch = 'dev-daemon/' + id;
    const worktree = join(f.queue.root, 'worktrees', id);
    await f.git(['worktree', 'move', f.target, worktree]);
    await f.git(['branch', '-m', branch], worktree);
    const base = (await f.git(['rev-parse', 'HEAD'], worktree)).trim();
    await f.git(['mv', 'tracked.txt', 'renamed.txt'], worktree);
    await writeFile(join(worktree, 'renamed.txt'), 'index version');
    await f.git(['add', 'renamed.txt'], worktree);
    await writeFile(join(worktree, 'renamed.txt'), 'local version');
    await writeFile(join(worktree, 'untracked.bin'), Buffer.from([0, 255, 7, 1]), { mode: 0o700 });
    await writeFile(join(worktree, 'new.bin'), Buffer.from([0, 23, 4]));
    await f.git(['add', 'new.bin'], worktree);
    // Force a stat mismatch without changing bytes. Ordinary git diff may
    // rewrite the index in this case even with GIT_OPTIONAL_LOCKS=0.
    await f.git(['checkout-index', '--force', 'new.bin'], worktree);
    // Keep a tracked modification as well as staged deletion and additions.
    await writeFile(join(worktree, '.gitignore'), 'node_modules/\nignored.txt\nmore.log\n');
    const title = '[AGMJ-02][P0] routing';
    const file = id + '.md';
    const body = '# ' + title;
    await rename(join(f.queue.root, 'running', 'A.md'), join(f.queue.root, 'running', file));
    await writeFile(join(f.queue.root, 'running', file), `---\ntitle: "${title}"\n---\n\n${body}`);
    const tasks = ['p0-official', 'p0-replay', 'p0-empty', 'p1-aliases'].map((slug, i) => ({
      name: `20261229-retry-0${i + 3}0-agmj-${slug}.md`, text: `---\ntitle: "[AGMJ-0${i + 3}][P0] original"\n---\n\nlegacy`,
    }));
    for (const task of tasks) await writeFile(join(f.queue.root, 'inbox', task.name), task.text);
    const checkpoint = await f.queue.load();
    checkpoint.mergedPrs = 97; checkpoint.auditedThrough = 90;
    checkpoint.active = mode === 'orphan' ? undefined : { id, title, file, branch, body, worktree, kind: 'task',
      stage: 'review-fix', round: 1, attempts: 49, verdict: 'CHANGES', outputs: { design: 'plan', 'build-review': '7 issues' } };
    await f.queue.save(checkpoint);
    const snapshot = async () => {
      const files = [];
      for (const name of (await readdir(worktree, { recursive: true })).sort()) {
        const path = join(worktree, name);
        const info = await lstat(path);
        files.push([name, info.mode, info.mtimeMs, info.isFile() && await readFile(path)]);
      }
      return { files, index: await readFile(join((await f.git(['rev-parse', '--absolute-git-dir'], worktree)).trim(), 'index')) };
    };
    const before = await snapshot();
    f.calls.length = 0;
    let record = '';
    for (let i = 0; i < 2; i++) {
      const daemon = new Daemon(f.daemonOptions);
      await daemon.init();
      for (let n = 0; n < 3; n++) await daemon.tick();
      expect(daemon.state.active).toBeUndefined();
      expect(daemon.state.mergedPrs).toBe(97);
      expect(Object.keys(daemon.state.held!)).toEqual(tasks.map(t => t.name));
      expect(await readdir(join(f.queue.root, 'running'))).toEqual([]);
      for (const task of tasks) expect(await readFile(join(f.queue.root, 'inbox', task.name), 'utf8')).toBe(task.text);
      const path = join(f.queue.root, 'parked', id + '.json');
      expect((await lstat(path)).mode & 0o777).toBe(0o600);
      const saved = await readFile(path, 'utf8');
      if (record) expect(saved).toBe(record);
      record = saved;
      expect(JSON.parse(saved)).toMatchObject({ branch, base, worktree, status: 'in-place',
        ...(mode === 'review-fix' ? { stage: mode, round: 1, outputs: { 'build-review': '7 issues' } } : {}),
        changes: expect.arrayContaining([
          expect.objectContaining({ path: 'tracked.txt', deleted: true, staged: true }),
          expect.objectContaining({ path: 'renamed.txt', staged: true, unstaged: true, index: [expect.stringContaining('100644')] }),
          expect.objectContaining({ path: '.gitignore', unstaged: true }),
          expect.objectContaining({ path: 'untracked.bin', sha256: expect.stringMatching(/^[0-9a-f]{64}$/), untracked: true }),
          expect.objectContaining({ path: 'new.bin', staged: true }),
        ]) });
      expect(saved).not.toContain('ignored.txt');
      expect(await snapshot()).toEqual(before);
    }
    expect(f.destructive()).toEqual([]);
    expect(f.calls.filter(c => c.args[0] === 'diff').every(c =>
      c.env?.GIT_INDEX_FILE?.startsWith(join(f.queue.root, 'parked') + '/'))).toBe(true);
    expect(f.calls.every(c => c.bin === 'git' && ['rev-parse', 'branch', 'diff', 'ls-files'].includes(c.args[0]))).toBe(true);
  });

  it.each(['EACCES', 'ENOSPC', 'Daemon stopping'])('keeps the original and stops claims on %s during preservation', async message => {
    const f = await fixture('failed');
    await writeFile(join(f.queue.root, 'inbox', 'next.md'), ticket());
    const original = f.queue.save.bind(f.queue);
    if (message === 'EACCES') f.intercept(async command => {
      if (command.log.includes('preserve-index')) throw new Error(message);
      return undefined;
    });
    else f.queue.save = async state => {
      if (state.active?.parked) throw new Error(message); // killed after record, before active checkpoint
      await original(state);
    };
    if (message === 'Daemon stopping') await expect(f.daemon.tick()).rejects.toThrow(message);
    else for (let i = 0; i < 2; i++) expect(await f.daemon.tick()).toBe(30000);
    expect((await f.queue.load()).active?.stage).toBe('failed');
    expect(await readdir(join(f.queue.root, 'inbox'))).toEqual(['next.md']);
    f.queue.save = original; f.intercept(async () => undefined);
    const restarted = new Daemon(f.daemonOptions); await restarted.init(); await restarted.tick();
    expect(restarted.state.active).toBeUndefined();
    expect(await readFile(join(f.target, 'untracked.txt'), 'utf8')).toBe('untracked\n');
    expect(f.destructive()).toEqual([]);
    expect(await readdir(join(f.queue.root, 'parked'))).toEqual(['A.json']);
  });
});

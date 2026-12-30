import { dependencies } from '../tools/dev-daemon/dependencies';
import { approve, changes, reply, report, ticket } from './helpers/daemon-review';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile, link, unlink, rename, lstat, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, basename } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import config from '../tools/dev-daemon/models.json';
import * as stages from '../tools/dev-daemon/stages';
import { Daemon } from '../tools/dev-daemon/daemon';
import { parseTask, Queue } from '../tools/dev-daemon/queue';
import type { Command, Execute, ModelsConfig, Result, Stage } from '../tools/dev-daemon/types';

vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, link: vi.fn(actual.link), unlink: vi.fn(actual.unlink), rename: vi.fn(actual.rename) };
});
const actualFs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
afterEach(() => {
  vi.mocked(link).mockReset().mockImplementation(actualFs.link);
  vi.mocked(unlink).mockReset().mockImplementation(actualFs.unlink);
  vi.mocked(rename).mockReset().mockImplementation(actualFs.rename);
});

const temps: string[] = [];
afterEach(async () => { await Promise.all(temps.splice(0).map(path => rm(path, { recursive: true, force: true }))); });
const ok = (answer = ''): Result => ({ code: 0, output: answer, answer });
async function fixture(options: { now?: () => number; lostResponse?: boolean; editDuringCheck?: boolean;
  mergedParent?: string; mergedTree?: string; foreignPr?: boolean;
  answers?: Partial<Record<Stage, (string | Result)[]>>; failCheck?: string; failPrepare?: boolean } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'dev-daemon-test-')); temps.push(root);
  const queue = new Queue(join(root, 'queue'));
  await queue.init();
  const repo = join(root, 'repo');
  const common = join(repo, '.git');
  await mkdir(common, { recursive: true });
  const blueprint = join(root, 'TASK.md');
  await writeFile(blueprint, 'Site and crawler are separate.');
  const calls: Command[] = [];
  const worktrees = new Map<string, string>();
  let extraFiles = '';
  const base = 'a'.repeat(40);
  let main = base, pushed = '', parent = base;
  let branch = '', prCreated = false, merged = false, dirty = false, head = base, diff = 'diff --git a/file.ts b/file.ts\n+reviewed content';
  const answers = options.answers ?? {};
  const stages = ['design-review', 'design-revise', 'build-review', 'review-fix', 're-review', 'design', 'build', 'audit'] as Stage[];
  const execute: Execute = vi.fn(async command => {
    calls.push(command);
    const args = command.args[0] === '-C' ? command.args.slice(2) : command.args;
    const gitCwd = command.args[0] === '-C' ? command.args[1] : command.cwd;
    const label = basename(command.log);
    if (command.bin === 'git') {
      if (args[0] === 'fetch' && options.failPrepare) return { ...ok(), code: 1 };
      if (args.includes('--git-common-dir')) return ok(common);
      if (args[0] === 'worktree') {
        switch (args[1]) {
          case 'list': return ok([repo, ...worktrees.keys()].map(path =>
            `worktree ${path}\0HEAD abc123\0branch refs/heads/${path === repo ? 'main' : branch}\0\0`).join(''));
          case 'add': {
            branch = args[3];
            const path = args[4], admin = join(common, 'worktrees', basename(path));
            await mkdir(path, { recursive: true });
            await mkdir(admin, { recursive: true });
            await writeFile(join(path, '.git'), `gitdir: ${admin}\n`);
            await writeFile(join(admin, 'gitdir'), join(path, '.git') + '\n');
            await writeFile(join(admin, 'index'), 'mock index');
            worktrees.set(path, admin);
            await writeFile(join(path, 'file.ts'), 'reviewed content'); return ok();
          }
          case 'remove': {
            const path = args[3], admin = worktrees.get(path);
            await rm(path, { recursive: true, force: true });
            if (admin) await rm(admin, { recursive: true, force: true });
            worktrees.delete(path); return ok();
          }
          case 'prune': return ok();
          default: throw new Error('Unexpected worktree command');
        }
      }
      if (args.includes('--ff-only')) { head = pushed; return ok(); }
      if (args.includes('commit')) { parent = head; head = 'c'.repeat(40); return ok(); }
      if (args[0] === 'push') { pushed = head; return { ...ok(), code: options.lostResponse ? 1 : 0 }; }
      if (args[0] === 'ls-remote') return ok(pushed ? pushed + '\trefs/heads/' + branch : '');
      if (args[0] === 'branch') return ok(branch);
      if (args[0] === 'show') return ok((options.mergedParent ?? main) + ' ' + (options.mergedTree ?? 'b'.repeat(40)));
      if (args[0] === 'write-tree' || args[1] === 'HEAD^{tree}') return ok('b'.repeat(40));
      if (args[0] === 'rev-parse') {
        if (args[1] === '--show-toplevel') return ok(gitCwd);
        if (args[1] === '--absolute-git-dir') return ok(worktrees.get(gitCwd) ?? common);
        if (args.includes('MERGE_HEAD')) return { ...ok(), code: 1 };
        if (args.includes('--verify')) return ok(main);
        return ok(args[1] === 'HEAD^' ? parent : head);
      }
      if (args[0] === 'rev-list') return ok('1');
      if (args.includes('--quiet')) return { ...ok(), code: args.includes('--cached') ? 1 : 0 };
      if (label.includes('preserve-') && args[0] === 'diff') return ok(args.includes('--cached') ? '' : 'file.ts\0');
      if (args[0] === 'diff') return ok(args.includes('--name-status') ? 'M\0file.ts\0' : diff);
      if ((args[0] === 'ls-files' && args.includes('--cached')) || args[0] === 'ls-tree') return ok('file.ts\0' + extraFiles);
      if (args[0] === 'status') return ok(dirty ? ' M file.ts' : '');
      return ok();
    }
    if (command.bin === 'npm') {
      if (options.editDuringCheck && label.includes('check-test')) {
        options.editDuringCheck = false;
        await writeFile(join(command.cwd, 'file.ts'), 'changed by test');
      }
      if (label.includes(`check-${options.failCheck ?? 'never'}`)) return { ...ok('check failed'), code: 1 };
      return ok();
    }
    if (command.bin === 'gh') {
      if (args[1] === 'create') prCreated = true;
      if (args[1] === 'merge') merged = true;
      if (args[1] === 'list') return ok(JSON.stringify(prCreated ? [{ url: 'https://github.com/SUNBURN-Golden/geunbon-baby/pull/42',
        headRefName: branch, isCrossRepository: options.foreignPr ?? false,
        state: merged ? 'MERGED' : 'OPEN', headRefOid: pushed, baseRefName: 'main', baseRefOid: main, mergeCommit: merged ? { oid: 'e'.repeat(40) } : null }] : []));
      return { ...ok(), code: options.lostResponse ? 1 : 0 };
    }
    const stage = stages.find(s => new RegExp(`-${s}-\\d+-\\d+-`).test(label));
    if (!stage) throw new Error(`Unexpected mocked command: ${command.bin}`);
    if (answers[stage] && !answers[stage]!.length) throw new Error(`Unexpected extra model call for ${stage}`);
    const answer = answers[stage]?.shift() ?? (['design-review', 'build-review', 're-review'].includes(stage) ? approve :
      stage === 'audit' ? '# Audit\n\n```json\n{"fixes":[]}\n```' : 'Task completed.');
    const version = /Version to echo: (\w+)/.exec(command.input?.text ?? '')?.[1] ?? '';
    const bind = (value: string) => value.replace('"version":"fixture"', '"version":"' + version + '"');
    return typeof answer === 'string' ? ok(bind(answer)) : { ...answer, answer: bind(answer.answer) };
  });
  const daemonOptions = { repo, queue, config: config as ModelsConfig, execute, blueprint, now: options.now ?? (() => Date.parse('2026-10-21T00:00:00Z')) };
  const daemon = new Daemon(daemonOptions);
  await daemon.init();
  return { root, queue, calls, daemon, daemonOptions, setMain: (oid: string) => { main = oid; }, setRemote: (oid: string) => { pushed = oid; },
    setDirty: () => { dirty = true; }, setMerged: () => { merged = true; },
    setFiles: (value: string) => { extraFiles = value; }, setHead: (value: string) => { head = value; }, setDiff: (value: string) => { diff = value; } };
}
async function enqueue(queue: Queue, body = ticket(), file = '001-task.md') {
  await writeFile(join(queue.root, 'inbox', file), body);
}
async function until(daemon: Daemon, predicate: () => boolean) {
  for (let count = 0; count < 60 && !predicate(); count++) {
    await daemon.tick();
    if (daemon.state.active?.stage === 'failed' && !predicate()) throw new Error(daemon.state.active.summary);
  }
  expect(predicate()).toBe(true);
}

describe('task queue', () => {
  it('parses scalar metadata and rejects malformed tasks/protected branches', () => {
    expect(parseTask('---\ntitle: "A task"\nbranch: feature/task\n---\n\nDo the work.', 'task.md'))
      .toEqual({ title: 'A task', branch: 'feature/task', body: 'Do the work.' });
    expect(parseTask('---\n---\nbody', 'task.md')).toEqual({ title: 'task', body: 'body', branch: undefined });
    expect(() => parseTask('---\nbranch: main\n---\nbody', 'x.md')).toThrow('protected');
    expect(() => parseTask('---\ntitle: task\nbody', 'x.md')).toThrow('Unclosed');
    expect(() => parseTask('', 'x.md')).toThrow('empty');
  });
  it('claims sorted inbox tasks atomically, maintains one active task, and archives summaries', async () => {
    const { queue } = await fixture();
    await enqueue(queue, ticket('AGMJ-05A', 'B'), '002.md');
    await enqueue(queue, ticket('AGMJ-05A', 'A'), '001.md');
    const state = await queue.load();
    const task = (await queue.claim(state))!;
    expect(task.title).toBe('[AGMJ-05A] A');
    expect(await queue.claim(state)).toBe(task);
    expect((await readdir(join(queue.root, 'inbox')))).toEqual(['002.md']);
    task.stage = 'failed'; task.summary = 'Expected test failure'; await queue.save(state);
    await queue.finish(state);
    expect(state.active).toBeUndefined();
    expect(await readdir(join(queue.root, 'running'))).toEqual([]);
    expect(await readFile(join(queue.root, 'failed', `${task.id}.summary.md`), 'utf8')).toContain('Expected test failure');
  });
  it('recovers an untagged orphan for parking when its acquisition time is unknown', async () => {
    const { queue } = await fixture();
    await writeFile(join(queue.root, 'running', 'orphan.md'), ticket('AGMJ-05A', 'Orphan'));
    await enqueue(queue);
    const state = await queue.load();
    expect(await queue.claim(state)).toMatchObject({ id: 'orphan', stage: 'failed', summary: expect.stringContaining('PARKED_TIME') });
    expect(await readdir(join(queue.root, 'inbox'))).toHaveLength(1);
  });
  it.each([5, 200])('keeps the acquisition time after a failed first checkpoint and %i minutes offline', async minutes => {
    const startedAt = Date.parse('2026-10-21T00:00:00Z');
    let now = startedAt;
    const f = await fixture({ now: () => now });
    await enqueue(f.queue);
    await enqueue(f.queue, ticket('AGMJ-01A'), '002.md');
    const save = f.queue.save.bind(f.queue);
    f.queue.save = async state => {
      if (state.active) throw new Error('ENOSPC');
      await save(state);
    };
    await expect(f.daemon.tick()).rejects.toThrow('ENOSPC');
    expect(await readdir(join(f.queue.root, 'running'))).toHaveLength(1);
    expect((await f.queue.load()).active).toBeUndefined();
    f.queue.save = save;
    now += minutes * 60_000;
    const restarted = new Daemon(f.daemonOptions);
    await restarted.init();
    await restarted.tick();
    expect(restarted.state.active?.stage).toBe(minutes === 5 ? 'design' : 'failed');
    expect(restarted.state.active?.run?.startedAt).toBe(startedAt);
    if (minutes === 200) {
      expect(restarted.state.active?.summary).toContain('PARKED_TIMEOUT');
      expect(f.calls.every(c => c.args.includes('--git-common-dir'))).toBe(true);
    }
    expect(await readdir(join(f.queue.root, 'inbox'))).toEqual(['002.md']);
  });
  it('archives invalid tasks as failed without invoking any model', async () => {
    const { queue, daemon, calls } = await fixture();
    await enqueue(queue, '---\nbranch: main\n---\nbody');
    await daemon.tick(); await daemon.tick();
    expect(await readdir(join(queue.root, 'failed'))).toHaveLength(2);
    expect(calls.every(command => command.bin === 'git')).toBe(true);
  });
  it('refuses a corrupt checkpoint instead of discarding it', async () => {
    const { queue } = await fixture();
    await writeFile(join(queue.root, 'status.json'), '{broken');
    await expect(queue.load()).rejects.toThrow();
  });
  it('holds a kernel lock until released and reuses it without stale PID races', async () => {
    const { queue } = await fixture();
    const unlock = await queue.lock();
    try { await expect(queue.lock()).rejects.toThrow('Another dev daemon'); }
    finally { await unlock(); }
    const unlockAgain = await queue.lock();
    await unlockAgain();
  });
});

describe('daemon state machine with offline runners', () => {
  it('includes development dependencies when preparing a task under NODE_ENV=production', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    const { queue, daemon, calls } = await fixture();
    await enqueue(queue);
    await until(daemon, () => daemon.state.active?.stage === 'design');
    const install = calls.find(command => command.bin === 'npm' && command.args[0] === 'ci');
    expect(install?.args).toEqual(['ci', '--include=dev', '--no-audit', '--no-fund']);
    expect(install?.cwd).toBe(daemon.state.active?.worktree);
  });
  it('revises the design once, fixes/re-reviews, validates, then publishes and counts a confirmed merge', async () => {
    const { queue, daemon, calls } = await fixture({ answers: {
      'design-review': [changes, reply(report(0, 1))], 'build-review': [changes],
      're-review': [reply(report(1, 1)), reply(report(0, 1))],
    } });
    await enqueue(queue);
    await until(daemon, () => daemon.state.active?.stage === 'done');
    expect(daemon.state.mergedPrs).toBe(1);
    expect(daemon.state.active?.round).toBe(2);
    expect(daemon.state.active?.outputs['design-revise']).toBeDefined();
    const checks = calls.filter(c => c.bin === 'npm' && basename(c.log).includes('check-')).map(c => c.args.join(' '));
    expect(checks).toEqual(['run lint', 'run typecheck', 'test', 'run build']);
    const pushIndex = calls.findIndex(c => c.bin === 'git' && c.args[0] === 'push');
    const lastCheckIndex = calls.findIndex(c => c.bin === 'npm' && c.args.join(' ') === 'run build');
    expect(pushIndex).toBeGreaterThan(lastCheckIndex);
    expect(calls.filter(c => c.bin === 'gh' && c.args[1] === 'merge')).toHaveLength(1);
    const finished = daemon.state.active!;
    await daemon.tick();
    expect(daemon.state.active).toBeUndefined();
    const summary = await readFile(join(queue.root, 'done', `${finished.id}.summary.md`), 'utf8');
    expect(summary).toContain('-design-review-');
    expect(summary).toContain('-build-review-');
    expect(summary).toContain('-re-review-');
    expect(summary).toContain('answer source');
    expect(await readdir(join(queue.root, 'done'))).toHaveLength(2);
  });
  it('fails after exactly two fix/re-review rounds and never pushes', async () => {
    const { queue, daemon, calls } = await fixture({ answers: { 'build-review': [changes], 're-review': [reply(report(1, 1)), reply(report(1, 1))] } });
    await enqueue(queue);
    await until(daemon, () => daemon.state.active?.stage === 'failed');
    expect(daemon.state.active?.round).toBe(2);
    expect(daemon.state.active?.summary).toContain('PARKED_REDESIGN');
    expect(calls.some(c => c.bin === 'git' && c.args[0] === 'push')).toBe(false);
  });
  it('fails a missing final verdict without publishing', async () => {
    const { queue, daemon, calls } = await fixture({ answers: { 'build-review': Array.from({ length: 4 }, () => 'Looks good') } });
    await enqueue(queue);
    await until(daemon, () => daemon.state.active?.stage === 'failed');
    expect(daemon.state.active?.summary).toContain('VERDICT');
    expect(calls.some(c => c.bin === 'gh' || (c.bin === 'npm' && c.args[0] !== 'ci') || c.args.includes('commit'))).toBe(false);
    expect(calls.filter(c => basename(c.log).includes('clarification'))).toHaveLength(1);
    await daemon.tick();
    expect(daemon.state.active).toBeUndefined();
  });
  it.each(['lint', 'typecheck', 'test', 'build'])('fails a %s check without publishing', async failCheck => {
    const { queue, daemon, calls } = await fixture({ failCheck });
    await enqueue(queue);
    await until(daemon, () => daemon.state.active?.stage === 'failed');
    expect(daemon.state.active?.summary).toContain(`check-${failCheck}`);
    expect(calls.some(c => c.bin === 'gh')).toBe(false);
    expect(daemon.state.mergedPrs).toBe(0);
    const task = daemon.state.active!;
    await daemon.tick();
    expect(daemon.state.active).toBeUndefined();
    expect(await readFile(join(task.worktree, 'file.ts'), 'utf8')).toBe('reviewed content');
    expect(await readFile(join(queue.root, 'failed', `${task.id}.summary.md`), 'utf8')).toContain(`check-${failCheck}`);
  });
  it('archives a prepare failure safely when no task worktree was created', async () => {
    const { queue, daemon, calls } = await fixture({ failPrepare: true });
    await enqueue(queue);
    await until(daemon, () => daemon.state.active?.stage === 'failed');
    expect(daemon.state.active?.summary).toContain('fetch-main');
    await daemon.tick();
    expect(daemon.state.active).toBeUndefined();
    expect(await readdir(join(queue.root, 'failed'))).toHaveLength(2);
    expect(calls.some(c => c.args[0] === 'worktree' && c.args[1] === 'remove')).toBe(false);
  });
  it('does not clean a running task or another task waiting in inbox', async () => {
    const { queue, daemon, calls } = await fixture();
    await enqueue(queue); await enqueue(queue, '# Second\nbody', '002.md');
    await until(daemon, () => daemon.state.active?.stage === 'build');
    expect(calls.some(c => c.args[0] === 'worktree' && ['remove', 'prune'].includes(c.args[1]))).toBe(false);
    expect(await readdir(join(queue.root, 'inbox'))).toEqual(['002.md']);
  });
  it('persists a quota pause and resumes the same stage after restart, leaving the next task in inbox', async () => {
    const { queue, daemon, daemonOptions, calls } = await fixture({ answers: { design: [...Array.from({ length: 4 }, () => ({
      code: 0, output: 'quota resets 2026-10-21T01:00:00Z', answer: '', stderr: 'quota resets 2026-10-21T01:00:00Z',
    })), 'Task complete'] } });
    await enqueue(queue); await enqueue(queue, '# Second\nbody', '002.md');
    await until(daemon, () => Boolean(daemon.state.active?.wakeAt));
    const saved = JSON.parse(await readFile(join(queue.root, 'status.json'), 'utf8'));
    expect(saved.active.stage).toBe('design');
    expect(saved.active.wakeAt).toBe('2026-10-21T01:00:00.000Z');
    const designCalls = () => calls.filter(c => /-design-\d+-\d+-/.test(basename(c.log)));
    expect(designCalls()).toHaveLength(4);
    const restarted = new Daemon(daemonOptions); await restarted.init();
    const before = calls.length;
    expect(await restarted.tick()).toBe(30000);
    expect(calls).toHaveLength(before);
    expect(calls.some(c => c.args[0] === 'worktree' && ['remove', 'prune'].includes(c.args[1]))).toBe(false);
    expect(restarted.state.active?.id).toBe(saved.active.id);
    expect(await readdir(join(queue.root, 'inbox'))).toEqual(['002.md']);
    const later = new Daemon({ ...daemonOptions, now: () => Date.parse('2026-10-21T01:01:00Z') });
    await later.init(); await later.tick();
    expect(designCalls()).toHaveLength(5);
    expect(later.state.active?.id).toBe(saved.active.id);
    expect(await readdir(join(queue.root, 'inbox'))).toEqual(['002.md']);
    expect(later.state.active?.stage).toBe('design-review');
    expect(later.state.active?.wakeAt).toBeUndefined();
  });
  it('refuses worktree changes after validation', async () => {
    const { queue, daemon, setDirty, calls } = await fixture();
    await enqueue(queue);
    await until(daemon, () => daemon.state.active?.stage === 'publish');
    setDirty(); await daemon.tick();
    expect(daemon.state.active?.stage).toBe('re-review');
    expect(calls.some(c => c.bin === 'git' && c.args[0] === 'push')).toBe(false);
  });
  it('blocks validation if content changed after the final review', async () => {
    const { queue, daemon, calls } = await fixture();
    await enqueue(queue);
    await until(daemon, () => daemon.state.active?.stage === 'validate');
    await writeFile(join(daemon.state.active!.worktree, 'file.ts'), 'unreviewed content'); await daemon.tick();
    expect(daemon.state.active?.stage).toBe('re-review');
    expect(daemon.state.active?.summary).toContain('changed after final review');
    expect(calls.some(c => c.bin === 'git' && c.args[0] === 'push')).toBe(false);
  });
  it('fingerprints complete image contents even when review context summarizes them', async () => {
    const { queue, daemon, calls, setFiles } = await fixture();
    await enqueue(queue);
    await until(daemon, () => daemon.state.active?.stage === 'build-review');
    const task = daemon.state.active!;
    await mkdir(join(task.worktree, 'public/img'), { recursive: true });
    const path = join(task.worktree, 'public/img/review.svg');
    await writeFile(path, '<svg>' + 'x'.repeat(400 * 1024) + '</svg>');
    setFiles('public/img/review.svg\0');
    await daemon.tick();
    expect(task.stage).toBe('validate');
    await writeFile(path, '<svg>' + 'y'.repeat(400 * 1024) + '</svg>');
    await daemon.tick();
    expect(task.stage).toBe('re-review'); expect(task.summary).toContain('changed after final review');
    expect(calls.some(c => c.bin === 'git' && c.args[0] === 'push')).toBe(false);
  });
  it('resumes after a commit completed before its publish checkpoint, without committing twice', async () => {
    const { queue, daemon, daemonOptions, calls, setHead } = await fixture();
    await enqueue(queue);
    await until(daemon, () => daemon.state.active?.stage === 'commit');
    setHead('c'.repeat(40));
    const restarted = new Daemon(daemonOptions); await restarted.init(); await restarted.tick();
    expect(restarted.state.active?.stage).toBe('publish');
    expect(restarted.state.active?.commit).toBe('c'.repeat(40));
    expect(calls.some(c => c.bin === 'git' && c.args.includes('commit'))).toBe(false);
  });
  it.each(['build-review', 're-review'] as const)('includes bounded review context in %s stdin', async stage => {
    const { queue, daemon, calls, setDiff } = await fixture();
    await enqueue(queue);
    await until(daemon, () => daemon.state.active?.stage === 'build-review');
    daemon.state.active!.stage = stage;
    setDiff('diff --git a/app/page.tsx b/app/page.tsx'); await daemon.tick();
    const review = calls.find(c => basename(c.log).includes(`-${stage}-0-0-`))!;
    expect(review.input?.text).toContain('diff --git a/app/page.tsx b/app/page.tsx');
    expect(review.input?.text).toContain('Untracked paths');
    expect(calls.find(c => c.log.includes('review-main-diff'))?.args).toContain(':(exclude,icase,glob)public/img/**/*.svg');
    expect(review.input?.transport).toBe('stdin');
  });
  it('recovers an already merged PR without merging or counting twice', async () => {
    const { queue, daemon, daemonOptions, setMerged, calls } = await fixture();
    await enqueue(queue);
    await until(daemon, () => daemon.state.active?.stage === 'merge');
    setMerged();
    const restarted = new Daemon(daemonOptions); await restarted.init(); await restarted.tick();
    expect(restarted.state.mergedPrs).toBe(1);
    const again = new Daemon(daemonOptions); await again.init(); await again.tick();
    expect(again.state.mergedPrs).toBe(1);
    expect(calls.filter(c => c.bin === 'gh' && c.args[1] === 'merge')).toHaveLength(0);
  });
  it('audits on the tenth merge, writes a report, enqueues fixes and persists the audit checkpoint', async () => {
    const audit = '# Evidence\nSite gap\n```json\n{"fixes":[{"title":"Fix model view","task":"Change the site route; verify rendering."}]}\n```';
    const { queue, daemon, calls } = await fixture({ answers: { audit: [audit] } });
    daemon.state.mergedPrs = 9; await queue.save(daemon.state);
    await enqueue(queue);
    await until(daemon, () => daemon.state.active?.stage === 'done');
    await daemon.tick();
    await until(daemon, () => daemon.state.auditedThrough === 10);
    expect(daemon.state.mergedPrs).toBe(10);
    expect(await readFile(join(queue.root, 'audits', 'audit-000010.md'), 'utf8')).toContain('Site gap');
    expect(await readdir(join(queue.root, 'inbox'))).toEqual(['audit-000010-fix-01.md']);
    expect(calls.filter(c => c.bin === 'gh' && c.args[1] === 'merge')).toHaveLength(1);
  });
  it('resumes a checkpointed audit answer after partial enqueue without rerunning the model', async () => {
    const audit = '# Audit\n```json\n{"fixes":[{"title":"A","task":"First fix"},{"title":"B","task":"Second fix"}]}\n```';
    const { queue, daemon, daemonOptions, calls } = await fixture({ answers: { audit: [audit] } });
    daemon.state.mergedPrs = 10; await queue.save(daemon.state);
    await until(daemon, () => daemon.state.active?.stage === 'audit-enqueue');
    await enqueue(queue, '# Already enqueued\nFirst fix', 'audit-000010-fix-01.md');
    const modelCalls = calls.filter(c => c.bin !== 'git' && c.bin !== 'npm' && c.bin !== 'gh').length;
    const restarted = new Daemon(daemonOptions); await restarted.init(); await restarted.tick();
    expect(await readdir(join(queue.root, 'inbox'))).toEqual(['audit-000010-fix-01.md', 'audit-000010-fix-02.md']);
    expect(restarted.state.auditedThrough).toBe(10);
    expect(calls.filter(c => c.bin !== 'git' && c.bin !== 'npm' && c.bin !== 'gh')).toHaveLength(modelCalls);
  });
});

async function terminalFixture() {
  const f = await fixture();
  await enqueue(f.queue, ticket('AGMJ-05A', 'Terminal task'));
  await f.daemon.tick();
  const task = f.daemon.state.active!;
  task.stage = 'failed'; task.summary = 'Original review failure';
  await f.queue.save(f.daemon.state);
  return { ...f, task, source: join(f.queue.root, 'running', task.file),
    destination: join(f.queue.root, 'failed', task.file), summary: join(f.queue.root, 'failed', `${task.id}.summary.md`) };
}

describe('restart-safe no-clobber archival', () => {
  it.each(['task', 'summary', 'directory', 'symlink'] as const)('preflights conflicting %s without modifying source, archive or checkpoint', async conflict => {
    const f = await terminalFixture();
    const target = conflict === 'summary' ? f.summary : f.destination;
    if (conflict === 'directory') await mkdir(target);
    else if (conflict === 'symlink') await symlink(f.source, target);
    else await writeFile(target, 'conflicting contents');
    const before = await readFile(join(f.queue.root, 'status.json'), 'utf8');
    await expect(f.queue.finish(f.daemon.state)).rejects.toThrow('Archive conflict');
    expect(await readFile(f.source, 'utf8')).toBe(ticket('AGMJ-05A', 'Terminal task'));
    expect(await readFile(join(f.queue.root, 'status.json'), 'utf8')).toBe(before);
    if (conflict === 'symlink') expect((await lstat(target)).isSymbolicLink()).toBe(true);
    else if (conflict !== 'directory') expect(await readFile(target, 'utf8')).toBe('conflicting contents');
  });
  it('rejects missing source plus missing archive and uncertain legacy identity', async () => {
    const f = await terminalFixture();
    await unlink(f.source);
    await expect(f.queue.finish(f.daemon.state)).rejects.toThrow('both missing');
    await writeFile(f.destination, '# Another task\nWrong body');
    await expect(f.queue.finish(f.daemon.state)).rejects.toThrow('legacy task identity');
    expect(f.daemon.state.active).toBeDefined();
    expect(await readdir(join(f.queue.root, 'failed'))).toEqual([f.task.file]);
  });
  it('validates and recovers a legacy partial archive with no finalization metadata', async () => {
    const f = await terminalFixture();
    await rename(f.source, f.destination);
    await f.queue.finish(f.daemon.state);
    expect(f.daemon.state.active).toBeUndefined();
    expect(await readFile(f.summary, 'utf8')).toContain('Original review failure');
  });
  it.each(['summary', 'task'] as const)('cannot clobber a conflicting %s appearing after preflight', async target => {
    const f = await terminalFixture();
    vi.mocked(link).mockImplementation(async (source, destination) => {
      if (String(destination) === (target === 'summary' ? f.summary : f.destination)) await writeFile(destination, 'appeared concurrently');
      return actualFs.link(source, destination);
    });
    await expect(f.queue.finish(f.daemon.state)).rejects.toThrow('Archive conflict');
    expect(await readFile(target === 'summary' ? f.summary : f.destination, 'utf8')).toBe('appeared concurrently');
    expect(await readFile(f.source, 'utf8')).toBe(ticket('AGMJ-05A', 'Terminal task'));
    expect((await f.queue.load()).active?.finalization).toBeDefined();
  });
  it.each(['intent', 'summary', 'link', 'unlink', 'clear-active'] as const)('recovers interruption after %s without duplicate archival', async point => {
    const f = await terminalFixture();
    const save = f.queue.save.bind(f.queue);
    let interrupted = false;
    f.queue.save = async state => {
      await save(state);
      if (!interrupted && ((point === 'intent' && state.active?.finalization) || (point === 'clear-active' && !state.active))) {
        interrupted = true; throw new Error('Daemon stopping');
      }
    };
    vi.mocked(link).mockImplementation(async (source, destination) => {
      await actualFs.link(source, destination);
      if (!interrupted && ((point === 'summary' && String(destination) === f.summary) || (point === 'link' && String(destination) === f.destination))) {
        interrupted = true; throw new Error('Daemon stopping');
      }
    });
    vi.mocked(unlink).mockImplementation(async source => {
      await actualFs.unlink(source);
      if (!interrupted && point === 'unlink' && String(source) === f.source) { interrupted = true; throw new Error('Daemon stopping'); }
    });
    await expect(f.queue.finish(f.daemon.state)).rejects.toThrow('Daemon stopping');
    f.queue.save = save;
    const checkpoint = await f.queue.load();
    if (checkpoint.active) await f.queue.finish(checkpoint);
    expect(checkpoint.active).toBeUndefined();
    expect((await f.queue.load()).active).toBeUndefined();
    expect(await readdir(join(f.queue.root, 'failed'))).toEqual([f.task.file, `${f.task.id}.summary.md`].sort());
    expect(await readdir(join(f.queue.root, 'running'))).toEqual([]);
    expect(await readFile(f.destination, 'utf8')).toBe(ticket('AGMJ-05A', 'Terminal task'));
  });
  it('retains active in memory and on disk if the final checkpoint cannot be written', async () => {
    const f = await terminalFixture();
    const save = f.queue.save.bind(f.queue);
    f.queue.save = async state => { if (!state.active) throw new Error('disk full'); await save(state); };
    await expect(f.queue.finish(f.daemon.state)).rejects.toThrow('disk full');
    expect(f.daemon.state.active?.stage).toBe('failed');
    const saved = await f.queue.load();
    expect(saved.active?.finalization).toBeDefined();
    // Frozen scrubbed content survives later in-memory summary changes.
    const summary = await readFile(f.summary, 'utf8');
    f.daemon.state.active!.summary = 'Later mutable text';
    f.queue.save = save;
    await f.queue.finish(f.daemon.state);
    expect(await readFile(f.summary, 'utf8')).toBe(summary);
    expect(summary).toContain('Original review failure');
  });
  it('does not mutate archival files if intent persistence fails', async () => {
    const f = await terminalFixture();
    f.queue.save = async () => { throw new Error('disk full'); };
    await expect(f.queue.finish(f.daemon.state)).rejects.toThrow('disk full');
    expect(await readdir(join(f.queue.root, 'failed'))).toEqual([]);
    expect(f.daemon.state.active?.finalization).toBeUndefined();
    expect((await f.queue.load()).active?.finalization).toBeUndefined();
  });
  it('retains a terminal task on archival I/O failure, retries in-process, and never claims the next task', async () => {
    const f = await terminalFixture();
    await enqueue(f.queue, ticket('AGMJ-01A', 'Next'), '002.md');
    // All renames, including diagnostic log publication, fail with full storage.
    vi.mocked(rename).mockRejectedValue(Object.assign(new Error('disk full'), { code: 'ENOSPC' }));
    for (let i = 0; i < 3; i++) expect(await f.daemon.tick()).toBe(30000);
    expect(f.daemon.state.active?.id).toBe(f.task.id);
    expect((await f.queue.load()).active?.stage).toBe('failed');
    expect(await readdir(join(f.queue.root, 'inbox'))).toEqual(['002.md']);
    vi.mocked(rename).mockImplementation(actualFs.rename);
    await f.daemon.tick();
    expect(f.daemon.state.active).toBeUndefined();
    await f.daemon.tick();
    expect(f.daemon.state.active?.title).toBe('[AGMJ-01A] Next');
  });
  it('blocks queue progress on archive conflicts without overwriting either side', async () => {
    const f = await terminalFixture();
    await enqueue(f.queue, ticket('AGMJ-01A', 'Next'), '002.md');
    await writeFile(f.destination, 'foreign task');
    for (let i = 0; i < 2; i++) expect(await f.daemon.tick()).toBe(30000);
    expect(await readFile(f.destination, 'utf8')).toBe('foreign task');
    expect(await readFile(f.source, 'utf8')).toBe(ticket('AGMJ-05A', 'Terminal task'));
    expect(await readdir(join(f.queue.root, 'inbox'))).toEqual(['002.md']);
  });
});

describe('durable review stage integration', () => {
  it('cannot discard an incomplete negative review on restart with a new config', async () => {
    const failed = { ...ok(reply({ ...report(1), complete: false })), code: 1 };
    const f = await fixture({ answers: { 'build-review': [failed, approve] } });
    await enqueue(f.queue);
    await until(f.daemon, () => f.daemon.state.active?.stage === 'build-review');
    const save = f.queue.save.bind(f.queue);
    f.queue.save = async state => {
      await save(state);
      if (state.active?.reviewProgress?.attempts.at(-1)?.original.result?.code === 1) throw new Error('Daemon stopping');
    };
    await expect(f.daemon.tick()).rejects.toThrow('Daemon stopping');
    f.queue.save = save;
    const config = structuredClone(f.daemonOptions.config);
    config.models.astra63.note = 'updated config';
    const restarted = new Daemon({ ...f.daemonOptions, config });
    await restarted.init();
    await restarted.tick();
    expect(restarted.state.active?.stage).toBe('failed');
    expect(restarted.state.active?.summary).toContain('PARKED_REVIEW');
    expect(f.calls.filter(c => c.log.includes('-build-review-'))).toHaveLength(1);
  });
  it.each(['base', 'config', 'clarification'])('retains checkpointed CHANGES across a changed review key (%s)', async change => {
    const f = await fixture({ answers: {
      'build-review': [...(change === 'clarification' ? ['Format error'] : []), changes, approve],
      're-review': [approve, approve],
    } });
    await enqueue(f.queue);
    await until(f.daemon, () => f.daemon.state.active?.stage === 'build-review');
    const save = f.queue.save.bind(f.queue);
    f.queue.save = async state => {
      await save(state);
      const attempt = state.active?.reviewProgress?.attempts.at(-1);
      if ((attempt?.clarification ?? attempt?.original)?.outcome === 'CHANGES') throw new Error('Daemon stopping');
    };
    await expect(f.daemon.tick()).rejects.toThrow('Daemon stopping');
    f.queue.save = save;
    if (change === 'base') f.setMain('f'.repeat(40));
    else {
      f.daemonOptions.config = structuredClone(f.daemonOptions.config);
      f.daemonOptions.config.models.astra63.note = 'updated config';
    }
    const restarted = new Daemon(f.daemonOptions);
    await restarted.init();
    await restarted.tick();
    expect(restarted.state.active?.stage).toBe('review-fix');
    expect(restarted.state.active?.run?.reviews).toHaveLength(1);
    expect(restarted.state.active?.run?.reviews[0].blockers).toEqual(report(1).blockers);
    await restarted.tick();
    await restarted.tick();
    expect(f.calls.find(c => c.log.includes('-review-fix-'))?.input?.text).toContain('exceeds cap');
    expect(f.calls.find(c => c.log.includes('-re-review-'))?.input?.text).toContain('replay fixture 0');
    expect(restarted.state.active?.stage).toBe('failed'); // Both approvals omitted the prior case.
    expect(restarted.state.active?.summary).toContain('PARKED_REVIEW');
    expect(f.calls.some(c => c.log.includes('check-lint'))).toBe(false);
  });
  it.each(['design-review', 'build-review', 're-review'] as const)('exhausted %s ambiguity cannot reach checks, commit or publication', async stage => {
    const f = await fixture({ answers: { [stage]: Array.from({ length: 4 }, () => 'Inspection in progress') } });
    await enqueue(f.queue);
    await until(f.daemon, () => f.daemon.state.active?.stage === (stage === 'design-review' ? stage : 'build-review'));
    f.daemon.state.active!.stage = stage;
    if (stage === 're-review') Object.assign(f.daemon.state.active!.outputs, { 'build-review': 'Bug', 'review-fix': 'Fixed and tested' });
    await f.daemon.tick();
    expect(f.daemon.state.active?.stage).toBe('failed');
    expect(f.daemon.state.active?.round).toBe(0);
    const clarifications = f.calls.filter(c => c.log.includes(`-${stage}-`) && c.log.includes('clarification'));
    expect(clarifications.map(c => c.bin)).toEqual(['codex']);
    expect(clarifications[0].args).toContain('model_reasoning_effort=medium');
    for (const command of clarifications) expect(command.args).toContain('read-only');
    expect(f.calls.some(c => c.bin === 'gh' || c.args.includes('commit') || (c.bin === 'npm' && c.log.includes('check-')))).toBe(false);
  });
  it('clarification-only CHANGES fails without consuming a fix/revision round', async () => {
    const f = await fixture({ answers: { 'build-review': ['I will inspect', 'VERDICT: CHANGES'] } });
    await enqueue(f.queue);
    await until(f.daemon, () => f.daemon.state.active?.stage === 'failed');
    expect(f.daemon.state.active?.round).toBe(0);
    expect(f.daemon.state.active?.summary).toContain('incomplete review');
    expect(f.daemon.state.active?.reviewProgress?.attempts[0].original.result?.answer).toBe('I will inspect');
    expect(f.calls.some(c => c.log.includes('-review-fix-'))).toBe(false);
  });
  it.each([false, true])('reuses completed review only with unchanged content (changed=%s)', async changed => {
    const approval = { ...ok(approve), stdout: 'VERDICT: CHANGES' };
    const f = await fixture({ answers: { 'build-review': [approval], 're-review': [changes] } });
    await enqueue(f.queue);
    await until(f.daemon, () => f.daemon.state.active?.stage === 'build-review');
    const task = f.daemon.state.active!;
    const save = f.queue.save.bind(f.queue);
    f.queue.save = async state => {
      if (state.active?.stage === 'validate') throw new Error('Daemon stopping');
      await save(state);
    };
    await expect(f.daemon.tick()).rejects.toThrow('Daemon stopping');
    const before = (await f.queue.load()).active!;
    expect(before.stage).toBe('build-review');
    expect(before.reviewProgress?.attempts[0].original).toMatchObject({
      status: 'completed', answerSource: 'final-answer-file', outcome: 'APPROVE',
    });
    if (changed) await writeFile(join(task.worktree, 'file.ts'), 'Changed after review');
    f.queue.save = save;
    const restarted = new Daemon(f.daemonOptions); await restarted.init(); await restarted.tick();
    expect(restarted.state.active?.run?.reviews).toHaveLength(1);
    if (changed) {
      expect(restarted.state.active?.stage).toBe('re-review');
      expect(restarted.state.active?.run?.approval).toBeUndefined();
      await restarted.tick();
      expect(restarted.state.active?.run?.reviews).toHaveLength(2);
      expect(restarted.state.active?.reviewProgress?.key).not.toBe(before.reviewProgress?.key);
    }
    expect(restarted.state.active?.stage).toBe(changed ? 'review-fix' : 'validate');
    expect(f.calls.filter(c => /-(build-review|re-review)-\d+-\d+-/.test(c.log))).toHaveLength(changed ? 2 : 1);
  });
  it('parks an interrupted clarification after restart without seeking another approval', async () => {
    const f = await fixture({ answers: { 'build-review': ['Inspection in progress', 'VERDICT: APPROVE'] } });
    await enqueue(f.queue);
    await until(f.daemon, () => f.daemon.state.active?.stage === 'build-review');
    const save = f.queue.save.bind(f.queue);
    let interrupted = false;
    f.queue.save = async state => {
      await save(state);
      if (!interrupted && state.active?.reviewProgress?.attempts[0]?.clarification?.status === 'issued') {
        interrupted = true; throw new Error('Daemon stopping');
      }
    };
    await expect(f.daemon.tick()).rejects.toThrow('Daemon stopping');
    f.queue.save = save;
    const restarted = new Daemon(f.daemonOptions); await restarted.init(); await restarted.tick();
    expect(restarted.state.active?.stage).toBe('failed');
    expect(f.calls.filter(c => /-build-review-\d+-\d+-/.test(c.log))).toHaveLength(1);
    expect(restarted.state.active?.reviewProgress?.attempts[0].clarification?.outcome).toContain('consumed');
  });
});

describe('legacy archival compatibility', () => {
  it('reuses a matching legacy summary while recovering its moved task', async () => {
    const f = await terminalFixture();
    await rename(f.source, f.destination);
    const summary = `# ${f.task.title}\n\n${f.task.summary}\n\nBranch: ${f.task.branch}\nPR: none\nWorktree: ${f.task.worktree}\n`;
    await writeFile(f.summary, summary);
    await f.daemon.tick();
    expect(f.daemon.state.active).toBeUndefined();
    expect(await readFile(f.summary, 'utf8')).toBe(summary);
  });
  it('fails closed if a legacy archive lacks the explicit branch in the checkpoint', async () => {
    const f = await terminalFixture();
    await rename(f.source, f.destination);
    f.task.branch = 'custom/branch';
    await f.queue.save(f.daemon.state);
    await expect(f.queue.finish(f.daemon.state)).rejects.toThrow('legacy task identity');
    expect(await readFile(f.destination, 'utf8')).toBe(ticket('AGMJ-05A', 'Terminal task'));
  });
});

describe('legacy audit recovery', () => {
  it('validates the deterministic audit Markdown against its terminal checkpoint', async () => {
    const f = await terminalFixture();
    f.task.kind = 'audit'; f.task.body = 'Audit blueprint'; f.task.auditAt = 10;
    f.daemon.state.auditedThrough = 10;
    await writeFile(f.source, `# ${f.task.title}\n\n${f.task.body}\n`);
    await f.queue.save(f.daemon.state);
    await rename(f.source, f.destination);
    await f.queue.finish(f.daemon.state);
    expect(f.daemon.state.active).toBeUndefined();
    expect(f.daemon.state.auditedThrough).toBe(10);
  });
});

describe('empty task archival', () => {
  it('preserves an empty original task when its linked archive disappears before validation', async () => {
    const f = await terminalFixture();
    await writeFile(f.source, '');
    vi.mocked(link).mockImplementation(async (source, destination) => {
      await actualFs.link(source, destination);
      if (String(destination) === f.destination) await actualFs.unlink(destination);
    });
    await expect(f.queue.finish(f.daemon.state)).rejects.toThrow('Archive conflict');
    expect(await readFile(f.source, 'utf8')).toBe('');
    expect(f.daemon.state.active?.stage).toBe('failed');
  });
});

it.each(['large patch', 'missing summary'])('blocks API fallback approvals on incomplete evidence (%s)', async reason => {
  const f = await fixture({ answers: {
    'build-review': [{ code: 1, output: 'Codex failed', answer: '' }, 'VERDICT: APPROVE', 'VERDICT: APPROVE'],
  } });
  await enqueue(f.queue);
  await until(f.daemon, () => f.daemon.state.active?.stage === 'build-review');
  // Exercise the evidence-only adapters explicitly. Both deployed choices can inspect the workspace.
  vi.spyOn(stages, 'chains', 'get').mockReturnValue({ ...stages.chains,
    'build-review': [{ model: 'astra63', effort: 'medium' }, { model: 'glm-review' }, { model: 'deepseek-flash', effort: 'high' }],
  });
  if (reason === 'large patch') f.setDiff('한😀'.repeat(50000));
  else delete f.daemon.state.active!.outputs.build;
  await f.daemon.tick();
  expect(f.daemon.state.active).toMatchObject({ stage: 'failed', summary: expect.stringContaining('context_incomplete') });
  expect(f.daemon.state.active?.reviewProgress?.attempts.map(a => a.original.outcome))
    .toEqual(['exit 1', 'context_incomplete']);
  expect(f.calls.some(c => c.log.includes('check-lint'))).toBe(false);
});

describe('r2 decisions, budget and publication', () => {
  const min = 60_000;
  const modelCalls = (calls: Command[], stage: Stage) => calls.filter(c => new RegExp(`-${stage}-\\d+-\\d+-`).test(c.log));
  const suggestions = Array.from({ length: 6 }, (_, index) =>
    ({ id: 'F' + index, location: 'file.ts:5', impact: 'style', next: 'private optional polish ' + index }));

  it('01/11 approves three MUSTs with six private follow-ups and merges the UI ticket once', async () => {
    const response = reply({ ...report(), followups: suggestions });
    const f = await fixture({ answers: { 'design-review': [response], 'build-review': [response] } });
    await enqueue(f.queue);
    await until(f.daemon, () => f.daemon.state.active?.stage === 'done');
    const task = f.daemon.state.active!;
    const path = join(f.queue.root, 'followups', task.id + '.json');
    expect(JSON.parse(await readFile(path, 'utf8'))).toEqual(suggestions);
    expect((await lstat(path)).mode & 0o777).toBe(0o600);
    expect(await readdir(join(f.queue.root, 'inbox'))).toEqual([]);
    expect(await readFile(join(f.queue.root, 'logs', task.id, 'pr-body.md'), 'utf8')).not.toContain('private optional');
    expect(task.run?.checks.map(c => c.label)).toEqual(['lint', 'typecheck', 'test', 'build']);
    expect(f.calls.filter(c => c.args[1] === 'merge')).toHaveLength(1);
    expect((await f.queue.load()).merged?.['AGMJ-05A']).toMatchObject({ state: 'MERGED', head: task.commit, tree: task.validatedTree });
  });

  it('02/04 treats a P2 budget overrun as blocking, ignores line 429 and excludes suggestions from fixes', async () => {
    const f = await fixture({ answers: { 'build-review': [{ ...ok(reply({ ...report(1), followups: suggestions })),
      stderr: '429: const limit = 3;\nHTTP 429 in quoted tools' }] } });
    await enqueue(f.queue);
    await until(f.daemon, () => f.daemon.state.active?.stage === 're-review');
    expect(modelCalls(f.calls, 'build-review')).toHaveLength(1);
    const fix = modelCalls(f.calls, 'review-fix')[0].input!.text;
    expect(fix).toContain('exceeds cap');
    expect(fix).not.toContain('private optional');
  });

  it.each(['incomplete', 'contradiction', 'one line', 'duplicate JSON', 'wrong version', 'missing MUST', 'unknown', 'extra key'])(
    '03 parks %s after one full correction, without a fix or alternate approval', async kind => {
      const invalid = {
        incomplete: reply({ ...report(), complete: false }), contradiction: changes.replace('CHANGES', 'APPROVE'),
        'one line': 'VERDICT: APPROVE', 'duplicate JSON': approve + '\n' + approve,
        'wrong version': approve.replace('fixture', 'other'), 'missing MUST': reply({ ...report(), must: report().must.slice(1) }),
        unknown: approve.replace('PASS', 'UNKNOWN'), 'extra key': approve.replace('"complete":true', '"complete":false,"complete":true'),
      }[kind]!;
      const f = await fixture({ answers: { 'build-review': [invalid, invalid, approve] } });
      await enqueue(f.queue);
      await until(f.daemon, () => f.daemon.state.active?.stage === 'failed');
      expect(f.daemon.state.active?.summary).toContain('PARKED_REVIEW');
      expect(modelCalls(f.calls, 'build-review')).toHaveLength(2);
      expect(modelCalls(f.calls, 'review-fix')).toHaveLength(0);
      expect(f.calls.some(c => c.bin === 'gh')).toBe(false);
    });

  it('05 persists progress across restarts and allows only four fixes and five build decisions', async () => {
    const f = await fixture({ answers: { 'build-review': [reply(report(4))],
      're-review': [3, 2, 1, 0].map(n => reply(report(n, n + 1))) } });
    await enqueue(f.queue);
    let daemon = f.daemon;
    for (let n = 1; n <= 4; n++) {
      await until(daemon, () => daemon.state.active?.stage === 'review-fix' && daemon.state.active.round === n);
      daemon = new Daemon(f.daemonOptions); await daemon.init();
      expect(daemon.state.active?.run?.reviews).toHaveLength(n);
    }
    await until(daemon, () => daemon.state.active?.stage === 'done');
    expect(modelCalls(f.calls, 'review-fix')).toHaveLength(4);
    expect(daemon.state.active?.run?.fixes?.map(fix => fix.round)).toEqual([1, 2, 3, 4]);
    expect(daemon.state.active?.run?.reviews).toHaveLength(5);
    expect(daemon.state.active?.run?.calls).toBe(12);
  });

  it.each(['new root', 'design', 'no reduction', 'limit'])('06 stops on %s and preserves evidence', async reason => {
    const last = report(2, 3);
    if (reason === 'new root') last.blockers.push({ ...report(1).blockers[0], id: 'new', severity: 'P1' });
    if (reason === 'design') last.designChange = true;
    const reviews = reason === 'limit' ? [4, 3, 2, 1].map(n => reply(report(n, n + 1))) :
      [reply(report(3, 4)), reply(reason === 'no reduction' ? report(3, 3) : last)];
    const f = await fixture({ answers: { 'build-review': [reply(report(reason === 'limit' ? 5 : 4))], 're-review': reviews } });
    await enqueue(f.queue);
    await until(f.daemon, () => f.daemon.state.active?.stage === 'failed');
    const task = f.daemon.state.active!;
    expect(task.summary).toContain(reason === 'limit' ? 'PARKED_LIMIT' : 'PARKED_SPLIT');
    expect(task.round).toBe(reason === 'limit' ? 4 : 2);
    await f.daemon.tick();
    expect(await readFile(join(f.queue.root, 'parked', task.id + '.json'), 'utf8')).toContain('exceeds cap');
    expect(f.calls.some(c => c.args[0] === 'push')).toBe(false);
  });

  it('08 parks the exact interrupted edit checkpoint before starting another model', async () => {
    const f = await fixture();
    await enqueue(f.queue);
    await until(f.daemon, () => f.daemon.state.active?.stage === 'build');
    const task = f.daemon.state.active!;
    const execute = f.daemon.options.execute;
    // The runner can be interrupted between writing the code and returning a response.
    f.daemonOptions.execute = async command => {
      if (command.log.includes('-build-0-')) {
        await writeFile(join(task.worktree, 'file.ts'), 'partial implementation');
        throw new Error('Daemon stopping');
      }
      return execute(command);
    };
    await expect(f.daemon.tick()).rejects.toThrow('Daemon stopping');
    expect((await f.queue.load()).active?.run?.writing).toBe('build');
    f.daemonOptions.execute = execute;
    const restarted = new Daemon(f.daemonOptions);
    await restarted.init();
    expect(restarted.state.active).toBeUndefined();
    expect(await readFile(join(task.worktree, 'file.ts'), 'utf8')).toBe('partial implementation');
    const record = JSON.parse(await readFile(join(f.queue.root, 'parked', task.id + '.json'), 'utf8'));
    expect(record.summary).toContain('interrupted model write');
    expect(record.run.calls).toBe(3);
    expect(f.calls.some(c => c.args[1] === 'remove')).toBe(false);
  });

  it('counts startup parking toward --once even with another eligible ticket', async () => {
    const f = await fixture();
    await enqueue(f.queue);
    await enqueue(f.queue, ticket('AGMJ-01A'), '002.md');
    await until(f.daemon, () => f.daemon.state.active?.stage === 'build');
    const task = f.daemon.state.active!;
    task.run!.writing = 'build';
    await f.queue.save(f.daemon.state);
    const once = new Daemon({ ...f.daemonOptions, once: true });
    await once.init();
    expect(once.state.active).toBeUndefined();
    expect(await readdir(join(f.queue.root, 'parked'))).toEqual([task.id + '.json']);
    expect(await once.tick()).toBeGreaterThan(0);
    expect(once.state.active).toBeUndefined();
    expect(await readdir(join(f.queue.root, 'inbox'))).toEqual(['002.md']);
    const next = new Daemon({ ...f.daemonOptions, once: true });
    await next.init();
    await next.tick();
    expect(next.state.active?.title).toContain('AGMJ-01A');
  });

  it('stops --once after one normal automatic merge and leaves the newly eligible ticket in place', async () => {
    const f = await fixture();
    await enqueue(f.queue);
    await enqueue(f.queue, ticket('AGMJ-05B'), '002.md');
    const once = new Daemon({ ...f.daemonOptions, once: true });
    await once.init();
    await until(once, () => once.state.mergedPrs === 1);
    await once.tick();
    expect(await once.tick()).toBeGreaterThan(0);
    expect(once.state.active).toBeUndefined();
    expect(await readdir(join(f.queue.root, 'inbox'))).toEqual(['002.md']);
    expect(f.calls.filter(c => c.args[1] === 'merge')).toHaveLength(1);
  });

  it.each([44, 45])('07 requires 45 minutes for a new fix, with %i remaining', async remaining => {
    let now = 0;
    const f = await fixture({ now: () => now, answers: { 'build-review': [changes] } });
    await enqueue(f.queue);
    await until(f.daemon, () => f.daemon.state.active?.stage === 'build-review');
    now = (120 - remaining) * min;
    await f.daemon.tick(); await f.daemon.tick();
    const fixes = modelCalls(f.calls, 'review-fix');
    expect(fixes).toHaveLength(remaining === 45 ? 1 : 0);
    if (remaining === 45) expect(fixes[0].timeoutMs).toBe(25 * min);
    else expect(f.daemon.state.active).toBeUndefined();
  });

  it.each([90, 100, 120])('07 persists clock, warns and reserves publication time at %i active minutes', async minutes => {
    let now = 0;
    const f = await fixture({ now: () => now });
    await enqueue(f.queue);
    await until(f.daemon, () => f.daemon.state.active?.stage === 'design');
    now = minutes * min;
    const restarted = new Daemon(f.daemonOptions); await restarted.init(); await restarted.tick();
    expect((await f.queue.load()).active?.run?.warnedAt).toBe(now);
    const calls = modelCalls(f.calls, 'design');
    expect(calls).toHaveLength(minutes === 90 ? 1 : 0);
    if (minutes === 90) expect(calls[0].timeoutMs).toBe(10 * min);
    else expect(restarted.state.active?.summary).toContain('PARKED_TIMEOUT');
  });

  it('07 charges quota wait to elapsed time only and never resets the 180 minute deadline', async () => {
    let now = 0;
    const denied = { code: 1, output: '', stderr: 'quota resets in 2 hours', answer: '' };
    const f = await fixture({ now: () => now, answers: { design: [denied, denied, denied, denied, 'design'] } });
    await enqueue(f.queue);
    await until(f.daemon, () => !!f.daemon.state.active?.wakeAt);
    now = 130 * min;
    const restarted = new Daemon(f.daemonOptions); await restarted.init(); await restarted.tick();
    expect(restarted.state.active?.run?.quotaMs).toBe(120 * min);
    expect(modelCalls(f.calls, 'design').at(-1)?.timeoutMs).toBe(30 * min);
    now = 180 * min;
    const again = new Daemon(f.daemonOptions); await again.init(); await again.tick();
    expect(again.state.active?.summary).toContain('PARKED_TIMEOUT');
    expect(modelCalls(f.calls, 'design-review')).toEqual([]);
  });

  it('resumes when the first quota reset passes during the remaining fallback calls', async () => {
    let now = 0;
    const quota = (seconds: number) => ({ code: 1, output: '', stderr: 'quota resets in ' + seconds + ' seconds', answer: '' });
    const f = await fixture({ now: () => now, answers: { design: [quota(1), quota(60), quota(60), quota(60), 'design'] } });
    const execute = f.daemonOptions.execute;
    f.daemonOptions.execute = command => {
      if (command.log.includes('-design-0-')) now += 1000;
      return execute(command);
    };
    await enqueue(f.queue);
    await until(f.daemon, () => !!f.daemon.state.active?.wakeAt);
    expect(modelCalls(f.calls, 'design')).toHaveLength(4);
    const restarted = new Daemon(f.daemonOptions);
    await restarted.init();
    await restarted.tick();
    expect(restarted.state.active?.stage).toBe('design-review');
    expect(restarted.state.active?.run?.quotaMs).toBe(0);
    expect(restarted.state.active?.run?.waitSince).toBeUndefined();
    expect(restarted.state.active?.wakeAt).toBeUndefined();
    expect(modelCalls(f.calls, 'design')).toHaveLength(5);
  });
  it('still rejects a clock rollback into active work before the quota wait', async () => {
    let now = 0;
    const quota = { code: 1, output: '', stderr: 'quota resets in 2 minutes', answer: '' };
    const f = await fixture({ now: () => now, answers: { design: Array(4).fill(quota) } });
    await enqueue(f.queue);
    await until(f.daemon, () => f.daemon.state.active?.stage === 'design');
    now = 2 * min;
    await f.daemon.tick();
    now = min;
    await f.daemon.tick();
    expect(f.daemon.state.active?.summary).toContain('PARKED_TIME: invalid ticket clock');
    expect(f.daemon.state.active?.run?.quotaMs).toBe(0);
  });

  it.each(['publish', 'merge'])('07 issues no new %s after deadline', async stage => {
    let now = 0;
    const f = await fixture({ now: () => now });
    await enqueue(f.queue);
    await until(f.daemon, () => f.daemon.state.active?.stage === stage);
    const count = f.calls.length;
    now = 120 * min;
    await f.daemon.tick();
    expect(f.daemon.state.active?.summary).toContain('PARKED_TIMEOUT');
    expect(f.calls.slice(count).filter(c => c.args.includes('push') || c.args.includes('merge') || c.args.includes('create'))).toEqual([]);
  });

  it.each(['third fix', 'approval'])('rejects deletion presented as verified progress toward %s', async target => {
    const remaining = target === 'third fix' ? 1 : 0;
    const broken = report(remaining, 2);
    broken.prior[0].evidence = 'Deleted the reproduction checks instead of resolving them.';
    const deleted = reply(broken).replace(JSON.stringify(broken.prior[0].fixed), JSON.stringify(remaining ? ['C1'] : ['C0', 'C1']));
    const f = await fixture({ answers: {
      'build-review': [reply(report(3))], 're-review': [reply(report(2, 3)), deleted, deleted],
    } });
    await enqueue(f.queue);
    await until(f.daemon, () => f.daemon.state.active?.stage === 're-review' && f.daemon.state.active.round === 2);
    await f.daemon.tick();
    expect(f.daemon.state.active?.stage).toBe('failed');
    expect(f.daemon.state.active?.summary).toContain('PARKED_REVIEW');
    expect(f.daemon.state.active?.run?.reviews).toHaveLength(2);
    expect(modelCalls(f.calls, 'review-fix')).toHaveLength(2);
  });

  it.each(['missing prior', 'deleted', 'renamed', 'method', 'empty proof', 'missing check evidence',
    'different fixed method', 'renamed fixed check', 'duplicate proof', 'unverified result'])('03/12 rejects %s on re-review', async reason => {
    const broken = report(1, 2);
    const fixed = broken.prior[0].fixed[0];
    if (reason === 'missing check evidence') fixed.evidence = ' ';
    if (reason === 'different fixed method') fixed.method = 'an easier check';
    if (reason === 'renamed fixed check') fixed.id = 'replacement';
    if (reason === 'duplicate proof') broken.prior[0].fixed.push(fixed);
    if (reason === 'unverified result') Object.assign(fixed, { result: 'DELETED' });
    if (reason === 'missing prior') broken.prior = [];
    if (reason === 'deleted') broken.prior[0].fixed = [];
    if (reason === 'renamed') broken.blockers[0].check[0].id = 'other';
    if (reason === 'method') broken.blockers[0].check[0].method = 'easier';
    if (reason === 'empty proof') broken.prior[0].evidence = ' ';
    const f = await fixture({ answers: { 'build-review': [reply(report(2))], 're-review': [reply(broken), reply(broken)] } });
    await enqueue(f.queue);
    await until(f.daemon, () => f.daemon.state.active?.stage === 'failed');
    expect(f.daemon.state.active?.summary).toContain('PARKED_REVIEW');
    expect(f.daemon.state.active?.round).toBe(1);
  });

  it('13 requires approval of the revised design before coding', async () => {
    const f = await fixture({ answers: { 'design-review': [changes, reply(report(1, 1))] } });
    await enqueue(f.queue);
    await until(f.daemon, () => f.daemon.state.active?.stage === 'failed');
    expect(modelCalls(f.calls, 'design-revise')).toHaveLength(1);
    expect(modelCalls(f.calls, 'design-review')).toHaveLength(2);
    expect(modelCalls(f.calls, 'build')).toHaveLength(0);
  });
});

describe('r2 prerequisites and automatic verification (09, 10, 11, 14)', () => {
  const proof = (id: string) => ({
    policy: 'agmj-r2' as const, ticket: id, state: 'MERGED' as const, base: 'main' as const,
    baseOid: 'a'.repeat(40), commit: 'c'.repeat(40), tree: 'b'.repeat(40), head: 'c'.repeat(40),
    mergeCommit: 'e'.repeat(40), review: 'd'.repeat(64), pr: 'https://github.com/SUNBURN-Golden/geunbon-baby/pull/1',
  });
  it('skips unknown and legacy IDs, duplicates, audit proposals and unsatisfied dependencies', async () => {
    const { queue, daemon } = await fixture();
    const held = ['original', 'AGMJ-01', 'AGMJ-02', 'AGMJ-03', 'AGMJ-04', 'AGMJ-05', 'AGMJ-06',
      'AGMJ-05AA', 'AGMJ-01A][AGMJ-02', 'AGMJ-06A', 'AGMJ-04A'];
    for (const [i, id] of held.entries()) await enqueue(queue, ticket(id), i + '.md');
    await enqueue(queue, '# Unregistered fix\nfix', 'audit-000010-fix-01.md');
    await enqueue(queue, '# [AGMJ-05A] without IDs\nno MUSTs', 'no-must.md');
    await enqueue(queue, '- M1 No title', '[AGMJ-05A] title.md');
    await enqueue(queue, ticket('AGMJ-05A'), 'zz.md');
    await daemon.tick();
    expect(daemon.state.active?.title).toContain('[AGMJ-05A]');
    expect(Object.keys(daemon.state.held!)).toHaveLength(held.length + 3);
    expect(Object.keys(dependencies)).toHaveLength(21);
  });
  it.each(['AGMJ-04A', 'AGMJ-06A'])('requires every merge, including correct PR head, before %s', async id => {
    const { queue, daemon } = await fixture();
    await enqueue(queue, ticket(id));
    const state = daemon.state;
    const deps = dependencies[id];
    state.merged = Object.fromEntries(deps.map(dep => [dep, proof(dep)]));
    for (const dep of deps) {
      delete state.merged[dep];
      await writeFile(join(queue.root, 'done', dep + '.summary.md'), 'done');
      expect(await queue.claim(state)).toBeUndefined();
      state.merged[dep] = { ...proof(dep), head: '9'.repeat(40) };
      expect(await queue.claim(state)).toBeUndefined();
      state.merged[dep] = proof(dep);
    }
    expect((await queue.claim(state))?.title).toContain(id);
  });
  it('auto-merges approved price, expiry, budget and receipt work once despite lost responses', async () => {
    const f = await fixture({ lostResponse: true });
    f.daemon.state.merged = { 'AGMJ-01A': proof('AGMJ-01A') };
    await enqueue(f.queue, ticket('AGMJ-02A', '가격 마감 승인 인증 예산 영수증 마이그레이션 배포 병합 정책'));
    await until(f.daemon, () => f.daemon.state.active?.stage === 'done');
    expect(f.daemon.state.active?.run?.checks).toHaveLength(4);
    for (const op of ['push', 'create', 'merge']) expect(f.calls.filter(c => c.args.includes(op))).toHaveLength(1);
    expect(f.daemon.state.merged?.['AGMJ-02A']?.state).toBe('MERGED');
  });
  it.each(['foreignPr', 'mergedParent', 'mergedTree'])('withholds prerequisite proof on mismatched %s', async kind => {
    const f = await fixture({ [kind]: kind === 'foreignPr' ? true : '0'.repeat(40) });
    await enqueue(f.queue);
    await until(f.daemon, () => f.daemon.state.active?.stage === 'failed');
    expect(f.daemon.state.active?.summary).toMatch(/Unexpected PR|differs from approval/);
    expect(f.daemon.state.mergedPrs).toBe(0);
    expect(f.daemon.state.merged).toBeUndefined();
    expect(f.calls.filter(c => c.args[1] === 'merge')).toHaveLength(kind === 'foreignPr' ? 0 : 1);
  });
  it('recovers a confirmed merge when saving the terminal checkpoint was interrupted', async () => {
    const f = await fixture();
    await enqueue(f.queue);
    await until(f.daemon, () => f.daemon.state.active?.stage === 'merge');
    const save = f.queue.save.bind(f.queue);
    f.queue.save = async state => {
      if (state.active?.stage === 'done') throw new Error('disk full');
      await save(state);
    };
    await expect(f.daemon.tick()).rejects.toThrow('disk full');
    f.queue.save = save;
    expect((await f.queue.load()).active?.stage).toBe('merge');
    const restarted = new Daemon(f.daemonOptions);
    await restarted.init(); await restarted.tick();
    expect(restarted.state.mergedPrs).toBe(1);
    expect(f.calls.filter(c => c.args[1] === 'merge')).toHaveLength(1);
  });
  it.each([
    ['merge', 120, 0], ['merge', 180, 90], ['publish', 180, 90],
  ] as const)('reconciles an already merged PR from %s at minute %i without new writes', async (stage, minutes, quota) => {
    let now = 0;
    const f = await fixture({ now: () => now });
    await enqueue(f.queue);
    await enqueue(f.queue, ticket('AGMJ-05B'), '002.md');
    await until(f.daemon, () => f.daemon.state.active?.stage === 'publish');
    const beforePublish = await f.queue.load();
    await f.daemon.tick();
    f.setMerged();
    const saved = stage === 'publish' ? beforePublish : await f.queue.load();
    saved.active!.run!.quotaMs = quota * 60_000;
    await f.queue.save(saved);
    const start = f.calls.length;
    now = minutes * 60_000;
    const restarted = new Daemon(f.daemonOptions);
    await restarted.init();
    await restarted.tick();
    expect(f.calls.slice(start).filter(c => c.bin === 'gh').map(c => c.args[1])).toEqual(['list']);
    expect(f.calls.slice(start).some(c => c.args.includes('push') || c.input || c.bin === 'npm')).toBe(false);
    expect(restarted.state.active?.stage).toBe('done');
    expect(restarted.state.merged?.['AGMJ-05A']).toMatchObject({ state: 'MERGED', head: saved.active!.commit });
    const again = new Daemon(f.daemonOptions);
    await again.init();
    await again.tick();
    expect(again.state.mergedPrs).toBe(1);
    expect(await f.queue.scan(again.state)).toBe('002.md');
  });
  it.each([true, false])('checks the actual squash tree when a merge crosses the deadline (matches=%s)', async matches => {
    let now = 0;
    const f = await fixture({ now: () => now, lostResponse: true, mergedTree: matches ? undefined : '0'.repeat(40) });
    await enqueue(f.queue);
    await until(f.daemon, () => f.daemon.state.active?.stage === 'merge');
    const execute = f.daemonOptions.execute;
    now = 120 * 60_000 - 100;
    f.daemonOptions.execute = command => {
      if (command.bin === 'gh' && command.args[1] === 'merge') {
        expect(command.timeoutMs).toBe(100);
        now += 100;
      }
      return execute(command);
    };
    await f.daemon.tick();
    expect(f.calls.filter(c => c.args[1] === 'merge')).toHaveLength(1);
    expect(f.daemon.state.active?.stage).toBe(matches ? 'done' : 'failed');
    expect(f.daemon.state.mergedPrs).toBe(matches ? 1 : 0);
    if (!matches) {
      expect(f.daemon.state.active?.summary).toContain('differs from approval');
      expect(f.daemon.state.merged).toBeUndefined();
    }
  });
  it('retries a read that timed out at the deadline without repeating the remote write', async () => {
    let now = 0;
    const f = await fixture({ now: () => now });
    await enqueue(f.queue);
    await until(f.daemon, () => f.daemon.state.active?.stage === 'merge');
    f.setMerged();
    const execute = f.daemonOptions.execute;
    const lookups: number[] = [];
    now = 120 * 60_000 - 200;
    f.daemonOptions.execute = command => {
      if (command.bin === 'gh' && command.args[1] === 'list') {
        lookups.push(command.timeoutMs!);
        if (lookups.length === 1) {
          now += 200;
          return Promise.resolve({ ...ok(), code: 124 });
        }
      }
      return execute(command);
    };
    await f.daemon.tick();
    expect(lookups).toEqual([200, 45 * 60_000]);
    expect(f.daemon.state.mergedPrs).toBe(1);
    expect(f.calls.some(c => c.args[1] === 'merge')).toBe(false);
  });
  it.each(['base', 'files', 'PR head', 'during checks'])('automatically repeats review and validation on changes to %s', async change => {
    const f = await fixture({ editDuringCheck: change === 'during checks' });
    await enqueue(f.queue, ticket('AGMJ-01A', '공구가 검증'));
    await until(f.daemon, () => f.daemon.state.active?.stage === (change === 'PR head' ? 'merge' :
      change === 'during checks' ? 'validate' : 'publish'));
    const task = f.daemon.state.active!;
    const oldKey = task.run?.approval?.key;
    if (change === 'base') f.setMain('f'.repeat(40));
    if (change === 'files') await writeFile(join(task.worktree, 'file.ts'), 'new code');
    if (change === 'PR head') f.setRemote('d'.repeat(40));
    const start = f.calls.length;
    await f.daemon.tick();
    expect(task.stage).toBe('re-review');
    expect(task.run?.approval).toBeUndefined();
    expect(task.validatedTree).toBeUndefined();
    expect(f.calls.slice(start).some(c => c.args[0] === 'push' || c.args[1] === 'merge')).toBe(false);
    await until(f.daemon, () => task.stage === 'done');
    expect(task.run?.approval?.key).not.toBe(oldKey);
    expect(task.run?.checks.length).toBe(change === 'during checks' ? 7 : 8);
    if (change === 'files' || change === 'during checks') {
      const prompt = f.calls.find(c => c.log.includes('-re-review-'))?.input?.text;
      expect(prompt).toMatch(/Changed paths since the previous decision.*"file.ts"/);
      expect(prompt).toContain('Tracked diff against origin/main');
    }
    expect(f.calls.filter(c => c.args[1] === 'merge')).toHaveLength(1);
  });
  it('looks up a previously pushed commit and PR before attempting an external write', async () => {
    const f = await fixture();
    await enqueue(f.queue);
    await until(f.daemon, () => f.daemon.state.active?.stage === 'publish');
    const saved = await f.queue.load();
    await f.daemon.tick();
    await f.queue.save(saved); // lost the local checkpoint after PR creation
    const restarted = new Daemon(f.daemonOptions); await restarted.init();
    await until(restarted, () => restarted.state.active?.stage === 'done');
    for (const op of ['push', 'create', 'merge']) expect(f.calls.filter(c => c.args.includes(op))).toHaveLength(1);
  });
});

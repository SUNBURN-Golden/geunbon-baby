import { readFile, readlink, lstat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { activeHold, oid, ticketId } from './dependencies';
import { budget, commandBudget, COMMAND_LIMIT, FIX_WINDOW, MINUTE, startRun } from './budget';
import { parseReview, stopFix, type Review } from './review-policy';
import { preserve } from './preserve';
import { fallback } from './fallback';
import { Queue, atomicWrite, exists } from './queue';
import { chains, isReview, readOnly } from './stages';
import { promptFor, reviewPrompt, reviewScope } from './prompts';
import { buildReviewEvidence, REVIEW_CONTEXT_BYTES, safeParents } from './review-context';
import { cleanupWorktree } from './worktrees';
import { prepareWorktree } from './prepare-worktree';
import type { Command, Execute, ModelsConfig, Result, Run, Stage, State, Task } from './types';

const REPOSITORY = 'SUNBURN-Golden/geunbon-baby';
interface PullRequest {
  url: string; state: string; headRefOid: string; headRefName: string; isCrossRepository: boolean;
  baseRefName: string; baseRefOid: string; mergeCommit?: { oid: string };
}
export interface DaemonOptions {
  repo: string;
  queue: Queue;
  config: ModelsConfig;
  execute: Execute;
  blueprint?: string;
  once?: boolean;
  now?: () => number;
  unknownResetMs?: number;
}

export class Daemon {
  state!: State;
  private completed = false;
  private commonDir = '';
  private readonly now: () => number;
  constructor(readonly options: DaemonOptions) { this.now = options.now ?? Date.now; }
  async init(): Promise<void> {
    await this.options.queue.init();
    this.state = await this.options.queue.load();
    const { queue, execute, repo } = this.options;
    const result = await execute({ bin: 'git', args: ['rev-parse', '--path-format=absolute', '--git-common-dir'],
      cwd: repo, log: join(queue.root, 'logs', 'daemon', 'git-common-dir.log') });
    this.commonDir = result.answer.trim();
    if (result.code || !this.commonDir.startsWith('/')) throw new Error('Cannot resolve shared Git directory');
    await queue.claim(this.state, this.now(), true);
    const task = this.state.active;
    if (task && task.stage !== 'done' && task.stage !== 'failed') {
      const hold = activeHold(this.state, task);
      if (hold || task.run?.writing) {
        await this.fail('PARKED_RESTART: ' + (hold ?? 'interrupted model write'));
        await this.finalize(task);
      }
    }
    await queue.scan(this.state);
  }

  private execute: Execute = async command => {
    const task = this.state.active!;
    return this.options.execute({ ...command, timeoutMs: commandBudget(task, this.now()) });
  };

  // A remote write can finish as its timeout fires. Only PR lookup and
  // merge proof may outlive the ticket, still under the process limit.
  private async reconcile(command: Command) {
    const task = this.state.active!;
    const { remaining } = budget(task, this.now());
    if (remaining > 0) {
      const result = await this.options.execute({ ...command, timeoutMs: Math.min(COMMAND_LIMIT, remaining) });
      if (result.code !== 124 || budget(task, this.now()).remaining > 0) return result;
    }
    return this.options.execute({ ...command, timeoutMs: COMMAND_LIMIT });
  }

  private async modelCall(task: Task, command: Command) {
    const run = task.run!;
    const fix = task.stage === 'review-fix' || task.stage === 'design-revise';
    if (fix && budget(task, this.now()).remaining < FIX_WINDOW) throw new Error('PARKED_TIME: less than 45 minutes remain');
    commandBudget(task, this.now(), true);
    run.calls++;
    if (!readOnly(task.stage)) run.writing = task.stage;
    await this.save();
    const result = await this.options.execute({ ...command, timeoutMs: commandBudget(task, this.now(), true) });
    delete run.writing;
    return result;
  }

  private log(label: string): string {
    const task = this.state.active;
    return join(this.options.queue.root, 'logs', task?.id ?? 'daemon', `${String(task ? ++task.attempts : 0).padStart(5, '0')}-${label}.log`);
  }
  private async command(bin: string, args: string[], cwd: string, label: string,
    mode: 'checked' | 'allow-failure' | 'reconcile' = 'checked'): Promise<Result> {
    const command = { bin, args, cwd, log: this.log(label) };
    const result = mode === 'reconcile' ? await this.reconcile(command) : await this.execute(command);
    if (result.code !== 0 && mode !== 'allow-failure') throw new Error(`${label} failed (exit ${result.code}); see task logs`);
    return result;
  }
  private save(): Promise<void> { return this.options.queue.save(this.state); }
  private async advance(stage: Stage): Promise<void> {
    this.state.active!.stage = stage;
    delete this.state.active!.wakeAt;
    await this.save();
  }
  private async fail(summary: string): Promise<void> {
    const task = this.state.active!;
    task.lastStage = task.stage;
    task.summary = this.options.queue.scrub(summary);
    if (task.kind === 'audit') {
      const report = join(this.options.queue.root, 'audits', `${task.id}.md`);
      const previous = await exists(report) ? await readFile(report, 'utf8') : '';
      await atomicWrite(report, `${previous}\n# Audit failed\n\n${task.summary}\n`);
      // Record this scheduled attempt; a broken provider must not create an infinite audit loop.
      if (task.auditAt === this.state.auditedThrough + 10) this.state.auditedThrough = task.auditAt;
    }
    await this.advance('failed');
  }
  private async finalize(task: Task) {
    try {
      if (task.stage === 'failed') {
        await preserve(task, this.options.queue, this.commonDir, this.options.execute);
      } else if (!task.cleanup && !task.finalization) {
        try {
          await cleanupWorktree({ task, queueRoot: this.options.queue.root, repo: this.options.repo,
            commonDir: this.commonDir, execute: this.options.execute, log: label => this.log(label) });
          task.cleanup = { status: 'complete', worktree: task.worktree };
        } catch (error) {
          if ((error as Error).message === 'Daemon stopping') throw error;
          const reason = this.options.queue.scrub((error as Error).message);
          const log = this.log('worktree-cleanup-error');
          // Storage failure must not make diagnostic reporting fatal.
          await atomicWrite(log, reason + '\n').catch(() => {});
          let directory: 'present' | 'absent' | 'unknown' = 'unknown';
          try { await lstat(task.worktree); directory = 'present'; }
          catch (inspectionError) { if ((inspectionError as NodeJS.ErrnoException).code === 'ENOENT') directory = 'absent'; }
          task.cleanup = { status: 'incomplete', reason, log, worktree: task.worktree, directory };
        }
      }
      // Persist outcome before archival; deferred cleanup is never repeated.
      await this.save();
      await this.options.queue.finish(this.state);
      this.completed = true;
      return 0;
    } catch (error) {
      if ((error as Error).message === 'Daemon stopping') throw error;
      const diagnostic = this.options.queue.scrub(`Terminal archival pending for ${task.id}: ${(error as Error).message}`);
      await atomicWrite(this.log('archive-error'), diagnostic + '\n').catch(() => {});
      console.error(diagnostic);
      return 30000;
    }
  }

  async tick(): Promise<number> {
    if (!this.state.active) {
      // Startup can finish parking the one task before the first tick.
      if (this.options.once && this.completed) return 5000;
      const queue = this.options.queue;
      if (!await queue.claim(this.state, this.now(), true)) {
        if (this.state.mergedPrs >= this.state.auditedThrough + 10) await this.scheduleAudit();
        else await queue.claim(this.state, this.now());
      }
      return this.state.active ? 0 : 5000;
    }
    const task = this.state.active;
    if (task.stage === 'done' || task.stage === 'failed') return this.finalize(task);
    try {
      const hold = activeHold(this.state, task);
      if (hold) throw new Error('PARKED_PREREQUISITES: ' + hold);
      const run = task.run!;
      const now = this.now();
      const { active, remaining, wait } = budget(task, now);
      if (active >= 90 * MINUTE && run.warnedAt === undefined) {
        run.warnedAt = now;
        await this.save();
        console.warn('Dev daemon ticket reached 90 active minutes:', task.id);
      }
      if (remaining <= 0) {
        if (task.stage === 'publish' || task.stage === 'merge') {
          const pr = await this.findPr(task);
          if (pr?.state === 'MERGED') {
            await this.confirm(task, pr);
            return 0;
          }
        }
        throw new Error('PARKED_TIMEOUT: ticket time exhausted');
      }
      if (task.wakeAt && Date.parse(task.wakeAt) > now) return Math.min(30000, remaining, Date.parse(task.wakeAt) - now);
      if (run.waitSince !== undefined) {
        run.quotaMs += wait;
        delete run.waitSince;
        delete task.wakeAt;
        await this.save();
      }
      switch (task.stage) {
        case 'prepare': await this.prepare(task); break;
        case 'validate': await this.validate(task); break;
        case 'commit': await this.commit(task); break;
        case 'publish': await this.publish(task); break;
        case 'merge': await this.merge(task); break;
        case 'audit-enqueue': await this.completeAudit(task, task.outputs.audit!); break;
        default:
          if (!chains[task.stage]) throw new Error(`Unknown persisted stage: ${task.stage}`);
          await this.modelStage(task);
      }
    } catch (error) {
      // If the terminal checkpoint failed, retry or reload it. A confirmed
      // merge must never be reclassified as a failed implementation.
      if ((error as Error).message === 'Daemon stopping' || this.state.active?.stage === 'done') throw error;
      await this.fail((error as Error).message);
    }
    return 0;
  }
  private async scheduleAudit(): Promise<void> {
    const auditAt = this.state.auditedThrough + 10;
    const id = `audit-${String(auditAt).padStart(6, '0')}`;
    const task: Task = { id, file: `${id}.md`, title: `Blueprint audit after ${auditAt} merged PRs`,
      body: 'Audit the blueprint, README, site structure and separate crawler. Recommend concrete fix tasks.',
      branch: `dev-daemon/${id}`, worktree: join(this.options.queue.root, 'worktrees', id), kind: 'audit',
      stage: 'prepare', round: 0, outputs: {}, attempts: 0, run: startRun(this.now()), auditAt };
    // Persist intent before creating its markdown; restart can reconstruct the latter.
    this.state.active = task;
    await this.save();
    await atomicWrite(join(this.options.queue.root, 'running', task.file), `# ${task.title}\n\n${task.body}\n`);
  }
  private async prepare(task: Task): Promise<void> {
    if (task.kind === 'audit' && !await exists(join(this.options.queue.root, 'running', task.file))) {
      await atomicWrite(join(this.options.queue.root, 'running', task.file), `# ${task.title}\n\n${task.body}\n`);
    }
    await prepareWorktree({ task, repo: this.options.repo, commonDir: this.commonDir,
      execute: this.execute, log: label => this.log(label), scrub: this.options.queue.scrub, now: this.now });
    await this.checkBranch(task);
    const base = (await this.command('git', ['rev-parse', 'HEAD'], task.worktree, 'initial-base')).answer.trim();
    if (!oid(base)) throw new Error('Cannot identify task base');
    task.run!.originalBase = task.run!.base = base;
    if (task.kind === 'task') await this.command('npm', ['ci', '--include=dev', '--no-audit', '--no-fund'], task.worktree, 'npm-ci');
    await this.advance(task.kind === 'audit' ? 'audit' : 'design');
  }
  private async checkBranch(task: Task): Promise<void> {
    const branch = await this.command('git', ['branch', '--show-current'], task.worktree, 'verify-branch');
    if (branch.answer.trim() !== task.branch) throw new Error('Task worktree branch changed unexpectedly');
  }
  private async fingerprint(task: Task, baseline?: string, hashes?: Map<string, string>): Promise<string> {
    const digest = createHash('sha256');
    const head = await this.command('git', ['rev-parse', 'HEAD'], task.worktree, 'review-head');
    digest.update(baseline ?? head.answer.trim());
    // Hash final file content regardless of staging, so interruption after
    // git add does not invalidate an otherwise identical reviewed worktree.
    const files = await this.command('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], task.worktree, 'review-files');
    const listing = await this.command('git', ['ls-tree', '-r', '--name-only', '-z', baseline ?? 'HEAD'], task.worktree, 'review-baseline');
    const names = (result: Result) => {
      const text = result.stdout ?? result.answer;
      if (result.stdoutTruncated || (text && !text.endsWith('\0')) || /\ufffd|\[REDACTED/.test(text)) {
        throw new Error('PARKED_REVIEW: incomplete fingerprint paths');
      }
      return new Set(text.split('\0').filter(Boolean));
    };
    const eligible = names(files);
    const baselinePaths = names(listing);
    const paths = new Set([...eligible, ...baselinePaths]);
    for (const file of [...paths].sort()) {
      const path = resolve(task.worktree, file);
      if (!await safeParents(task.worktree, file)) throw new Error('Unexpected review path');
      try {
        const info = await lstat(path);
        if (!info.isFile() && !info.isSymbolicLink()) throw new Error('Review cannot fingerprint this file type');
        const bytes = info.isSymbolicLink() ? await readlink(path, { encoding: 'buffer' }) : await readFile(path);
        const hash = createHash('sha256').update(String(info.mode) + '\0').update(bytes).digest('hex');
        hashes?.set(file, hash);
        digest.update(file + '\0' + String(eligible.has(file)) + '\0' + hash + '\0');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        if (baselinePaths.has(file)) digest.update(file + '\0deleted\0');
      }
    }
    return digest.digest('hex');
  }
  private async modelStage(task: Task): Promise<void> {
    const { stage } = task;
    const run = task.run!;
    commandBudget(task, this.now(), true);
    const buildReview = stage === 'build-review' || stage === 're-review';
    if (buildReview && run.reviews.length >= 5) throw new Error('PARKED_LIMIT: five build decisions');
    let blueprint: string;
    try { blueprint = await readFile(this.options.blueprint ?? '/workspace/agamajung/TASK.md', 'utf8'); }
    catch { throw new Error('Blueprint TASK.md cannot be read'); }
    await this.checkBranch(task);
    if (buildReview) await this.refreshBase(task);
    const hashes = new Map<string, string>();
    const before = readOnly(stage) ? await this.fingerprint(task, undefined, hashes) : undefined;
    const version = createHash('sha256').update(JSON.stringify([task.id, task.body, stage, task.round, before,
      run.base, run.reviews.length, task.outputs['design-revise'] ?? task.outputs.design])).digest('hex');
    const scope = reviewScope(task, version);
    let changes;
    let reviewedPaths: Run['reviewedPaths'];
    if (buildReview) {
      const fixed = reviewPrompt(task, blueprint, { text: '', bytes: 0, complete: true, omissions: [] }, scope);
      const maxBytes = REVIEW_CONTEXT_BYTES - fixed.bytes - 512;
      if (maxBytes < 256) throw new Error('PARKED_REVIEW: prompt_too_large');
      changes = await buildReviewEvidence({ maxBytes, cwd: task.worktree, execute: this.execute,
        changes: paths => {
          reviewedPaths = Object.fromEntries(paths.map(path => [path, hashes.get(path) ?? 'deleted']));
          const previous = run.reviewedPaths;
          if (!previous) return '';
          const delta = [...new Set([...Object.keys(previous), ...paths])].sort()
            .filter(path => previous[path] !== reviewedPaths![path]);
          return '\nChanged paths since the previous decision (including reversions): ' + JSON.stringify(delta) + '\n';
        },
        base: run.base, log: label => this.log(label) });
    }
    const invocation = ++task.attempts;
    const prompt = promptFor(task, blueprint, scope) + (changes?.text ?? '');
    const evidence = isReview(stage) ? reviewPrompt(task, blueprint, changes, scope) : undefined;
    if (evidence && evidence.bytes > REVIEW_CONTEXT_BYTES) throw new Error('PARKED_REVIEW: prompt_too_large');
    if (isReview(stage)) {
      const key = createHash('sha256').update(JSON.stringify([version, prompt, evidence, chains[stage], this.options.config])).digest('hex');
      // A restart may have a durable answer but no stage transition yet.
      // Consume it before rotating the key, even if main or config changed.
      if (task.reviewProgress?.pending) {
        const matches = task.reviewProgress.key === key && task.reviewProgress.pending.version === version;
        return this.applyReview(task, matches ? before : undefined);
      }
      if (task.reviewProgress?.key !== key) {
        const previous = task.reviewProgress;
        if (previous?.attempts.length && !previous.applied && !previous.quotaPause) {
          throw new Error('PARKED_REVIEW: review context changed during an unresolved inspection');
        }
        if (previous) (task.reviewHistory ??= []).push(previous);
        task.reviewProgress = { key, cycle: 0, attempts: [] };
      }
      await this.save();
    }
    const pause = (wakeAt: string) => {
      task.wakeAt = wakeAt;
      run.waitSince ??= this.now();
    };
    const result = await fallback({ config: this.options.config, choices: chains[stage]!, prompt,
      cwd: task.worktree, readOnly: readOnly(stage), execute: command => this.modelCall(task, command), now: this.now,
      unknownResetMs: this.options.unknownResetMs, protectedRoots: [this.options.repo, this.commonDir, this.options.queue.root],
      review: isReview(stage) ? { scope, evidence, progress: task.reviewProgress!, save: accepted => {
        if (accepted) task.reviewProgress!.pending = { ...accepted, version, reviewedPaths };
        if (task.reviewProgress?.quotaPause) pause(task.reviewProgress.quotaPause.wakeAt);
        return this.save();
      } } : undefined,
      logPath: (choice, index, phase, cycle) => join(this.options.queue.root, 'logs', task.id, `${String(invocation).padStart(5, '0')}-${stage}-${task.round}-${index}-${choice.model}${phase === 'clarification' ? '-clarification' : ''}-cycle${cycle ?? 0}.log`),
    });
    if (before && before !== await this.fingerprint(task)) throw new Error('PARKED_REVIEW: read-only stage modified worktree');
    if (result.kind === 'pause') { pause(result.wakeAt); task.summary = result.summary; await this.save(); return; }
    if (result.kind === 'failed') { await this.fail(result.summary); return; }
    if (isReview(stage)) return this.applyReview(task, before);
    task.outputs[stage] = this.options.queue.scrub(result.answer);
    delete task.summary;
    switch (stage) {
      case 'design': case 'design-revise': return this.advance('design-review');
      case 'build': return this.advance('build-review');
      case 'review-fix':
        (run.fixes ??= []).push({ round: task.round, summary: task.outputs[stage] });
        return this.advance('re-review');
      case 'audit': return this.advance('audit-enqueue');
    }
  }

  private async applyReview(task: Task, matchingFingerprint?: string) {
    const run = task.run!;
    const progress = task.reviewProgress!;
    const pending = progress.pending;
    const parsed = pending && parseReview(pending.answer, reviewScope(task, pending.version));
    if (!pending || !parsed || parsed.decision !== pending.decision) throw new Error('PARKED_REVIEW: inconsistent decision');
    const { review, decision } = parsed;
    await this.recordFollowups(task, review);
    task.outputs[task.stage] = this.options.queue.scrub(pending.answer);
    delete task.summary;
    // Clear pending in the same checkpoint as the decision and next stage.
    delete progress.pending;
    progress.applied = true;
    if (task.stage === 'design-review') {
      run.designReview = review;
      if (decision === 'APPROVE') return this.advance(matchingFingerprint ? 'build' : 'design-review');
      if (run.designRevisions) return this.fail('PARKED_REVIEW: revised design rejected');
      run.designRevisions++;
      return this.advance('design-revise');
    }
    run.reviews.push(review);
    run.reviewedPaths = pending.reviewedPaths;
    task.verdict = decision;
    if (decision === 'APPROVE') {
      if (!matchingFingerprint) return this.invalidate(task, 'Review context changed before approval was applied');
      task.reviewedFingerprint = matchingFingerprint;
      run.approval = { key: progress.key, base: run.base!, fingerprint: matchingFingerprint, version: review.version };
      return this.advance('validate');
    }
    const stop = stopFix(run.reviews, task.round, budget(task, this.now()).remaining);
    if (stop) return this.fail(stop);
    task.round++;
    return this.advance('review-fix');
  }

  private async recordFollowups(task: Task, review: Review) {
    if (!review.followups.length) return;
    const { queue } = this.options;
    const path = join(queue.root, 'followups', task.id + '.json');
    const previous: Review['followups'] = await exists(path) ? JSON.parse(await readFile(path, 'utf8')) : [];
    const entries = new Map([...previous, ...review.followups].map(item => [item.id, item]));
    await atomicWrite(path, queue.scrub(JSON.stringify([...entries.values()], null, 2)) + '\n');
  }

  private async mainOid(task: Task, mode?: 'reconcile') {
    await this.command('git', ['fetch', 'origin', '+refs/heads/main:refs/remotes/origin/main'], task.worktree, 'refresh-main', mode);
    const main = (await this.command('git', ['rev-parse', '--verify', 'refs/remotes/origin/main^{commit}'],
      task.worktree, 'main-oid', mode)).answer.trim();
    if (!oid(main)) throw new Error('Invalid main commit');
    return main;
  }

  private async refreshBase(task: Task) {
    const run = task.run!;
    const main = await this.mainOid(task);
    if (run.base === main) return;
    // Fast forward while the changes are uncommitted. After publication,
    // prepare a merge without committing it until its tree passes review.
    // Git refuses overlapping local edits. Preserve any unresolved conflict.
    if (run.pendingBase) {
      const pending = await this.command('git', ['rev-parse', '--verify', 'MERGE_HEAD'], task.worktree, 'pending-base', 'allow-failure');
      const head = await this.command('git', ['rev-parse', 'HEAD'], task.worktree, 'resumed-base');
      const conflict = await this.command('git', ['ls-files', '--unmerged'], task.worktree, 'base-conflicts');
      if (main !== run.pendingBase || conflict.answer || (head.answer.trim() !== main && pending.answer.trim() !== main)) {
        throw new Error('PARKED_REVIEW: interrupted or conflicting base update');
      }
    } else {
      run.pendingBase = main;
      await this.save();
      await this.command('git', ['-c', 'core.hooksPath=/dev/null', 'merge', '--no-commit', '--no-overwrite-ignore', main],
        task.worktree, 'integrate-main');
    }
    run.base = main;
    delete run.pendingBase;
    await this.save();
  }

  private async invalidate(task: Task, reason: string) {
    delete task.run!.approval;
    delete task.verdict;
    delete task.reviewedFingerprint;
    delete task.validatedTree;
    delete task.validatedParent;
    delete task.commit;
    task.summary = reason;
    await this.advance('re-review');
  }

  private approval(task: Task) {
    const run = task.run!;
    const approval = run.approval;
    if (task.verdict !== 'APPROVE' || !approval || task.reviewedFingerprint !== approval.fingerprint ||
        approval.base !== run.base || !oid(approval.base) || task.reviewProgress?.key !== approval.key ||
        run.reviews.at(-1)?.version !== approval.version || run.reviews.at(-1)?.blockers.length !== 0) {
      throw new Error('PARKED_REVIEW: missing matching final review');
    }
    return approval;
  }

  private async validate(task: Task) {
    const approval = this.approval(task);
    await this.checkBranch(task);
    if (await this.mainOid(task) !== approval.base || await this.fingerprint(task) !== approval.fingerprint) {
      return this.invalidate(task, 'Base or worktree changed after final review');
    }
    const run = task.run!;
    for (const [label, args] of [['lint', ['run', 'lint']], ['typecheck', ['run', 'typecheck']],
      ['test', ['test']], ['build', ['run', 'build']]] as const) {
      const log = this.log('check-' + label);
      const check: typeof run.checks[number] = { label, log };
      run.checks.push(check);
      await this.save();
      const result = await this.execute({ bin: 'npm', args: [...args], cwd: task.worktree, log });
      check.code = result.code;
      await this.save();
      if (await this.fingerprint(task) !== approval.fingerprint) return this.invalidate(task, 'Content changed during validation');
      if (result.code) throw new Error(`check-${label} failed (exit ${result.code}); see task logs`);
    }
    if (await this.mainOid(task) !== approval.base) return this.invalidate(task, 'Base changed during validation');
    await this.command('git', ['add', '-A'], task.worktree, 'git-add');
    task.validatedTree = (await this.command('git', ['write-tree'], task.worktree, 'validated-tree')).answer.trim();
    task.validatedParent = (await this.command('git', ['rev-parse', 'HEAD'], task.worktree, 'validated-parent')).answer.trim();
    if (await this.fingerprint(task) !== approval.fingerprint) return this.invalidate(task, 'Content changed while staging');
    await this.advance('commit');
  }

  private validated(task: Task) {
    const approval = this.approval(task);
    const checks = task.run!.checks.slice(-4);
    if (!oid(task.validatedTree) || !oid(task.validatedParent) ||
        checks.map(c => c.label).join() !== 'lint,typecheck,test,build' || checks.some(c => c.code !== 0)) {
      throw new Error('Missing validation evidence');
    }
    return approval;
  }

  private async commit(task: Task) {
    const approval = this.validated(task);
    await this.checkBranch(task);
    const tree = (await this.command('git', ['write-tree'], task.worktree, 'check-validated-tree')).answer.trim();
    const unstaged = await this.command('git', ['diff', '--quiet'], task.worktree, 'check-unstaged', 'allow-failure');
    const untracked = await this.command('git', ['ls-files', '--others', '--exclude-standard'], task.worktree, 'check-untracked');
    if (tree !== task.validatedTree || unstaged.code !== 0 || untracked.answer.trim() ||
        await this.mainOid(task) !== approval.base || await this.fingerprint(task, task.validatedParent) !== approval.fingerprint) {
      return this.invalidate(task, 'Base or content changed after validation');
    }
    const head = (await this.command('git', ['rev-parse', 'HEAD'], task.worktree, 'check-commit-head')).answer.trim();
    if (head === task.validatedParent) {
      const diff = await this.command('git', ['diff', '--cached', '--quiet'], task.worktree, 'git-has-changes', 'allow-failure');
      if (diff.code !== 0 && diff.code !== 1) throw new Error('Cannot inspect staged changes');
      const merge = await this.command('git', ['rev-parse', '--verify', '-q', 'MERGE_HEAD'], task.worktree, 'merge-parent', 'allow-failure');
      if (!merge.code && merge.answer.trim() !== approval.base) throw new Error('Unexpected pending merge');
      if (diff.code === 1 || !merge.code) {
        await this.command('git', ['-c', 'core.hooksPath=/dev/null', 'commit', '-m', task.title], task.worktree, 'git-commit');
      }
    }
    // Also covers interruption between commit and checkpoint.
    const commit = (await this.command('git', ['rev-parse', 'HEAD'], task.worktree, 'git-head')).answer.trim();
    const committedTree = (await this.command('git', ['rev-parse', 'HEAD^{tree}'], task.worktree, 'check-committed-tree')).answer.trim();
    const parent = (await this.command('git', ['rev-parse', 'HEAD^'], task.worktree, 'check-commit-parent')).answer.trim();
    if (!oid(commit) || committedTree !== task.validatedTree ||
        (commit !== task.validatedParent && parent !== task.validatedParent)) return this.invalidate(task, 'Commit differs from validation');
    if (commit === approval.base) throw new Error('Task produced no changes to publish');
    await this.command('git', ['merge-base', '--is-ancestor', approval.base, commit], task.worktree, 'base-ancestry');
    task.commit = commit;
    await this.advance('publish');
  }

  private async findPr(task: Task): Promise<PullRequest | undefined> {
    const result = await this.command('gh', ['pr', 'list', '--repo', REPOSITORY, '--head', task.branch,
      '--state', 'all', '--json', 'url,state,headRefOid,headRefName,isCrossRepository,baseRefName,baseRefOid,mergeCommit'],
      task.worktree, 'pr-lookup', 'reconcile');
    const prs = JSON.parse(result.answer) as PullRequest[];
    if (!Array.isArray(prs) || prs.length > 1) throw new Error('Ambiguous PR lookup');
    const pr = prs[0];
    if (prs.length && (!pr || !/^https:\/\/github\.com\/SUNBURN-Golden\/geunbon-baby\/pull\/[1-9]\d*$/.test(pr.url) ||
        pr.baseRefName !== 'main' || pr.isCrossRepository !== false || pr.headRefName !== task.branch ||
        !oid(pr.headRefOid) || !oid(pr.baseRefOid) || !['OPEN', 'MERGED'].includes(pr.state) ||
        (task.pr && pr.url !== task.pr))) throw new Error('Unexpected PR identity, state or base');
    return pr;
  }

  private async publishable(task: Task) {
    const approval = this.validated(task);
    await this.checkBranch(task);
    const head = (await this.command('git', ['rev-parse', 'HEAD'], task.worktree, 'check-publish-head')).answer.trim();
    const dirty = await this.command('git', ['status', '--porcelain'], task.worktree, 'check-publish-clean');
    const tree = (await this.command('git', ['rev-parse', 'HEAD^{tree}'], task.worktree, 'check-publish-tree')).answer.trim();
    if (head !== task.commit || dirty.answer.trim() || tree !== task.validatedTree ||
        await this.fingerprint(task, task.validatedParent) !== approval.fingerprint || await this.mainOid(task) !== approval.base) {
      await this.invalidate(task, 'Base or worktree changed before publication');
      return false;
    }
    return true;
  }

  private async remoteHead(task: Task) {
    const ref = 'refs/heads/' + task.branch;
    const result = await this.command('git', ['ls-remote', '--refs', 'origin', ref], task.worktree, 'published-head');
    if (!result.answer.trim()) return;
    const [head, name] = result.answer.trim().split('\t');
    if (!oid(head) || name !== ref) throw new Error('Ambiguous remote branch');
    return head;
  }

  private async changedPr(task: Task, pr: PullRequest) {
    if (pr.headRefOid !== task.commit) {
      // Never push over an unknown head. Only a fast-forward of this exact
      // PR can be taken into a fresh review without discarding local work.
      if (task.pr !== pr.url || await this.remoteHead(task) !== pr.headRefOid) throw new Error('Unexpected remote branch');
      await this.command('git', ['fetch', 'origin', 'refs/heads/' + task.branch], task.worktree, 'fetch-pr');
      await this.command('git', ['merge-base', '--is-ancestor', task.commit!, pr.headRefOid], task.worktree, 'verify-forward-pr');
      await this.command('git', ['-c', 'core.hooksPath=/dev/null', 'merge', '--ff-only', '--no-overwrite-ignore', pr.headRefOid],
        task.worktree, 'fast-forward-pr');
      task.run!.remoteHead = pr.headRefOid;
    }
    await this.invalidate(task, 'PR head or main changed');
  }

  private async publish(task: Task) {
    this.validated(task);
    let pr = await this.findPr(task);
    if (pr?.state === 'MERGED') return this.confirm(task, pr);
    if (!await this.publishable(task)) return;
    const run = task.run!;
    const remote = await this.remoteHead(task);
    if (pr && pr.headRefOid !== task.commit && pr.headRefOid !== run.remoteHead) return this.changedPr(task, pr);
    if (pr && pr.baseRefOid !== run.base) return this.invalidate(task, 'PR base changed');
    if (remote !== task.commit) {
      if (remote && remote !== run.remoteHead) throw new Error('Unexpected existing remote head');
      await this.command('git', ['push', '--set-upstream', 'origin', `${task.commit}:refs/heads/${task.branch}`], task.worktree, 'git-push', 'allow-failure');
      if (await this.remoteHead(task) !== task.commit) throw new Error('Cannot confirm pushed commit');
    }
    run.remoteHead = task.commit;
    await this.save();
    pr = await this.findPr(task);
    if (!pr) {
      if (task.pr) throw new Error('Previously confirmed PR missing');
      const bodyPath = join(this.options.queue.root, 'logs', task.id, 'pr-body.md');
      await atomicWrite(bodyPath, this.options.queue.scrub(`${task.body}\n\n${task.outputs['review-fix'] ?? task.outputs.build}\n\nValidation: npm run lint, npm run typecheck, npm test, npm run build passed. Final review: APPROVE.\n`));
      if (!await this.publishable(task)) return;
      await this.command('gh', ['pr', 'create', '--repo', REPOSITORY, '--base', 'main', '--head', task.branch,
        '--title', task.title, '--body-file', bodyPath], task.worktree, 'pr-create', 'allow-failure');
      pr = await this.findPr(task);
    }
    if (!pr) throw new Error('Cannot confirm PR creation');
    if (pr.state === 'MERGED') return this.confirm(task, pr);
    task.pr = pr.url;
    if (pr.headRefOid !== task.commit || pr.baseRefOid !== run.base) return this.changedPr(task, pr);
    await this.advance('merge');
  }

  private async merge(task: Task) {
    let pr = await this.findPr(task);
    if (!pr || pr.url !== task.pr) throw new Error('PR missing after validation');
    if (pr.state !== 'MERGED') {
      if (!await this.publishable(task)) return;
      if (pr.headRefOid !== task.commit || pr.baseRefOid !== task.run!.base) return this.changedPr(task, pr);
      await this.command('gh', ['pr', 'merge', task.pr, '--repo', REPOSITORY, '--squash', '--match-head-commit', task.commit!],
        task.worktree, 'pr-merge', 'allow-failure');
      pr = await this.findPr(task);
    }
    await this.confirm(task, pr);
  }

  private async confirm(task: Task, pr?: PullRequest) {
    const approval = this.validated(task);
    const ticket = ticketId(task.title);
    if (!ticket || pr?.state !== 'MERGED' || !oid(pr.mergeCommit?.oid) || pr.headRefOid !== task.commit ||
        (task.stage === 'merge' && pr.url !== task.pr)) {
      throw new Error('GitHub has not confirmed the validated squash merge');
    }
    // GitHub pins the head during merge, but main can advance concurrently.
    // Confirm the actual squash parent and tree before unlocking dependents.
    const main = await this.mainOid(task, 'reconcile');
    const merged = pr.mergeCommit!.oid;
    await this.command('git', ['merge-base', '--is-ancestor', merged, main], task.worktree, 'verify-merged-main', 'reconcile');
    const proof = await this.command('git', ['show', '-s', '--format=%P %T', merged], task.worktree, 'verify-squash', 'reconcile');
    if (proof.answer.trim() !== approval.base + ' ' + task.validatedTree) {
      throw new Error('PARKED_REVIEW: merged parent or tree differs from approval');
    }
    // Proof, count and terminal state go into the same atomic checkpoint.
    (this.state.merged ??= {})[ticket] = { ticket, policy: task.run!.policy, state: 'MERGED', base: 'main',
      baseOid: approval.base, head: pr.headRefOid, commit: task.commit, mergeCommit: merged,
      pr: pr.url, review: approval.key, tree: task.validatedTree! };
    this.state.mergedPrs++;
    task.pr = pr.url;
    task.summary = `Merged ${task.pr} with squash after approval and all four checks passed.`;
    await this.advance('done');
  }

  private async completeAudit(task: Task, answer: string): Promise<void> {
    await atomicWrite(join(this.options.queue.root, 'audits', `${task.id}.md`), this.options.queue.scrub(answer) + '\n');
    const blocks = [...answer.matchAll(/```json\s*\n([\s\S]*?)\n```/g)];
    if (!blocks.length) throw new Error('Audit report has no JSON fix list');
    const parsed: unknown = JSON.parse(blocks[blocks.length - 1][1]);
    const fixes = (parsed as { fixes?: unknown })?.fixes;
    if (!Array.isArray(fixes) || fixes.length > 20) throw new Error('Audit fix list must be an array of at most 20 tasks');
    const valid = fixes.map((fix: unknown) => {
      const entry = fix as { title?: unknown; task?: unknown };
      if (!entry || typeof entry.title !== 'string' || !entry.title.trim() || entry.title.length > 200 ||
        typeof entry.task !== 'string' || !entry.task.trim() || entry.task.length > 20000) throw new Error('Invalid audit fix task');
      // A generated recommendation cannot impersonate a pinned ticket.
      return { title: '[Audit proposal] ' + entry.title, task: entry.task };
    });
    for (const [index, fix] of valid.entries()) {
      const file = `${task.id}-fix-${String(index + 1).padStart(2, '0')}.md`;
      // Enqueue atomically; scheduled audit always finishes before another task is claimed.
      // Deterministic filenames make retries after partial enqueue idempotent.
      const path = join(this.options.queue.root, 'inbox', file);
      await atomicWrite(path, this.options.queue.scrub(`---\ntitle: ${JSON.stringify(fix.title)}\n---\n\n${fix.task}\n`));
    }
    this.state.auditedThrough = task.auditAt!;
    task.summary = `Audit report saved; enqueued ${valid.length} fix tasks.`;
    await this.advance('done');
  }
}

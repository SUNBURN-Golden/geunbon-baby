import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { runCatchUpLoop } from '../crawler/src/catch-up-loop';
import { claimSource } from '../crawler/src/offers/frontier';
import { offerConfig } from '../crawler/src/offers/config';
import { recordScheduledScan } from '../crawler/src/schedule-seeds';
import { runCatchUp } from '../crawler/src/catch-up';
import { catchUpStatus } from '../crawler/src/catch-up-status';
import { jobDefinition } from '../crawler/src/collector-runners';
import { dueSlots, kstTime, type CollectionJob, type JobSchedule } from '../crawler/src/collection-schedule';
import { reportExecutionError } from '../crawler/src/collector-events';
import { runCollectorJob } from '../crawler/src/collector-job';
import { backfillRetry, ScheduleState } from '../crawler/src/schedule-state';
import { acquireRunLock, type ProcReader } from '../crawler/src/run-lock';
import { serviceProcesses, type ProcScan } from '../crawler/src/process-identity';
import { fixture } from './helpers/collector';

const require = createRequire(import.meta.url);
const scheduleCjs = require('../crawler/pm2-cron.cjs') as { pm2Schedules(): JobSchedule[] };
const schedules = scheduleCjs.pm2Schedules();
const NOW = Date.parse('2026-12-08T22:18:00+09:00');
const watermarks: Record<CollectionJob, number> = {
  discover: Date.parse('2026-12-03T15:20:00+09:00'),
  collect: Date.parse('2026-12-03T15:40:00+09:00'),
  'discover-sources': Date.parse('2026-12-03T10:05:00+09:00'),
  'backfill-engine': Date.parse('2026-12-03T03:30:00+09:00'),
};
const jobs = schedules.map(schedule => schedule.job);

function capture() {
  const out: string[] = [], err: string[] = [];
  vi.spyOn(console, 'log').mockImplementation(line => { out.push(String(line)); });
  vi.spyOn(console, 'error').mockImplementation(line => { err.push(String(line)); });
  const events = () => [...out, ...err].flatMap(line => {
    try { return [JSON.parse(line) as Record<string, unknown>]; } catch { return []; }
  });
  return { out, err, events };
}

// Seed the last claimed slot per job so a long outage has a well-defined range.
function seed(f: ReturnType<typeof fixture>, job: CollectionJob) {
  const schedule = schedules.find(s => s.job === job)!;
  const at = watermarks[job];
  const batch = dueSlots(schedule, at)!;
  const state = new ScheduleState(f.store);
  const run = state.create(job, batch, null);
  state.update(run.id, 'succeeded', 'completed', null, at);
}

function prepared() {
  vi.stubEnv('COLLECTOR_SITE_URL', 'https://example.invalid');
  const f = fixture();
  f.advance(NOW - f.now());
  for (const job of jobs) seed(f, job);
  return f;
}

function catchUp(f: ReturnType<typeof fixture>, signal = new AbortController().signal) {
  return runCatchUp(f.store, { signal, trusted: [], onJob: () => {} });
}

function runs(f: ReturnType<typeof fixture>, job: CollectionJob) {
  return f.store.db.prepare('SELECT * FROM collection_schedule_runs WHERE job=? ORDER BY created_at,rowid')
    .all(job) as Record<string, unknown>[];
}

test('a long outage merges every missed slot into one run per job and a second tick is a no-op', async () => {
  const f = prepared();
  const captured = capture();
  try {
    const expected = Object.fromEntries(jobs.map(job => {
      const schedule = schedules.find(s => s.job === job)!;
      return [job, dueSlots(schedule, NOW, watermarks[job])!];
    })) as unknown as Record<CollectionJob, { first: number; target: number; count: number }>;

    expect(await catchUp(f)).toEqual({ outcome: 'succeeded', reason: 'completed' });

    const events = captured.events();
    const catchUps = events.filter(e => e.event === 'catch_up');
    expect(catchUps).toHaveLength(4);
    for (const job of jobs) {
      const due = expected[job];
      expect(catchUps.find(e => e.job === job)).toMatchObject({
        due_slot: new Date(due.target).toISOString(),
        first_slot: new Date(due.first).toISOString(),
        slot_count: due.count,
        outcome: 'succeeded',
      });
      const jobRuns = runs(f, job);
      expect(jobRuns).toHaveLength(2);
      expect(jobRuns.at(-1)).toMatchObject({ status: 'succeeded', target_slot: due.target, first_slot: due.first, slot_count: due.count });
      expect(jobRuns.at(-1)!.finished_at).toBeTypeOf('number');
      const summary = JSON.parse(readFileSync(join(`${f.file}.schedule`, `${job}.json`), 'utf8'));
      // Frontier submission is complete, but the daemon hasn't scanned a seed yet.
      expect(summary.last_success_slot).toBe(kstTime(job === 'backfill-engine' ? due.target : watermarks[job]));
      const call = f.store.db.prepare("SELECT * FROM collection_schedule_calls WHERE job=? AND source='scheduled' AND outcome='succeeded' ORDER BY rowid DESC LIMIT 1").get(job) as Record<string, unknown>;
      expect(call).toMatchObject({ expected_slot: due.target });
      expect(call.started_at).toBeTypeOf('number');
      expect(call.ended_at).toBeTypeOf('number');
    }

    // Frontier runs record seed submissions, never invented product counts.
    for (const job of ['discover', 'collect', 'discover-sources'] as const) {
      const call = f.store.db.prepare("SELECT counts FROM collection_schedule_calls WHERE job=? AND outcome='succeeded' ORDER BY rowid DESC LIMIT 1").get(job) as { counts: string };
      const counts = JSON.parse(call.counts);
      expect(Number.isSafeInteger(counts.invocation.frontier_seeds)).toBe(true);
      expect(counts.invocation.frontier_seeds).toBeGreaterThan(0);
    }

    // A second tick at the same time claims no new slot.
    captured.out.length = 0; captured.err.length = 0;
    expect(await catchUp(f)).toEqual({ outcome: 'succeeded', reason: 'completed' });
    expect(captured.events().filter(e => e.event === 'catch_up')).toHaveLength(0);
    for (const job of jobs) expect(runs(f, job)).toHaveLength(2);
  } finally { f.close(); }
});

test('a held schedule lock skips the tick without creating runs or touching scheduler.json', async () => {
  const f = prepared();
  const captured = capture();
  const lock = acquireRunLock(f.store, 'schedule');
  try {
    expect(await catchUp(f)).toEqual({ outcome: 'skipped', reason: 'run_locked' });
    expect(captured.events()).toContainEqual(expect.objectContaining({
      event: 'diagnostic', reason: 'catch_up_skipped', detail: 'schedule_locked',
    }));
    for (const job of jobs) expect(runs(f, job)).toHaveLength(1);
    expect(existsSync(`${f.file}.schedule/scheduler.json`)).toBe(false);
  } finally { lock.release(); f.close(); }
}, 20000);

test('a parked deadline or halted run only reports a diagnostic instead of creating a call', async () => {
  for (const mode of ['waiting', 'halted'] as const) {
    const f = prepared();
    const captured = capture();
    try {
      const schedule = schedules.find(s => s.job === 'discover')!;
      const state = new ScheduleState(f.store);
      const run = state.create('discover', dueSlots(schedule, NOW)!, null);
      if (mode === 'waiting') state.update(run.id, 'pending', 'checkpoint_wait', NOW + 60000);
      else state.update(run.id, 'halted', 'halted');
      const before = f.store.db.prepare("SELECT count(*) n FROM collection_schedule_calls WHERE job='discover'").get() as { n: number };

      await catchUp(f);

      expect(captured.events()).toContainEqual(expect.objectContaining({
        event: 'diagnostic', reason: 'catch_up_skipped', job: 'discover',
        detail: mode === 'waiting' ? 'waiting_deadline' : 'halted',
      }));
      expect(f.store.db.prepare("SELECT count(*) n FROM collection_schedule_calls WHERE job='discover'").get()).toEqual(before);
      expect(runs(f, 'discover')).toHaveLength(2);
    } finally { f.close(); }
  }
}, 20000);

test('a failed claimed slot is not retried by catch-up', async () => {
  const f = prepared();
  capture();
  try {
    const schedule = schedules.find(s => s.job === 'discover')!;
    const state = new ScheduleState(f.store);
    const run = state.create('discover', dueSlots(schedule, NOW)!, null);
    state.update(run.id, 'failed', 'execution_error');
    const before = f.store.db.prepare("SELECT count(*) n FROM collection_schedule_calls WHERE job='discover'").get() as { n: number };

    await catchUp(f);

    expect(f.store.db.prepare("SELECT count(*) n FROM collection_schedule_calls WHERE job='discover'").get()).toEqual(before);
    expect(runs(f, 'discover')).toHaveLength(2);
  } finally { f.close(); }
}, 20000);

test('ten concurrent ticks still produce exactly one run per job', async () => {
  const f = prepared();
  capture();
  try {
    await Promise.all(Array.from({ length: 10 }, () => catchUp(f)));
    for (const job of jobs) {
      const jobRuns = runs(f, job);
      expect(jobRuns).toHaveLength(2);
      expect(jobRuns.filter(run => run.status === 'succeeded')).toHaveLength(2);
    }
  } finally { f.close(); }
}, 30000);

test('an aborted tick claims nothing', async () => {
  const f = prepared();
  capture();
  try {
    const controller = new AbortController();
    controller.abort();
    expect(await catchUp(f, controller.signal)).toEqual({ outcome: 'interrupted', reason: 'shutdown' });
    for (const job of jobs) expect(runs(f, job)).toHaveLength(1);
  } finally { f.close(); }
});

test('a call left running by a dead process is recovered as owner_gone with no fabricated end', async () => {
  const f = prepared();
  const captured = capture();
  try {
    const schedule = schedules.find(s => s.job === 'discover')!;
    const expected = dueSlots(schedule, NOW)!;
    const callId = randomUUID();
    new ScheduleState(f.store).call(callId, 'discover', 'scheduled', 'new', NOW - 1000, undefined, expected);

    await catchUp(f);

    const row = f.store.db.prepare('SELECT * FROM collection_schedule_calls WHERE id=?').get(callId) as Record<string, unknown>;
    expect(row).toMatchObject({ outcome: 'interrupted', reason: 'owner_gone', ended_at: null });
    expect(row.observed_at).toBeTypeOf('number');
    expect(captured.events()).toContainEqual(expect.objectContaining({
      outcome: 'interrupted', reason: 'owner_gone', ended_at: null, job: 'discover',
    }));
  } finally { f.close(); }
}, 20000);

test('status is read-only: a missing database creates no directory entries', () => {
  const dir = mkdtempSync(join(tmpdir(), 'catchup-status-'));
  const file = join(dir, 'missing.sqlite');
  try {
    expect(() => catchUpStatus(file, NOW)).toThrow();
    expect(readdirSync(dir)).toEqual([]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('status on an existing database does not rewrite it or create scheduler state', () => {
  const f = fixture();
  try {
    f.advance(NOW - f.now());
    const before = statSync(f.file).mtimeMs;
    const status = catchUpStatus(f.file, NOW);
    expect(status.ok).toBe(true);
    if (!status.ok) throw new Error(status.reason);
    expect(status.jobs.map(job => job.job)).toEqual(jobs);
    expect(status.findings).toContainEqual({ code: 'scheduler_state_unavailable' });
    expect(statSync(f.file).mtimeMs).toBe(before);
    expect(existsSync(`${f.file}.schedule`)).toBe(false);
  } finally { f.close(); }
});

test('pm2Job:true shares the PM2 frontier adapter while backfill-engine stays local', () => {
  vi.stubEnv('COLLECTOR_SITE_URL', 'https://example.invalid');
  const f = fixture();
  try {
    expect(jobDefinition(f.store, 'discover', [], { pm2Job: true }).create(false).preview!())
      .toEqual({ dry_run: true, frontier: true });
    expect(jobDefinition(f.store, 'backfill-engine', [], { pm2Job: true }).create(false).preview!())
      .toEqual({ dry_run: true });
  } finally { f.close(); vi.unstubAllEnvs(); }
});

test('collector-catchup.mjs --status is read-only and exits 1 when the schema is unavailable', () => {
  const dir = mkdtempSync(join(tmpdir(), 'catchup-entry-'));
  const file = join(dir, 'empty.sqlite');
  writeFileSync(file, '');
  try {
    const result = spawnSync(process.execPath, ['--import', 'tsx', 'crawler/collector-catchup.mjs', '--status'], {
      encoding: 'utf8', timeout: 20000, env: { ...process.env, COLLECTOR_DB: file },
    });
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stdout.trim())).toMatchObject({ ok: false, reason: 'schema_unavailable', dry_run: false });
    // Read-only: the dispatcher never constructs CollectorStore, so the file is
    // unchanged and no WAL/SHM or schedule directory appears next to it.
    expect(statSync(file).size).toBe(0);
    expect(readdirSync(dir)).toEqual(['empty.sqlite']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('collector-catchup.mjs is not classified as a resident service or job', () => {
  const decoy = 4194001;
  const boot = '11111111-1111-1111-1111-111111111111';
  const statLine = `123 (worker ) name) R ${Array(18).fill('0').join(' ')} 22`;
  const read: ProcReader = path => path === '/proc/sys/kernel/random/boot_id' ? boot
    : path === `/proc/${decoy}/cmdline` ? ['node', 'crawler/collector-catchup.mjs', 'catch-up', ''].join('\0')
      : path === `/proc/${decoy}/stat` ? statLine
        : (() => { throw Object.assign(new Error(), { code: 'ENOENT' }); })();
  const scan: ProcScan = {
    readdir: () => [String(decoy)], uid: () => process.getuid!(),
    realpath: path => path === `/proc/${decoy}/cwd` ? '/fixture-root' : path,
  };
  expect(serviceProcesses('/fixture-root', read, scan)).toEqual([]);
});

test('the resident evaluates at boot and after resume, sleeps unlocked, and yields to systemd', async () => {
  const f = prepared(), abort = new AbortController();
  const captured = capture();
  let wake = 0;
  try {
    await runCatchUpLoop(f.store, { trusted: [], signal: abort.signal, onJob: () => {} }, {
      timerActive: () => wake === 0,
      pause: async ms => {
        expect(ms).toBeGreaterThan(0);
        expect(existsSync(f.file + '.schedule.lock')).toBe(false);
        if (wake === 0) {
          expect(runs(f, 'discover')).toHaveLength(1);
          f.advance(300_000);
        } else if (wake === 1) {
          expect(runs(f, 'discover')).toHaveLength(2);
          f.advance(24 * 3600_000);
        } else abort.abort();
        wake++;
      },
    });
    expect(captured.events().filter(e => e.event === 'catch_up_pass').map(e => e.outcome))
      .toEqual(['systemd_timer_active', 'succeeded', 'succeeded']);
    expect(runs(f, 'discover')).toHaveLength(3);
    expect(JSON.parse(readFileSync(f.file + '.schedule/catchup.json', 'utf8')))
      .toMatchObject({ at: f.now(), evaluated: f.now(), outcome: 'succeeded' });
  } finally { f.close(); }
});

test('catch-up waits for the entire cron dispatch grace, including the next minute', async () => {
  const f = prepared();
  capture();
  try {
    const slot = Date.parse('2026-12-09T09:20:00+09:00');
    f.advance(slot - f.now());
    await catchUp(f);
    f.advance(119_999);
    await catchUp(f);
    expect(runs(f, 'discover')).toHaveLength(1);
    f.advance(1);
    await catchUp(f);
    expect(runs(f, 'discover').at(-1)).toMatchObject({ target_slot: slot });
    expect(runs(f, 'discover')).toHaveLength(2);
  } finally { f.close(); }
});

test('an unsafe summary fails the pass, then the same pre-effect intent covers all 20 slots once', async () => {
  const f = prepared();
  const captured = capture();
  try {
    const path = f.file + '.schedule';
    mkdirSync(path);
    chmodSync(path, 0o755);
    expect(await catchUp(f)).toMatchObject({ outcome: 'partial_failure' });
    const original = runs(f, 'discover').at(-1)!;
    expect(original).toMatchObject({ status: 'intent', reason: 'claimed', engine_id: null });
    expect(captured.err.join(' ')).toContain('storage_kind=schedule check=mode phase=claim');
    expect(captured.err.join(' ')).not.toContain(f.file);
    expect(statSync(path).mode & 0o777).toBe(0o755);
    chmodSync(path, 0o700);
    f.advance(Date.parse('2026-12-10T09:22:00+09:00') - f.now());
    await Promise.all(Array.from({ length: 10 }, () => catchUp(f)));
    const results = f.store.db.prepare("SELECT * FROM collection_schedule_results WHERE job='discover' ORDER BY target_slot").all();
    expect(results).toHaveLength(2);
    expect(results.at(-1)).toMatchObject({ id: original.id, slot_count: 20, status: 'succeeded', success_at: null });
    expect(f.store.db.prepare("SELECT count(*) n FROM collection_schedule_calls WHERE job='discover' AND outcome='succeeded'").get()).toEqual({ n: 1 });
    expect(catchUpStatus(f.file, f.now())).toMatchObject({ ok: true, jobs: expect.arrayContaining([expect.objectContaining({ job: 'discover', due: null })]) });
  } finally { f.close(); }
});

test('claims and HTTP results credit one scheduled call per lease, never three duplicate seeds', async () => {
  const f = prepared();
  capture();
  try {
    await catchUp(f);
    const summary = (job: CollectionJob) => JSON.parse(readFileSync(f.file + '.schedule/' + job + '.json', 'utf8'));
    const first = summary('discover').call.counts.invocation;
    expect(first.frontier_inserted).toBeGreaterThan(0);
    expect(first.frontier_inserted + first.frontier_duplicates).toBe(first.frontier_seeds);
    expect(summary('collect').call.counts.invocation.frontier_inserted).toBe(0);
    const config = offerConfig();
    const failed = claimSource(f.store, 'web', config)!;
    expect(summary('discover').call.counts.invocation).toMatchObject({ frontier_consumed: 1, frontier_scanned: 0 });
    recordScheduledScan(f.store, failed.lease, 403);
    expect(summary('discover').last_success_slot).toBe(kstTime(watermarks.discover));
    const ok = claimSource(f.store, 'web', config)!;
    recordScheduledScan(f.store, ok.lease, 200);
    recordScheduledScan(f.store, ok.lease, 200);
    const actual = summary('discover');
    expect(actual.last_success_slot).toBe(kstTime(dueSlots(schedules[0], f.now())!.target));
    expect(actual.call.counts.invocation).toMatchObject({ frontier_consumed: 2, frontier_scanned: 2, frontier_scan_ok: 1 });
    expect(summary('collect').call.counts.invocation.frontier_scanned).toBe(0);
    expect(summary('discover-sources').call.counts.invocation.frontier_scanned).toBe(0);
  } finally { f.close(); }
});

test('a non-engine adapter cannot claim a prior engine intent or repeat an ambiguous interrupted call', async () => {
  const f = prepared();
  capture();
  try {
    const state = new ScheduleState(f.store);
    const owned = state.create('collect', dueSlots(schedules[1], f.now()), 'existing-key');
    const uncertain = state.create('discover', dueSlots(schedules[0], f.now()), null);
    state.call(randomUUID(), 'discover', 'scheduled', 'new', f.now(), uncertain);
    expect(await catchUp(f)).toMatchObject({ outcome: 'partial_failure' });
    expect(state.get(owned.id).status).toBe('halted');
    expect(state.get(uncertain.id).status).toBe('interrupted');
    expect(f.store.db.prepare("SELECT count(*) n FROM collection_schedule_calls WHERE job IN ('discover','collect') AND outcome='succeeded'").get()).toEqual({ n: 0 });
  } finally { f.close(); }
});

const backfillSchedule=schedules.find(s=>s.job==='backfill-engine')!;
function failedSlots(){
  const f=prepared(),state=new ScheduleState(f.store);
  for(const schedule of schedules){
    const batch=dueSlots(schedule,f.now())!;
    const run=state.create(schedule.job,batch,null);
    const id=randomUUID();
    state.call(id,schedule.job,'scheduled','new',f.now(),run,batch);
    state.endCall(id,'failed','execution_error');
    state.update(run.id,'interrupted','execution_error');
  }
  f.advance(900000);
  const run=state.get(String(runs(f,'backfill-engine').at(-1)!.id));
  return {f,state,run};
}

test('only local backfill retries an interrupted execution error, once even if it fails again',async()=>{
  const {f,state,run}=failedSlots();
  capture();
  try{
    f.store.db.exec("CREATE TRIGGER fixture_failure BEFORE INSERT ON engine_runs BEGIN SELECT RAISE(ABORT,'immutable_id_conflict'); END");
    expect(await catchUp(f)).toMatchObject({outcome:'partial_failure'});
    f.advance(900000);
    await catchUp(f);
    expect(state.get(run.id)).toMatchObject({status:'interrupted',reason:'execution_error'});
    expect(f.store.db.prepare("SELECT run_id,outcome FROM collection_schedule_calls WHERE action='resume'").all())
      .toEqual([{run_id:run.id,outcome:'failed'}]);
    expect(catchUpStatus(f.file,f.now())).toMatchObject({jobs:expect.arrayContaining([
      expect.objectContaining({job:'backfill-engine',retry:expect.objectContaining({attempts_used:1,eligible:false})})])});
    for(const job of jobs)expect(runs(f,job)).toHaveLength(2);
    f.advance(86400000);
    await catchUp(f);
    expect(runs(f,'backfill-engine')).toHaveLength(3);
    expect(f.store.db.prepare("SELECT count(*) n FROM collection_schedule_calls WHERE action='resume'").get()).toEqual({n:1});
  }finally{f.close();}
});

test.each(['missing','shutdown','owner_gone','lost_resume','unfinished','ownership'])('no backfill retry for %s',async mode=>{
  const {f,state,run}=failedSlots();
  capture();
  try{
    const {db}=f.store;
    if(mode==='missing')db.prepare('DELETE FROM collection_schedule_calls WHERE run_id=?').run(run.id);
    if(mode==='unfinished')db.prepare('UPDATE collection_schedule_calls SET ended_at=NULL WHERE run_id=?').run(run.id);
    if(mode==='shutdown')state.update(run.id,'interrupted','shutdown');
    if(mode==='owner_gone')db.prepare("UPDATE collection_schedule_calls SET outcome='interrupted',reason='owner_gone' WHERE run_id=?").run(run.id);
    if(mode==='lost_resume'){
      state.call(randomUUID(),run.job,'scheduled','resume',f.now(),run);
      state.update(run.id,'running','started');
    }
    if(mode==='ownership')db.prepare('UPDATE collection_schedule_runs SET seeded=1 WHERE id=?').run(run.id);
    await catchUp(f);
    await catchUp(f);
    expect(db.prepare("SELECT action,outcome,reason FROM collection_schedule_calls WHERE action='resume'").all())
      .toEqual(mode==='lost_resume'?[{action:'resume',outcome:'interrupted',reason:'owner_gone'}]:[]);
    expect(state.get(run.id).status).toBe('interrupted');
  }finally{f.close();}
});

test.each(['other_success','new_slot'])('rechecks a retry under the crawl lock after %s',async mode=>{
  const {f,state,run}=failedSlots();
  capture();
  const lock=acquireRunLock(f.store,'crawl');
  try{
    const execute=vi.fn();
    const result=await runCollectorJob(f.store,backfillSchedule,{create:()=>({enabled:true,run:execute})},{
      source:'scheduled',backfillRetryId:run.id,lock:{sleep:async()=>{
        if(mode==='other_success')state.update(run.id,'succeeded','completed',null,f.now());
        else f.advance(86400000);
        lock.release();
      }},
    });
    expect(result.outcome).toBe('skipped');
    expect(execute).not.toHaveBeenCalled();
    expect(f.store.db.prepare("SELECT 1 FROM collection_schedule_calls WHERE action='resume'").get()).toBeUndefined();
  }finally{f.close();}
});

test('diagnostics redact untrusted names, substrings, newlines, non-errors and throwing getters',()=>{
  const log=vi.fn();
  for(const message of ['immutable_id_conflict\n','immutable_id_conflict extra','prefix immutable_id_conflict',
    'https://example.invalid/ /tmp/path cookie token SELECT *']){
    reportExecutionError(Object.assign(new Error(message),{name:'private'}),'backfill-engine',NOW,undefined,undefined,log);
  }
  reportExecutionError({name:'Error',message:'immutable_id_conflict'},'backfill-engine',NOW,undefined,undefined,log);
  reportExecutionError(Object.defineProperty(new Error(),'message',{get(){throw new Error();}}),'backfill-engine',NOW,undefined,undefined,log);
  expect(log).toHaveBeenCalledTimes(6);
  for(const [line] of log.mock.calls)expect(JSON.parse(line)).toMatchObject({error_name:'Error',error_message:'redacted_error'});
});

test('broken stderr preserves the original error, call, summary and lock release',async()=>{
  const f=prepared(),failure=new TypeError('private');
  capture();
  try{
    await expect(runCollectorJob(f.store,backfillSchedule,{create:()=>({enabled:true,run:async()=>{throw failure;}})},
      {source:'scheduled',log:()=>{throw new Error();}})).rejects.toBe(failure);
    expect(JSON.parse(readFileSync(f.file+'.schedule/backfill-engine.json','utf8'))).toMatchObject({
      run:{status:'interrupted',reason:'execution_error'},call:{outcome:'failed',reason:'execution_error'}});
    acquireRunLock(f.store,'crawl').release();
  }finally{f.close();}
});

test('retry follows the current schedule version and respects extended cron grace even in status',async()=>{
  const {f,run}=failedSlots();
  capture();
  try{
    expect(backfillRetry(f.store.db,{...backfillSchedule,times:['01:00','03:30']},f.now())).toBeUndefined();
    expect(backfillRetry(f.store.db,{...backfillSchedule,enabled:false},f.now())).toBeUndefined();
    vi.stubEnv('AGAMAJUNG_PM2_SLOT_GRACE_MINUTES','1200');
    const eligibleAt=run.target_slot!+1201*60000;
    expect(catchUpStatus(f.file,f.now())).toMatchObject({jobs:expect.arrayContaining([
      expect.objectContaining({job:run.job,retry:expect.objectContaining({eligible:false,eligible_at:kstTime(eligibleAt)})})])});
    await catchUp(f);
    expect(f.store.db.prepare("SELECT 1 FROM collection_schedule_calls WHERE action='resume'").get()).toBeUndefined();
  }finally{f.close();}
});

import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { recoverResidents, collectionAlerts } from '../tools/auto-deploy/recover';
import { runtimePath } from '../tools/auto-deploy/git';
import { readState } from '../tools/auto-deploy/state';
import type { Command } from '../tools/auto-deploy/command';
import { OfferRunner, daemonHeartbeat } from '../crawler/src/offers/runner';
import { offerConfig } from '../crawler/src/offers/config';
import { enqueueConfigured } from '../crawler/src/offers/frontier';
import { acquireWriter } from '../crawler/src/deepseek-web/writer-ownership';
import { identity } from '../crawler/src/process-identity';
import { fixture } from './helpers/collector';

const deep = 'agamajung-deepseek-web';
const local = 'agamajung-local-worker';
const catchup = 'agamajung-collector-catchup';
const controller = 'agamajung-auto-deploy';
const old = Date.parse('2026-12-20T01:20:00+09:00');
const now = old + 21 * 3_600_000;

function host() {
  const f = fixture(), workspace = f.dir, sha = 'a'.repeat(40);
  f.advance(now - f.now());
  vi.spyOn(Date, 'now').mockReturnValue(now);
  const root = join(workspace, 'auto-deploy'), pinned = join(root, 'controllers', sha);
  const runtime = join(workspace, 'runtime'), current = runtimePath(runtime, sha);
  const data = join(workspace, 'data'), dir = join(data, 'deepseek-web-live');
  for (const path of [pinned, dir, join(current, 'crawler/deepseek-web')]) mkdirSync(path, { recursive: true });
  writeFileSync(join(pinned, '.installed'), sha);
  writeFileSync(join(root, 'recovery-controller'), pinned);
  for (const script of ['local-worker.mjs', 'deepseek-web/run.mjs', 'collector-catchup-loop.mjs'])
    writeFileSync(join(current, 'crawler', script), '');
  symlinkSync(current, join(runtime, 'current'));
  const state = { ...readState(root), lastCrawler: sha, owned: { [current]: sha } };
  writeFileSync(join(root, 'state.json'), JSON.stringify(state));
  writeFileSync(join(dir, 'offer-heartbeat.json'), JSON.stringify({ at: old, last_scan_at: new Date(old).toISOString() }));
  const log = vi.fn();
  const names = new Map([['glkg-untouched', 'online'], ['agamajung-dev-daemon', 'stopped']]);
  const starts: string[] = [];
  const run: Command = async (file, args, options) => {
    if (file === '/usr/bin/flock') return { code: 0, stdout: '' };
    expect(file).toBe('pm2');
    expect(Object.keys(options.env ?? {})).toEqual(['HOME', 'USER', 'LOGNAME', 'PATH', 'PM2_HOME']);
    if (args[0] === 'jlist') return { code: 0, stdout: JSON.stringify([...names].map(([name, status]) =>
      ({ name, pm2_env: { name, status } }))) };
    const app = args[3];
    const configPath = app === controller ? join(pinned, 'tools/auto-deploy/ecosystem.config.cjs')
      : join(runtime, 'current/crawler/ecosystem.all.config.cjs');
    expect(args).toEqual(['start', configPath, '--only', app]);
    expect(names.has(app)).toBe(false);
    names.set(app, 'online');
    starts.push(app);
    if (app === deep) {
      // Simulated PM2 launch, real offline runner, heartbeat and cycle journal.
      const config = { ...offerConfig(), seed_urls: ['https://09pangpang.com/search/r/fixture'] };
      enqueueConfigured(f.store, config);
      const runner = new OfferRunner({ store: f.store, config, dir, origin: 'http://localhost', journal: true,
        complete: vi.fn(), site: async () => ({ status: 404, data: null }),
        transport: async url => ({ status: url.includes('/search/r/') ? 200 : 404,
          body: '<main></main>', finalUrl: url, headers: {}, cookies: [], bytes: Buffer.from('') }),
      });
      await runner.tick();
      runner.report?.finish();
      daemonHeartbeat(f.store, runner, dir, config.idle_tick_ms)();
    }
    return { code: 0, stdout: '' };
  };
  const recover = (ready = true) => recoverResidents(workspace, pinned, run, log, () => ready);
  return { ...f, data, root, state, log, names, recover, starts, dir };
}

test('after a daemon restart with an empty application inventory, only missing residents start and data progresses', async () => {
  const f = host();
  try {
    await f.recover(false);
    expect(f.starts).toEqual([]);
    expect(f.log).toHaveBeenCalledWith('pm2_daemon_unavailable');
    expect(f.log).toHaveBeenCalledWith('offer_heartbeat_stale', expect.objectContaining({ last_at: new Date(old).toISOString() }));
    await f.recover();
    expect(f.starts.sort()).toEqual([controller, local, deep, catchup].sort());
    const status = JSON.parse(readFileSync(join(f.dir, 'offer-heartbeat.json'), 'utf8'));
    expect(status).toMatchObject({ at: now, last_scan_at: new Date(now).toISOString(), last_completed_cycle: { sources_scanned: 1 } });
    const audit = readFileSync(join(f.dir, 'cycle-audit.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
    expect(audit.at(-1)).toMatchObject({ phase: 'completed', sources_scanned: 1 });
    f.starts.length = 0;
    f.log.mockClear();
    await f.recover();
    expect(f.starts).toEqual([]);
    expect(f.log).not.toHaveBeenCalledWith('offer_scan_stalled', expect.anything());
    expect(f.names.get('glkg-untouched')).toBe('online');
  } finally { f.close(); }
});

test('in-progress deployment, stopped entries, and surviving unregistered owners prevent duplicate starts', async () => {
  const f = host();
  try {
    f.names.set(controller, 'online');
    const statePath = join(f.root, 'state.json');
    writeFileSync(statePath, JSON.stringify({ ...f.state, attempt: { sha: f.state.lastCrawler, phase: 'restore' } }));
    await f.recover();
    expect(f.starts).toEqual([]);
    writeFileSync(statePath, JSON.stringify(f.state));
    f.names.set(catchup, 'waiting restart');
    f.names.set(local, 'stopped');
    const owner = acquireWriter(f.dir);
    try {
      await f.recover();
      expect(f.starts).toEqual([]);
      expect(f.log).toHaveBeenCalledWith('resident_owner_present', { app: deep });
    } finally { owner.release(); }
    f.log.mockClear();
    writeFileSync(join(f.dir, 'daemon-heartbeat.json'), JSON.stringify({ identity: identity(), at: old }));
    await f.recover();
    expect(f.starts).toEqual([]);
    expect(f.log).toHaveBeenCalledWith('resident_owner_present', { app: deep });
  } finally { f.close(); }
});

test('a fresh process heartbeat cannot hide stale scans, verification or scheduled collection', () => {
  const f = host();
  try {
    writeFileSync(join(f.dir, 'offer-heartbeat.json'), JSON.stringify({ at: now, last_scan_at: new Date(old).toISOString() }));
    collectionAlerts(now, f.data, f.log);
    expect(f.log).not.toHaveBeenCalledWith('offer_heartbeat_stale', expect.anything());
    for (const code of ['offer_scan_stalled', 'offer_verification_stalled', 'offer_verified_stalled', 'collection_slot_stale'])
      expect(f.log).toHaveBeenCalledWith(code, expect.anything());
  } finally { f.close(); }
});

test('a successful latest local backfill clears only its own stale slot alert',()=>{
  const f=host();
  try{
    const dir=join(f.data,'collector','collector.sqlite.schedule');
    mkdirSync(dir,{recursive:true});
    writeFileSync(join(dir,'backfill-engine.json'),JSON.stringify({
      last_success_slot:'2026-12-20T03:30:00.000+09:00',last_success_at:new Date(now).toISOString()}));
    collectionAlerts(now,f.data,f.log);
    expect(f.log).not.toHaveBeenCalledWith('collection_slot_stale',expect.objectContaining({job:'backfill-engine'}));
    expect(f.log).toHaveBeenCalledWith('collection_slot_stale',expect.objectContaining({job:'discover'}));
  }finally{f.close();}
});

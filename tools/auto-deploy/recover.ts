import { lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { identity, inspectIdentity, type Identity } from '../../crawler/src/process-identity';
import { ownerOf, readLock } from '../../crawler/src/run-lock';
import { dueSlots, type JobSchedule } from '../../crawler/src/collection-schedule';
import { safePath } from '../../crawler/src/deepseek-web/atomic-state';
import { command, checked, type Command } from './command';
import { currentTarget } from './crawler';
import { runtimePath } from './git';
import { readState, isSha } from './state';

const require = createRequire(import.meta.url);
const { inventory } = require('../../crawler/ecosystem.all.config.cjs') as {
  inventory: { name: string; script: string; cron_restart?: string }[];
};
const schedules = require('../../crawler/pm2-cron.cjs').pm2Schedules() as JobSchedule[];
const controller = 'agamajung-auto-deploy';
const local = 'agamajung-local-worker';
const deep = 'agamajung-deepseek-web';
const residents = inventory.filter(app => !app.cron_restart);
const MINUTE = 60_000;
type Log = (reason: string, fields?: { app?: string; job?: string; last_at?: string | null }) => void;
type Status = { at?: number; identity?: Identity; last_scan_at?: string; last_verification_at?: string;
  last_verified_at?: string; last_success_slot?: string; evaluated?: number };

function readStatus(path: string): Status {
  const safe = safePath(path);
  const stat = lstatSync(safe, { throwIfNoEntry: false });
  if (!stat) return {};
  if (stat.uid !== process.getuid!() || stat.size > 1024 * 1024) throw new Error('invalid_status');
  return JSON.parse(readFileSync(path, 'utf8'));
}

function checkOwner(owner: Identity | undefined) {
  if (!owner) return false;
  if (!Number.isSafeInteger(owner.pid) || owner.pid < 1 || !owner.start_ticks || !owner.boot_id) throw new Error('invalid_owner');
  return ['alive', 'unknown'].includes(inspectIdentity(owner));
}

function deepOwner(data: string) {
  const dir = join(data, 'deepseek-web-live');
  if (checkOwner(readStatus(join(dir, 'daemon-heartbeat.json')).identity)) return true;
  // The writer acquires ownership before the first heartbeat. Close that
  // startup window without ever opening a writable database or reading a token.
  const file = safePath(join(dir, 'writer-ownership.sqlite'));
  if (!lstatSync(file, { throwIfNoEntry: false })) return false;
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const owner = db.prepare(`SELECT json_extract(value,'$.pid') pid,
      json_extract(value,'$.start_ticks') start_ticks, json_extract(value,'$.boot_id') boot_id
      FROM owner WHERE id=1`).get() as Identity | undefined;
    return checkOwner(owner);
  } finally { db.close(); }
}

export function collectionAlerts(now: number, data: string, log: Log) {
  const read = (file: string) => {
    try { return readStatus(join(data, file)); } catch { return {}; }
  };
  const check = (reason: string, value: string | number | undefined, limit: number, job?: string) => {
    const at = typeof value === 'number' ? value : Date.parse(value ?? '');
    if (!Number.isFinite(at) || at > now || now - at >= limit)
      log(reason, { job, last_at: Number.isFinite(at) && at <= now && at >= 0 ? new Date(at).toISOString() : null });
  };
  const status = read('deepseek-web-live/offer-heartbeat.json');
  check('offer_heartbeat_stale', status.at, 3 * MINUTE);
  check('offer_scan_stalled', status.last_scan_at, 120 * MINUTE);
  check('offer_verification_stalled', status.last_verification_at, 720 * MINUTE);
  check('offer_verified_stalled', status.last_verified_at, 720 * MINUTE);
  const dir = 'collector/collector.sqlite.schedule/';
  const loop = read(dir + 'catchup.json');
  check('catchup_heartbeat_stale', loop.at, 3 * MINUTE);
  check('catchup_pass_stalled', loop.evaluated, 15 * MINUTE);
  for (const schedule of schedules) {
    // Allow cron grace, the next catch-up pass and time for actual consumption.
    const slot = dueSlots(schedule, now - 15 * MINUTE)!.target;
    check('collection_slot_stale', read(dir + schedule.job + '.json').last_success_slot, now - slot + 1, schedule.job);
  }
}

// A bare PM2 start does not restore the saved process list. Wait for the
// same-user daemon, including its socket, before invoking any PM2 CLI.
function daemonReady() {
  try {
    const root = process.env.PM2_HOME ?? join(homedir(), '.pm2');
    const pid = Number(readFileSync(join(root, 'pm2.pid'), 'utf8').trim());
    const socket = lstatSync(join(root, 'rpc.sock'));
    return Number.isSafeInteger(pid) && pid > 1 && socket.isSocket() && socket.uid === process.getuid!() &&
      statSync('/proc/' + pid).uid === process.getuid!() && inspectIdentity(identity(pid)) === 'alive' &&
      /^PM2 v[^:]+: God Daemon /.test(readFileSync('/proc/' + pid + '/cmdline', 'utf8'));
  } catch { return false; }
}

// recover.sh serializes the entire inventory-check/start pass against installs,
// deploy PM2 commands and other watchers. Registered entries (including stopped,
// launching and waiting restart) belong to PM2 or the operator.
export async function recoverResidents(workspace: string, pinned: string, run: Command, log: Log,
  ready = daemonReady) {
  const root = join(workspace, 'auto-deploy'), runtime = join(workspace, 'runtime'), link = join(runtime, 'current');
  const data = join(workspace, 'data'), db = join(data, 'collector/collector.sqlite');
  collectionAlerts(Date.now(), data, log);
  if (!ready()) { log('pm2_daemon_unavailable'); return; }
  const { HOME, USER, LOGNAME, PATH, PM2_HOME } = process.env;
  const env = { HOME, USER, LOGNAME, PATH, PM2_HOME };
  const pm2 = (...args: string[]) => checked(run, 'pm2_recovery_failed', 'pm2', args, { env, timeout: 30_000 });
  // The shell may have entered its loop just before an installer changed
  // the selected revision. Re-read the marker while holding install.lock.
  if (readFileSync(join(root, 'recovery-controller'), 'utf8').trim() !== pinned) return;
  const installed = readFileSync(join(pinned, '.installed'), 'utf8').trim();
  if (!isSha(installed) || join(root, 'controllers', installed) !== realpathSync(pinned)) throw new Error('invalid_controller');
  const inventory = async () => {
    const processes = JSON.parse(await pm2('jlist')) as { name: string; pm2_env: { name: string; status: string } }[];
    if (!Array.isArray(processes) || processes.some(row => !row.name || row.name !== row.pm2_env?.name))
      throw new Error('invalid_inventory');
    return processes;
  };
  const start = async (name: string, config: string) => {
    const records = (await inventory()).filter(row => row.name === name);
    if (records.length) {
      if (records.length > 1 || records[0].pm2_env.status !== 'online') log('resident_registered_unhealthy', { app: name });
      return;
    }
    // A process can survive daemon death without a registration. Never launch
    // a replacement while its ownership is alive or cannot be verified.
    let owner = false;
    if (name === controller) owner = (await run('/usr/bin/flock', ['-n', join(root, 'controller.lock'), 'true'], { env })).code !== 0;
    else if (name === local) {
      const path = db + '.serve.lock', lock = readLock(path);
      if (lock) owner = checkOwner(ownerOf(lock.text, 'serve', path));
    } else if (name === deep) owner = deepOwner(data);
    else owner = checkOwner(readStatus(db + '.schedule/catchup.json').identity);
    if (owner) { log('resident_owner_present', { app: name }); return; }
    if (!ready()) throw new Error('daemon_changed');
    await pm2('start', config, '--only', name);
    const observed = (await inventory()).filter(row => row.name === name);
    log(observed.length === 1 ? 'resident_registered' : 'resident_recovery_failed', { app: name });
  };
  // Restore the fixed controller first so an interrupted deploy can reconcile.
  try { await start(controller, join(pinned, 'tools/auto-deploy/ecosystem.config.cjs')); }
  catch { log('resident_recovery_failed', { app: controller }); }
  const state = readState(root);
  if (state.attempt || !state.lastCrawler) { log('crawler_recovery_deferred'); return; }
  const expected = runtimePath(runtime, state.lastCrawler);
  if (currentTarget(link) !== expected || realpathSync(link) !== expected || state.owned[expected] !== state.lastCrawler)
    throw new Error('runtime_drift');
  for (const { name, script } of residents) {
    try {
      if (!lstatSync(join(expected, script), { throwIfNoEntry: false })?.isFile()) continue;
      await start(name, join(link, 'crawler/ecosystem.all.config.cjs'));
    } catch { log('resident_recovery_failed', { app: name }); }
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url) && process.argv[2] === '--locked-pass') {
  const log: Log = (reason, fields) => console.log(JSON.stringify({ at: new Date().toISOString(), reason, ...fields }));
  recoverResidents('/workspace/agamajung', process.cwd(), command, log).catch(() => {
    log('pm2_recovery_unavailable');
    process.exitCode = 1;
  });
}

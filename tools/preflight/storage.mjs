import { closeSync, constants, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkScheduleStorage, scheduleFiles, storageDiagnostic } from '../../crawler/storage-guard.mjs';
import { readCrawlerEnv } from '../../crawler/managed-env.mjs';

const defaultDir = '/workspace/agamajung/data/collector';
const stat = path => lstatSync(path, { throwIfNoEntry: false });
class Unsafe extends Error {}

export function repairStorage(dir = process.env.AGAMAJUNG_COLLECTOR_DIR ?? defaultDir, paths = {}, uid = process.getuid()) {
  const db = join(dir, 'collector.sqlite'), raw = join(dir, 'raw');
  if (resolve(dir) !== dir || !dir.endsWith('/collector') ||
      (paths.COLLECTOR_DB !== undefined && paths.COLLECTOR_DB !== db) ||
      (paths.COLLECTOR_RAW_DIR !== undefined && paths.COLLECTOR_RAW_DIR !== raw)) {
    throw new Unsafe('collector_path_mismatch');
  }

  // Validate the entire allowlist before changing anything, including missing
  // targets below an existing symlink. Never follow links to inspect children.
  const changes = [];
  function check(path, mode = 0o700, create = true) {
    const info = stat(path);
    if (!info) {
      if (create) changes.push({ path, mode, info });
      return false;
    }
    const kind = path.startsWith(db + '.schedule') ? 'schedule' : path.startsWith(raw) ? 'raw'
      : path.startsWith(db + '.watchdog') || path === paths.DEEPSEEK_WEB_STATE_DIR ? 'private_state' : 'database';
    const fail = (reason, check) => { throw new Unsafe(`${reason} storage_kind=${kind} check=${check} phase=initialize`); };
    if (info.uid !== uid) fail('unexpected_owner', 'owner');
    if (info.isSymbolicLink()) fail('symlink_refused', 'symlink');
    if (realpathSync(path) !== path) fail('symlink_refused', 'realpath');
    if (mode === 0o700 ? !info.isDirectory() : !info.isFile() || info.nlink !== 1) fail('unsafe_storage_type', mode === 0o700 ? 'directory' : 'file');
    if ((info.mode & 0o7777) !== mode) changes.push({ path, mode, info });
    return true;
  }
  function ancestors(path) {
    let parent = '/';
    for (const name of dirname(path).split('/').filter(Boolean)) {
      parent = join(parent, name);
      if (stat(parent)?.isSymbolicLink()) throw new Unsafe('symlink_refused');
    }
  }
  ancestors(dir);
  check(dir);
  check(raw);
  if (check(db + '.schedule')) {
    for (const file of scheduleFiles) check(join(db + '.schedule', file), 0o600, false);
  }
  check(db + '.watchdog');
  const present = check(db, 0o600, false);
  for (const suffix of ['-wal', '-shm', '-journal']) check(db + suffix, 0o600, false);

  // RawStore creates only these two levels of two-digit hash buckets.
  const profile = join(raw, 'agamajung');
  function buckets(path, depth) {
    if (!check(path, 0o700, false) || !depth) return;
    for (const name of readdirSync(path)) {
      if (/^[a-f0-9]{2}$/.test(name)) buckets(join(path, name), depth - 1);
    }
  }
  if (check(profile, 0o700, false) && check(join(profile, 'inspected-v1'), 0o700, false)) {
    buckets(join(profile, 'inspected-v1/sha256'), 2);
  }
  const deep = paths.DEEPSEEK_WEB_STATE_DIR;
  if (deep) {
    if (resolve(deep) !== deep || dirname(deep) === '/') throw new Unsafe('invalid_state_path');
    ancestors(deep);
    check(deep);
  }

  for (const { path, mode, info } of changes) {
    if (!info) mkdirSync(path, { recursive: true, mode });
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK |
      (mode === 0o700 ? constants.O_DIRECTORY : 0));
    try {
      const current = fstatSync(fd);
      if (current.uid !== uid || realpathSync(path) !== path ||
          (info && (info.ino !== current.ino || info.dev !== current.dev)) ||
          (mode === 0o600 && current.nlink !== 1)) throw new Unsafe('storage_changed');
      fchmodSync(fd, mode);
      if ((fstatSync(fd).mode & 0o7777) !== mode) throw new Unsafe('chmod_failed');
    } finally { closeSync(fd); }
  }
  if (!present) throw new Unsafe('ERROR collector.sqlite missing; restore database before startup');
  checkScheduleStorage(db);
  return changes.length;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const log = message => console.error(new Date().toISOString(), 'preflight', message);
  try {
    const paths = readCrawlerEnv();
    if (!paths.COLLECTOR_DB || !paths.COLLECTOR_RAW_DIR) throw new Unsafe('collector_paths_required');
    log(`ready repairs=${repairStorage(paths.AGAMAJUNG_COLLECTOR_DIR, paths)}`);
  } catch (error) {
    log(error instanceof Unsafe ? error.message : storageDiagnostic(error) || 'storage_or_configuration_unavailable');
    process.exitCode = 1;
  }
}

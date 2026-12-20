import { lstatSync, mkdirSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

// Never carry a path, OS error message or environment value into a diagnostic.
export class StorageError extends Error {
  constructor(storage_kind, check, phase, code = 'unsafe_directory') {
    super(code);
    this.detail = { storage_kind, check, phase };
  }
}

export function storageDiagnostic(error) {
  if (!(error instanceof StorageError)) return '';
  const { storage_kind, check, phase } = error.detail;
  if (!['schedule', 'raw', 'database', 'private_state'].includes(storage_kind) ||
      !['owner', 'mode', 'symlink', 'directory', 'realpath', 'file'].includes(check) ||
      !['initialize', 'claim', 'summary', 'finish'].includes(phase)) return '';
  return `storage_kind=${storage_kind} check=${check} phase=${phase}`;
}

export function checkedDirectory(path, kind, phase = 'initialize', create = true) {
  const fail = check => { throw new StorageError(kind, check, phase); };
  if (resolve(path) !== path) fail('realpath');
  try {
    let cursor = '/';
    for (const part of path.split('/').filter(Boolean)) {
      cursor = join(cursor, part);
      const entry = lstatSync(cursor, { throwIfNoEntry: false });
      if (!entry) break;
      if (entry.isSymbolicLink()) fail('symlink');
      if (!entry.isDirectory()) fail('directory');
    }
    if (create) mkdirSync(path, { recursive: true, mode: 0o700 });
    const entry = lstatSync(path);
    if (entry.isSymbolicLink()) fail('symlink');
    if (!entry.isDirectory()) fail('directory');
    if (entry.uid !== process.getuid()) fail('owner');
    if (realpathSync(path) !== path) fail('realpath');
    if ((entry.mode & 0o7777) !== 0o700) fail('mode');
  } catch (error) {
    if (error instanceof StorageError) throw error;
    fail('directory');
  }
}

export function checkedFile(path, kind, phase = 'initialize') {
  const fail = check => { throw new StorageError(kind, check, phase, 'unsafe_file'); };
  let entry = lstatSync(path, { throwIfNoEntry: false });
  // The last SQLite connection can unlink a sidecar between lookup and stat.
  // Recheck the current name, including any replacement's owner, type and mode.
  if (kind === 'database' && /-(?:wal|shm|journal)$/.test(path)) {
    for (let attempt = 0; entry?.nlink === 0 && attempt < 5; attempt++) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1);
      entry = lstatSync(path, { throwIfNoEntry: false });
    }
  }
  if (!entry) return;
  if (entry.isSymbolicLink()) fail('symlink');
  if (!entry.isFile() || entry.nlink !== 1) fail('file');
  if (entry.uid !== process.getuid()) fail('owner');
  if ((entry.mode & 0o7777) !== 0o600) fail('mode');
}

export const scheduleFiles = ['discover.json', 'collect.json', 'discover-sources.json',
  'backfill-engine.json', 'scheduler.json', 'catchup.json'];

export function checkScheduleStorage(db, phase = 'initialize') {
  checkedDirectory(dirname(db), 'database', phase, false);
  const dir = db + '.schedule';
  if (!lstatSync(dir, { throwIfNoEntry: false })) return;
  checkedDirectory(dir, 'schedule', phase, false);
  for (const file of scheduleFiles) checkedFile(join(dir, file), 'schedule', phase);
}

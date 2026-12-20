import { execFile } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { repairStorage } from '../tools/preflight/storage.mjs';

let root: string, dir: string, db: string;
const mode = (path: string) => statSync(path).mode & 0o7777;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'boot-'));
  dir = join(root, 'collector');
  db = join(dir, 'collector.sqlite');
  vi.stubEnv('AGAMAJUNG_COLLECTOR_DIR', dir);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

test('repairs only known directories and SQLite files, once', () => {
  const dirs = [dir, db + '.schedule', db + '.watchdog', join(root, 'deep'), ...[
    'raw', 'raw/agamajung', 'raw/agamajung/inspected-v1', 'raw/agamajung/inspected-v1/sha256',
    'raw/agamajung/inspected-v1/sha256/ab', 'raw/agamajung/inspected-v1/sha256/ab/01',
  ].map(p => join(dir, p))];
  for (const path of dirs) { mkdirSync(path); chmodSync(path, 0o755); }
  const files = ['', '-shm', '-wal', '-journal'].map(s => db + s);
  for (const path of [...files, db + '.lock']) { writeFileSync(path, 'persist'); chmodSync(path, 0o644); }
  const unknown = join(dir, 'raw/legacy');
  mkdirSync(unknown); chmodSync(unknown, 0o755);
  const paths = { COLLECTOR_DB: db, COLLECTOR_RAW_DIR: join(dir, 'raw'), DEEPSEEK_WEB_STATE_DIR: dirs[3] };
  expect(repairStorage(undefined, paths)).toBe(dirs.length + files.length);
  for (const path of dirs) expect(mode(path)).toBe(0o700);
  for (const path of files) expect(mode(path)).toBe(0o600);
  expect(mode(db + '.lock')).toBe(0o644);
  expect(mode(unknown)).toBe(0o755);
  expect(readFileSync(db, 'utf8')).toBe('persist');
  expect(repairStorage(dir, paths)).toBe(0);
});

test('creates private directories but blocks startup without the existing DB', () => {
  expect(() => repairStorage()).toThrow('collector.sqlite missing');
  for (const path of [dir, join(dir, 'raw'), db + '.schedule', db + '.watchdog']) expect(mode(path)).toBe(0o700);
  expect(existsSync(db)).toBe(false);
});

test.each(['raw', 'collector.sqlite.schedule', 'collector.sqlite', 'collector.sqlite-wal'])('rejects linked %s before changing any mode', name => {
  mkdirSync(dir); chmodSync(dir, 0o755);
  symlinkSync(root, join(dir, name));
  expect(() => repairStorage()).toThrow('symlink_refused');
  expect(mode(dir)).toBe(0o755);
  expect(existsSync(db + '.watchdog')).toBe(false);
});

test('rejects a linked parent, noncanonical or inconsistent paths and a different owner', () => {
  symlinkSync(root, join(root, 'alias'));
  expect(() => repairStorage(join(root, 'alias/collector'))).toThrow('symlink_refused');
  for (const path of ['/', 'collector', root, dir + '/../collector']) expect(() => repairStorage(path)).toThrow('collector_path_mismatch');
  expect(() => repairStorage(dir, { COLLECTOR_DB: join(root, 'other') })).toThrow('collector_path_mismatch');
  mkdirSync(dir); chmodSync(dir, 0o755);
  expect(() => repairStorage(dir, {}, statSync(dir).uid + 1)).toThrow('unexpected_owner');
  expect(mode(dir)).toBe(0o755);
});

test('every managed entry point runs the wrapper before Node preloads', () => {
  const ecosystem = createRequire(import.meta.url)('../crawler/ecosystem.all.config.cjs');
  for (const app of [...ecosystem.apps, ecosystem.app(ecosystem.instagram)]) {
    expect(app.interpreter).toBe(join(app.cwd, 'tools/preflight/node.sh'));
    expect(app.node_args.slice(0, 4)).toEqual(['--import', 'tsx', '--import', join(app.cwd, 'crawler/load-managed-env.mjs')]);
  }
  expect(readFileSync('tools/auto-deploy/run.sh', 'utf8')).toContain('exec "$PWD/tools/preflight/node.sh" --import tsx tools/auto-deploy/index.ts');
  const unit = readFileSync('crawler/systemd/agamajung-collector-catchup.service', 'utf8');
  expect(unit).toContain('ExecStartPre=/workspace/agamajung/runtime/current/tools/preflight/node.sh --check-only\nExecStart=/workspace/agamajung/runtime/current/node_modules/node/bin/node');
});

test('simultaneous boots use one fake npm ci, recheck the lock and exec local Node with the original arguments', async () => {
  const wrapper = join(root, 'tools/preflight/node.sh');
  mkdirSync(join(root, 'tools/preflight'), { recursive: true });
  for (const file of ['node.sh', 'storage.mjs']) copyFileSync('tools/preflight/' + file, join(root, 'tools/preflight', file));
  mkdirSync(join(root, 'crawler'));
  copyFileSync('crawler/storage-guard.mjs', join(root, 'crawler/storage-guard.mjs'));
  writeFileSync(join(root, 'crawler/managed-env.mjs'), `export const readCrawlerEnv = () => (${JSON.stringify({
    COLLECTOR_DB: db, COLLECTOR_RAW_DIR: join(dir, 'raw'),
  })});`);
  mkdirSync(dir); writeFileSync(db, 'fixture');
  writeFileSync(join(root, 'package-lock.json'), '{}');
  writeFileSync(join(root, 'npm'), `#!/bin/bash
set -eu
[[ "$*" == "ci --include=dev" ]]
echo ci >> calls
mkdir -p node_modules/node/bin node_modules/tsx
[[ -x node_modules/node/bin/node ]] || cp "${process.execPath}" node_modules/node/bin/node
touch node_modules/tsx/index.js
`, { mode: 0o700 });
  const run = () => promisify(execFile)(wrapper, ['-e', 'require("fs").appendFileSync("started", process.execPath+"\\n")'], {
    cwd: root, env: { NODE_ENV: 'test', HOME: root, PATH: root + ':/usr/bin:/bin', AGAMAJUNG_COLLECTOR_DIR: dir },
  });
  await Promise.all([run(), run()]);
  expect(readFileSync(join(root, 'started'), 'utf8')).toBe((join(root, 'node_modules/node/bin/node') + '\n').repeat(2));
  expect(readFileSync(join(root, 'calls'), 'utf8')).toBe('ci\n');
  writeFileSync(join(root, 'package-lock.json'), '{"changed":true}');
  await run();
  rmSync(join(root, 'node_modules/tsx/index.js'));
  await run();
  expect(readFileSync(join(root, 'calls'), 'utf8')).toBe('ci\nci\nci\n');
  rmSync(db);
  await expect(run()).rejects.toMatchObject({ code: 1 });
  expect(existsSync(db)).toBe(false);
  expect(readFileSync(join(root, 'started'), 'utf8').trim().split('\n')).toHaveLength(4);
  rmSync(join(root, 'node_modules'), { recursive: true });
  symlinkSync(root, join(root, 'node_modules'));
  await expect(run()).rejects.toMatchObject({ code: 1 });
  expect(readFileSync(join(root, 'calls'), 'utf8')).toBe('ci\nci\nci\n');
});

test('summary file checks reject links and foreign ownership with path-free diagnostics', () => {
  mkdirSync(dir, { mode: 0o700 });
  mkdirSync(db + '.schedule', { mode: 0o700 });
  const summary = db + '.schedule/discover.json';
  symlinkSync(root, summary);
  expect(() => repairStorage(dir)).toThrow('storage_kind=schedule check=symlink phase=initialize');
  expect(() => repairStorage(dir, {}, statSync(dir).uid + 1)).toThrow('storage_kind=database check=owner phase=initialize');
  rmSync(summary);
  writeFileSync(summary, '{}');
  chmodSync(summary, 0o644);
  writeFileSync(db, '', { mode: 0o600 });
  repairStorage(dir);
  expect(mode(summary)).toBe(0o600);
});

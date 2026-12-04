import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { DeployError } from './state';
import type { Command } from './command';

export function isRuntimePath(runtime: string, path: string) {
  const name = basename(path);
  return name.startsWith('main-') && name.length > 5 && path === join(runtime, name);
}

export function runtimeDirectory(runtime: string, path: string) {
  if (!isRuntimePath(runtime, path) || realpathSync(runtime) !== runtime) throw new DeployError('runtime_path_invalid');
  return lstatSync(path, { throwIfNoEntry: false });
}

// mountinfo escapes spaces, tabs, newlines and backslashes in paths.
export function hasRuntimeMount(path: string, mounts = readFileSync('/proc/self/mountinfo', 'utf8')) {
  return mounts.trimEnd().split('\n').some(line => {
    const mount = line.split(' ')[4]?.replace(/\\([0-7]{3})/g, (_, octal) => String.fromCharCode(parseInt(octal, 8)));
    return mount === path || mount?.startsWith(path + '/');
  });
}

// Use byte paths from procfs, including the kernel's deleted-path marker.
// Scan each thread because threads can have separate cwd and fd tables.
// The isolated interpreter reports only the result. Any procfs error other
// than a disappearing process, fd or link fails the scan.
const procScan = String.raw`
import os
import sys

def entries(path):
    try:
        return os.listdir(path)
    except (FileNotFoundError, ProcessLookupError):
        return ()

def references(link, path):
    try:
        target = os.readlink(link)
    except (FileNotFoundError, ProcessLookupError):
        return False
    return target == path or target == path + b' (deleted)' or target.startswith(path + b'/')

def busy(proc, path):
    for pid in entries(proc):
        if not pid.isdigit():
            continue
        tasks = proc + b'/' + pid + b'/task/'
        for tid in entries(tasks):
            task = tasks + tid + b'/'
            if any(references(task + name, path) for name in (b'cwd', b'exe', b'root')):
                return True
            fds = task + b'fd/'
            if any(references(fds + fd, path) for fd in entries(fds)):
                return True
    return False

print('busy' if busy(os.fsencode(sys.argv[1]), os.fsencode(sys.argv[2])) else 'clear')
`;

export async function runtimeInUse(run: Command, path: string) {
  const python = '/usr/bin/python3';
  const args = ['-I', '-S', '-c', procScan, '/proc', resolve(path)];
  const { code, stdout } = process.getuid?.() === 0
    ? await run(python, args, { timeout: 30_000 })
    : await run('/usr/bin/sudo', ['-n', '--', python, ...args], { timeout: 30_000 });
  if (code !== 0 || !['clear\n', 'busy\n'].includes(stdout)) throw new DeployError('runtime_proc_scan_failed');
  return stdout === 'busy\n';
}

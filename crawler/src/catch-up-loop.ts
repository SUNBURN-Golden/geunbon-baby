import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { storageDiagnostic } from '../storage-guard.mjs';
import { runCatchUp, type CatchUpOptions } from './catch-up';
import { publish } from './collector-events';
import { identity } from './process-identity';
import { writePrivate } from './private-state';
import type { CollectorStore } from './store';

const PERIOD = 300_000;
const HEARTBEAT = 15_000;
const timer = 'agamajung-collector-catchup.timer';

export function timerOwnsCatchUp() {
  const runtime = process.env.XDG_RUNTIME_DIR ?? '/run/user/' + process.getuid!();
  for (const [scope, manager] of [['--system', '/run/systemd/system'], ['--user', join(runtime, 'systemd/private')]]) {
    if (!existsSync(manager)) continue;
    const result = spawnSync('systemctl', [scope, '--no-pager', '--no-ask-password', 'show',
      '--property=LoadState,ActiveState,UnitFileState', timer], {
      encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'],
      env: { NODE_ENV: 'production', PATH: '/usr/bin:/bin', XDG_RUNTIME_DIR: runtime, LC_ALL: 'C' },
    });
    if (/^LoadState=not-found$/m.test(result.stdout)) continue;
    // An unreadable manager cannot prove that the timer is idle.
    if (result.status !== 0 || !/^ActiveState=(?:inactive|failed)$/m.test(result.stdout) ||
        /^UnitFileState=enabled(?:-runtime)?$/m.test(result.stdout)) return true;
  }
  return false;
}

// The 15-second wake-up compares wall time, so a resumed machine evaluates
// immediately without replaying elapsed timer ticks. Only runCatchUp holds locks.
export async function runCatchUpLoop(store: CollectorStore, options: CatchUpOptions, {
  timerActive = timerOwnsCatchUp,
  pause = (ms: number, signal: AbortSignal) => sleep(ms, undefined, { signal }).catch(() => {}),
  pass = runCatchUp,
} = {}) {
  const { signal } = options;
  const owner = identity();
  let next = store.now(), evaluated: number | null = null;
  let outcome = 'starting';
  const beat = () => {
    try {
      writePrivate(store.file + '.schedule/catchup.json', { at: store.now(), identity: owner, evaluated, outcome });
    } catch (error) { console.error('catchup_heartbeat_failed', storageDiagnostic(error)); }
  };
  const timer = setInterval(beat, HEARTBEAT);
  try {
    while (!signal.aborted) {
      if (store.now() >= next || next - store.now() > PERIOD) {
        evaluated = store.now();
        outcome = 'running';
        beat();
        try {
          outcome = timerActive() ? 'systemd_timer_active' : (await pass(store, options)).outcome;
        } catch (error) {
          outcome = 'failed';
          console.error('catchup_pass_failed', storageDiagnostic(error));
        }
        beat();
        publish({ schema_version: 1, event: 'catch_up_pass', generated_at: new Date(store.now()).toISOString(), outcome });
        next = store.now() + PERIOD;
      }
      if (!signal.aborted) {
        const beforeSleep = store.now();
        await pause(Math.min(HEARTBEAT, next - beforeSleep), signal);
        if (store.now() - beforeSleep > 2 * HEARTBEAT) next = store.now();
      }
    }
  } finally { clearInterval(timer); }
  return { outcome: 'interrupted', reason: 'shutdown' };
}

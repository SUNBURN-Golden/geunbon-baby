import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';

const h = vi.hoisted(() => ({ runCatchUp: vi.fn() }));
vi.mock('../crawler/src/catch-up', async importOriginal => ({
  ...(await importOriginal<typeof import('../crawler/src/catch-up')>()),
  runCatchUp: h.runCatchUp,
}));

import { invocation } from '../crawler/src/collector-events';
import { main } from '../crawler/src/local-worker';

afterEach(() => {
  h.runCatchUp.mockReset();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'catchup-signals-'));
  vi.stubEnv('COLLECTOR_DB', join(dir, 'collector.sqlite'));
  vi.stubEnv('COLLECTOR_RAW_DIR', join(dir, 'raw'));
  vi.stubEnv('COLLECTOR_SITE_URL', '');
  const argv = process.argv;
  process.argv = ['node', 'local-worker.ts', 'catch-up'];
  return { restore() { process.argv = argv; rmSync(dir, { recursive: true, force: true }); } };
}

function capture() {
  const out: string[] = [], err: string[] = [];
  vi.spyOn(console, 'log').mockImplementation(line => { out.push(String(line)); });
  vi.spyOn(console, 'error').mockImplementation(line => { err.push(String(line)); });
  return () => [...out, ...err].flatMap(line => {
    try { return [JSON.parse(line) as Record<string, unknown>]; } catch { return []; }
  });
}

// The catch-up branch is exercised through main() with runCatchUp mocked, so a
// regression in the SIGINT/SIGTERM wiring (the core of the slot-loss fix) fails
// here even though runCatchUp() itself is covered separately.
test('SIGINT during an in-flight job records signal_received completed:false and still emits service_stop', async () => {
  const f = setup();
  const events = capture();
  try {
    h.runCatchUp.mockImplementation(async (_store: unknown, options: {
      signal: AbortSignal; onJob: (state: Record<string, unknown>) => void;
    }) => {
      options.onJob({ job: 'discover', callId: null, finished: false });
      process.emit('SIGINT');
      options.onJob({ job: 'discover', callId: 'call-1', finished: true });
      expect(options.signal.aborted).toBe(true);
      return { outcome: 'interrupted', reason: 'shutdown' };
    });
    const context = invocation('catch-up', 'scheduled');
    await main(context);

    expect(events().find(event => event.reason === 'signal_received')).toMatchObject({
      event: 'diagnostic', reason: 'signal_received', signal: 'SIGINT',
      job: 'discover', source: 'scheduled', call_id: null, completed: false,
    });
    expect(events()).toContainEqual(expect.objectContaining({
      event: 'service_stop', job: 'catch-up', outcome: 'interrupted', reason: 'shutdown',
    }));
    expect(context.completed).toBe(true);
  } finally { f.restore(); }
});

test('SIGTERM after the current job finished records completed:true', async () => {
  const f = setup();
  const events = capture();
  try {
    h.runCatchUp.mockImplementation(async (_store: unknown, options: {
      onJob: (state: Record<string, unknown>) => void;
    }) => {
      options.onJob({ job: 'collect', callId: 'call-2', finished: true });
      process.emit('SIGTERM');
      return { outcome: 'succeeded', reason: 'completed' };
    });
    await main(invocation('catch-up', 'scheduled'));

    expect(events().find(event => event.reason === 'signal_received')).toMatchObject({
      signal: 'SIGTERM', job: 'collect', call_id: 'call-2', completed: true,
    });
  } finally { f.restore(); }
});

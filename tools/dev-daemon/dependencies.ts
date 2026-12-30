import type { State, Task } from './types';

// r2, 2026-12-29. Empty arrays are explicit roots. Neither a filename nor
// prerequisites claimed by a model can add a row to this table.
export const POLICY = 'agmj-r2' as const;
const diagnostics = ['AGMJ-01A', 'AGMJ-01B', 'AGMJ-01C', 'AGMJ-01D', 'AGMJ-01E'];
const routing = ['AGMJ-02A', 'AGMJ-02B', 'AGMJ-02C', 'AGMJ-02D', 'AGMJ-02E'];
const prices = ['AGMJ-03A', 'AGMJ-03B'];
export const dependencies: Readonly<Record<string, readonly string[]>> = {
  'AGMJ-05A': [],
  'AGMJ-01A': [],
  'AGMJ-03A': ['AGMJ-01A'],
  'AGMJ-02A': ['AGMJ-01A'],
  'AGMJ-02B': ['AGMJ-02A'],
  'AGMJ-02C': ['AGMJ-02B'],
  'AGMJ-02D': ['AGMJ-01A'],
  'AGMJ-02E': ['AGMJ-02D'],
  'AGMJ-02F': ['AGMJ-02A'],
  'AGMJ-02G': routing,
  'AGMJ-02H': ['AGMJ-02G'],
  'AGMJ-01B': ['AGMJ-01A'],
  'AGMJ-01C': ['AGMJ-01B', 'AGMJ-02B', 'AGMJ-02C'],
  'AGMJ-01D': ['AGMJ-01B'],
  'AGMJ-01E': ['AGMJ-01A', 'AGMJ-01C', 'AGMJ-03A'],
  'AGMJ-03B': ['AGMJ-03A', 'AGMJ-01B'],
  'AGMJ-04A': [...diagnostics, ...routing, 'AGMJ-02F', 'AGMJ-02G', 'AGMJ-02H', ...prices],
  'AGMJ-04B': ['AGMJ-04A'],
  'AGMJ-05B': ['AGMJ-05A'],
  'AGMJ-06A': [...diagnostics, ...prices],
  'AGMJ-06B': ['AGMJ-06A', 'AGMJ-04B'],
};

export function ticketId(title: string) {
  const id = /^\[(AGMJ-\d{2}[A-Z]?)\](?=\s|\[|$)/.exec(title)?.[1];
  return id && title.match(/\[AGMJ-/gi)?.length === 1 ? id : undefined;
}

export function requirements(body: string) {
  return [...body.matchAll(/^\s*[-*]\s+(M[1-9]\d*)[ \t\u3000]+\S/gm)].map(m => m[1]);
}

export const oid = (value: string | undefined) => !!value && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value);

function merged(state: State, id: string) {
  const proof = state.merged?.[id];
  return proof?.policy === POLICY && proof.ticket === id && proof.state === 'MERGED' &&
    proof.base === 'main' && oid(proof.baseOid) && oid(proof.mergeCommit) && oid(proof.tree) &&
    oid(proof.commit) && proof.head === proof.commit && /^[a-f0-9]{64}$/.test(proof.review) &&
    /^https:\/\/github\.com\/SUNBURN-Golden\/geunbon-baby\/pull\/[1-9]\d*$/.test(proof.pr);
}

export function holdReason(state: State, task: Pick<Task, 'title' | 'body'>) {
  const id = ticketId(task.title);
  if (id && /^AGMJ-0[1-6]$/.test(id)) return 'Legacy original held: ' + id;
  if (!id || !Object.hasOwn(dependencies, id)) return 'No exact ticket in ' + POLICY;
  const must = requirements(task.body);
  if (!must.length || new Set(must).size !== must.length) return 'Missing or duplicate MUST IDs';
  if (merged(state, id)) return 'Already merged: ' + id;
  const missing = dependencies[id].filter(item => !merged(state, item));
  if (missing.length) return 'Awaiting merged evidence: ' + missing.join(', ');
}

// The scheduled, read-only audit has a fixed internal ID and depends on
// ten more confirmed merges. Any generated ticket goes through holdReason.
export function activeHold(state: State, task: Task) {
  if (task.run?.policy !== POLICY) return 'Legacy checkpoint without r2 prerequisites';
  if (task.kind === 'audit') {
    const count = state.auditedThrough + 10;
    return task.auditAt === count && state.mergedPrs >= count && task.id === 'audit-' + String(count).padStart(6, '0')
      ? undefined : 'Invalid scheduled audit prerequisites';
  }
  return holdReason(state, task);
}

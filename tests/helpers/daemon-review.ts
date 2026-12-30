import type { Review, ReviewScope } from '../../tools/dev-daemon/review-policy';

export const scope: ReviewScope = { version: 'fixture', must: ['M1', 'M2', 'M3'], open: [] };
export const ticket = (id = 'AGMJ-05A', title = 'Improve site') =>
  `# [${id}] ${title}\n\n- M1　First\n- M2 Second\n- M3 Third`;
const check = (i: number) => ({ id: 'C' + i, method: 'replay fixture ' + i });

export function report(failures = 0, previous = 0): Review {
  return {
    version: scope.version, complete: true, designChange: false,
    must: scope.must.map(id => ({ id, result: 'PASS', evidence: 'file.ts:10 static proof for ' + id })),
    prior: previous ? [{ id: 'budget', state: failures ? 'OPEN' : 'FIXED', evidence: 'Exercised all checks against the new reservation',
      fixed: Array.from({ length: Math.max(0, previous - failures) }, (_, i) => ({
        ...check(i + failures), result: 'PASS', evidence: `Fixture ${i + failures} reserved once across concurrent retries`,
      })) }] : [],
    blockers: failures ? [{ id: 'budget', kind: 'SAFETY', severity: 'P2', location: 'file.ts:429', rule: 'budget',
      trigger: 'concurrent retries', actual: 'reserved twice', impact: 'exceeds cap',
      check: Array.from({ length: failures }, (_, i) => check(i)) }] : [],
    followups: [],
  };
}

export function reply(data = report()) {
  return 'REVIEW_JSON: ' + JSON.stringify(data) + '\nVERDICT: ' + (data.blockers.length ? 'CHANGES' : 'APPROVE');
}
export const approve = reply();
export const changes = reply(report(1));

import { FIX_WINDOW } from './budget';
import { normalizeAnswer } from './stages';
import type { Decision } from './types';

type Check = { id: string; method: string };
type ResolvedCheck = Check & { result: 'PASS'; evidence: string };
export interface Blocker {
  id: string;
  kind: 'REGRESSION' | 'MUST' | 'SAFETY';
  severity: 'P0' | 'P1' | 'P2';
  location: string;
  rule: string;
  trigger: string;
  actual: string;
  impact: string;
  check: Check[];
}
export interface Review {
  version: string;
  complete: boolean;
  designChange: boolean;
  must: { id: string; result: 'PASS' | 'FAIL' | 'UNKNOWN'; evidence: string }[];
  prior: { id: string; state: 'OPEN' | 'FIXED' | 'REOPENED'; evidence: string; fixed: ResolvedCheck[] }[];
  blockers: Blocker[];
  followups: { id: string; location: string; impact: string; next: string }[];
}
export interface ReviewScope { version: string; must: string[]; open: Blocker[] }

const text = (value: unknown) => typeof value === 'string' && !!value.trim();
const id = (value: unknown) => typeof value === 'string' && /^[a-zA-Z0-9][\w.-]{0,79}$/.test(value);
const unique = (values: string[]) => values.every(id) && new Set(values).size === values.length;
const same = (a: string[], b: string[]) => unique(a) && unique(b) && a.length === b.length && a.every(x => b.includes(x));
const shape = (item: object, keys: string) => !!item && typeof item === 'object' && same(Object.keys(item), keys.split(' '));
const items = (list: { id: string }[]) => Array.isArray(list) && unique(list.map(row => row?.id));
export const invariants = ['publication', 'price', 'expiry', 'approval', 'credentials', 'data', 'recovery',
  'shutdown', 'budget', 'isolation', 'receipts', 'migration', 'deployment', 'merge', 'evidence'];

// Contradictory formatting can hide a negative decision in the JSON even
// when the last line says APPROVE. A correction cannot retract that evidence.
export function reportedProblems(answer: string) {
  for (const line of normalizeAnswer(answer).split('\n')) {
    if (!line.startsWith('REVIEW_JSON:')) continue;
    try {
      const data = JSON.parse(line.slice('REVIEW_JSON:'.length)) as Partial<Review>;
      if (data.complete === false || data.designChange || data.blockers?.length ||
          data.must?.some(m => m.result !== 'PASS') || data.prior?.some(p => p.state !== 'FIXED')) return true;
    } catch { /* Only parseReview can authorize a corrected answer. */ }
  }
  return false;
}

// Only the isolated final answer can satisfy this contract. The permissive
// historical VERDICT scanner is used solely for transport diagnostics.
export function parseReview(answer: string, scope: ReviewScope): { review: Review; decision: Decision } | undefined {
  const match = /^REVIEW_JSON: (\{[^\r\n]*\})\nVERDICT: (APPROVE|CHANGES)\n?$/.exec(normalizeAnswer(answer));
  if (!match || !scope.must.length) return;
  let review: Review;
  // JSON.parse normally accepts repeated keys, losing contradictory data.
  const fields = match[1].match(/"(?:[^"\\]|\\.)*"\s*:/g)?.length ?? 0;
  let count = 0;
  try {
    review = JSON.parse(match[1], (_, value) => {
      if (value && typeof value === 'object' && !Array.isArray(value)) count += Object.keys(value).length;
      return value;
    });
  } catch { return; }
  if (fields !== count || !shape(review, 'version complete designChange must prior blockers followups') ||
      review.version !== scope.version || review.complete !== true || typeof review.designChange !== 'boolean' ||
      !items(review.must) || !items(review.prior) || !items(review.blockers) || !items(review.followups)) return;
  const { must, prior, blockers, followups } = review;
  if (!same(must.map(m => m.id), scope.must) || must.some(m => !shape(m, 'id result evidence') ||
      !['PASS', 'FAIL'].includes(m.result) || !text(m.evidence))) return;
  if (!same(prior.map(p => p.id), scope.open.map(b => b.id))) return;
  for (const b of blockers) {
    if (!shape(b, 'id kind severity location rule trigger actual impact check') ||
        !['REGRESSION', 'MUST', 'SAFETY'].includes(b.kind) || !['P0', 'P1', 'P2'].includes(b.severity) ||
        ![b.location, b.rule, b.trigger, b.actual, b.impact].every(text) ||
        (b.kind === 'SAFETY' && !invariants.includes(b.rule)) ||
        (b.kind === 'MUST' && !must.some(m => m.id === b.rule && m.result === 'FAIL')) ||
        !items(b.check) || !b.check.length || b.check.some(c => !shape(c, 'id method') || !text(c.method))) return;
  }
  if (must.some(m => m.result === 'FAIL' && !blockers.some(b => b.kind === 'MUST' && b.rule === m.id))) return;
  for (const p of prior) {
    if (!shape(p, 'id state evidence fixed') || !text(p.evidence) || !['OPEN', 'FIXED', 'REOPENED'].includes(p.state) ||
        !items(p.fixed)) return;
    const previous = scope.open.find(b => b.id === p.id)!;
    const current = blockers.find(b => b.id === p.id);
    if ((p.state === 'FIXED') !== !current || (current && (previous.kind !== current.kind || previous.rule !== current.rule))) return;
    // A missing case is not a pass. Every former (root, check) needs
    // evidence of a fix or the identical method under its original ID.
    if (p.fixed.some(f => !shape(f, 'id method result evidence') || f.result !== 'PASS' || !text(f.evidence) ||
        !previous.check.some(c => c.id === f.id && c.method === f.method) || current?.check.some(c => c.id === f.id))) return;
    if (previous.check.some(c => !p.fixed.some(f => f.id === c.id) &&
        !current?.check.some(n => n.id === c.id && n.method === c.method))) return;
  }
  if (followups.some(f => !shape(f, 'id location impact next') || ![f.location, f.impact, f.next].every(text) ||
      blockers.some(b => b.id === f.id) || prior.some(p => p.id === f.id))) return;
  const decision = blockers.length ? 'CHANGES' : 'APPROVE';
  if (decision !== match[2] || (!blockers.length && review.designChange)) return;
  return { review, decision };
}

function reduced(previous: string[], current: string[]) {
  return current.length < previous.length && current.every(key => previous.includes(key));
}
function casesFor(review: Review, root?: string) {
  return review.blockers.filter(b => !root || root === b.id).flatMap(b => b.check.map(c => b.id + '/' + c.id));
}

export function stopFix(reviews: Review[], round: number, remaining: number) {
  const last = reviews.at(-1)!, previous = reviews.at(-2), earlier = reviews.at(-3);
  if (round >= 4 || reviews.length >= 5) return 'PARKED_LIMIT: build review limit reached';
  if (earlier && previous && last.blockers.some(({ id }) => {
    const a = casesFor(earlier, id), b = casesFor(previous, id), c = casesFor(last, id);
    return a.length && b.length && !reduced(a, b) && !reduced(b, c);
  })) return 'PARKED_REDESIGN: no progress for the same root in two rounds';
  if (remaining < FIX_WINDOW) return 'PARKED_TIME: less than 45 minutes remain';
  if (round >= 2 && (!previous || last.designChange || !reduced(casesFor(previous), casesFor(last)))) {
    return 'PARKED_SPLIT: new blocker, design change or no strict reduction';
  }
}

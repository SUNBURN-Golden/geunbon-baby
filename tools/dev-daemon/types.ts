import type { Review } from './review-policy';

export interface Run {
  policy: 'agmj-r2';
  startedAt: number;
  quotaMs: number;
  waitSince?: number;
  warnedAt?: number;
  calls: number;
  writing?: Stage;
  checks: { label: string; log: string; code?: number }[];
  fixes?: { round: number; summary: string }[];
  reviews: Review[];
  reviewedPaths?: Record<string, string>;
  designRevisions: number;
  designReview?: Review;
  base?: string;
  originalBase?: string;
  pendingBase?: string;
  remoteHead?: string;
  approval?: { base: string; key: string; fingerprint: string; version: string };
}

export type Provider = 'claude' | 'codex' | 'glm' | 'devin' | 'agy' | 'deepseek-api' | 'zai-api';
export type Stage = 'prepare' | 'design' | 'design-review' | 'design-revise' | 'build' |
  'build-review' | 'review-fix' | 're-review' | 'validate' | 'commit' | 'publish' | 'merge' | 'audit' | 'audit-enqueue' | 'done' | 'failed';
export type ModelKey = 'fable' | 'astra63' | 'astra6' | 'opus55' | 'sol61' | 'sonnet' | 'glm' | 'swe2' | 'neon' | 'glm-review' | 'deepseek-flash';
export interface Model { provider: Provider; id: string; effort?: Choice['effort']; note?: string }
export interface Choice { model: ModelKey; effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max' }
export interface ModelsConfig { models: Record<ModelKey, Model> }
export interface Task {
  id: string;
  file: string;
  title: string;
  body: string;
  branch: string;
  worktree: string;
  kind: 'task' | 'audit';
  stage: Stage;
  round: number;
  outputs: Partial<Record<Stage, string>>;
  attempts: number;
  run?: Run;
  lastStage?: Stage;
  parked?: string;
  wakeAt?: string;
  summary?: string;
  verdict?: 'APPROVE' | 'CHANGES';
  pr?: string;
  commit?: string;
  reviewedFingerprint?: string;
  validatedTree?: string;
  validatedParent?: string;
  auditAt?: number;
  cleanup?: { status: 'complete' | 'incomplete'; reason?: string; log?: string; worktree: string; directory?: 'present' | 'absent' | 'unknown' };
  finalization?: { destination: 'done' | 'failed'; digest: string; summary: string };
  reviewProgress?: ReviewProgress;
  reviewHistory?: ReviewProgress[];
}
export interface State {
  version: 1;
  mergedPrs: number;
  auditedThrough: number;
  active?: Task;
  held?: Record<string, string>;
  merged?: Record<string, {
    policy: 'agmj-r2'; ticket: string; state: 'MERGED'; base: 'main'; baseOid: string; review: string;
    tree: string; commit: string; head: string; mergeCommit: string; pr: string;
  }>;
  updatedAt: string;
}
export interface Command {
  timeoutMs?: number;
  bin: string;
  args: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  log: string;
  answerFormat?: 'agy-stream-json';
  zaiReview?: { prompt: string; readOnly: boolean; phase?: 'original' | 'clarification'; model: string };
  deepseekReview?: { prompt: string; readOnly: boolean; phase?: 'original' | 'clarification' };
  answerFile?: string;
  /** Model print-mode stream artifacts; ordinary commands retain existing behavior. */
  captureStreams?: boolean;
  input?: { text: string; transport: 'stdin' | 'file' };
  /** Keep consuming stdout after this byte limit, without storing or logging it. */
  stdoutLimitBytes?: number;
}
export interface Result { code: number; output: string; answer: string; stdout?: string; stderr?: string; stdoutTruncated?: boolean }
export type Execute = (command: Command) => Promise<Result>;

export type Decision = 'APPROVE' | 'CHANGES';
export type AnswerSource = 'agy-result' | 'api-message' | 'final-answer-file' | 'stdout' | 'combined' | 'stream-unknown';
export interface ReviewInvocation {
  log: string;
  status: 'issued' | 'completed';
  result?: Result;
  answerSource?: AnswerSource;
  outcome?: string;
}
export interface ReviewAttempt {
  cycle: number;
  modelIndex: number;
  original: ReviewInvocation;
  clarification?: ReviewInvocation;
}
export interface ReviewProgress {
  key: string;
  cycle: number;
  pending?: { version: string; decision: Decision; answer: string; reviewedPaths?: Run['reviewedPaths'] };
  applied?: boolean;
  quotaPause?: { wakeAt: string; summary: string };
  attempts: ReviewAttempt[];
}

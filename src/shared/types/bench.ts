/** Benchmark: the models on this computer measured on the same tasks, graded by code wherever possible. */
import type { ThinkingLevel } from './chat';
import type { ModelRef } from './models';

export type BenchSuiteId = 'reasoning' | 'instructions' | 'coding' | 'tools' | 'bugs' | 'speed';

/** Quick: a subset of the Full tasks with a shorter answer limit, for a first look in minutes rather than an hour. */
export type BenchMode = 'quick' | 'full';

/** Tokens an answer may use in a Quick run; a model that needs more fails the task. */
export const QUICK_MAX_TOKENS = 4096;

export interface BenchSuiteInfo {
  id: BenchSuiteId;
  title: string;
  description: string;
  /** Tasks in one repeat (for the fixed benchmark version), Full and Quick. */
  taskCount: number;
  quickTaskCount: number;
  /** Measured only (no pass/fail): Speed. */
  measureOnly?: boolean;
}

/** Tasks change only when this changes, so runs with the same version compare. */
export const BENCH_VERSION = 1;

export interface BenchRunSettings {
  /** Absent on runs from before Quick existed: those were Full. */
  mode?: BenchMode;
  suites: BenchSuiteId[];
  /** Each task this many times (1–5). */
  repeats: number;
  thinking: ThinkingLevel;
  /** A token limit chosen for every reply, thinking included (not set: each task's usual limit). */
  maxTokens?: number | null;
  /** null: the fixed benchmark tasks; a string: fresh tasks from this seed (not compared on the leaderboard). */
  seed: string | null;
  /** The model's own preset as the run used it: the sampling set there, and the context length. Filled in when the run starts. */
  sampling?: Record<string, number | string>;
}

export interface BenchRunRequest extends BenchRunSettings {
  models: ModelRef[];
}

export type BenchRunStatus = 'queued' | 'running' | 'done' | 'stopped' | 'error';

export interface BenchSuiteScore {
  suite: BenchSuiteId;
  /** Mean score 0–1 over every task and repeat; null for measured-only suites. */
  score: number | null;
  passed: number;
  total: number;
  /** Tasks that passed in some repeats and failed in others. */
  inconsistent: number;
}

export interface BenchSpeed {
  loadMs?: number;
  /** Graphics memory the model took, when the backend reports it. */
  gpuMiB?: number;
  /** Medians over the run. */
  tokensPerSecond?: number;
  promptTokensPerSecond?: number;
  ttftMs?: number;
}

export interface BenchSummary {
  suites: BenchSuiteScore[];
  /** Mean of the graded suites. */
  overall: number | null;
  speed: BenchSpeed;
  /** Totals for the run. */
  completionTokens: number;
  seconds: number;
}

export interface BenchRun {
  id: string;
  model: ModelRef;
  modelName: string;
  settings: BenchRunSettings;
  version: number;
  status: BenchRunStatus;
  /** Task runs finished and planned. */
  done: number;
  total: number;
  /** What is running now. */
  current?: string;
  error?: string;
  summary?: BenchSummary;
  createdAt: number;
  startedAt?: number;
  finishedAt?: number;
}

export interface BenchResult {
  id: string;
  runId: string;
  suite: BenchSuiteId;
  taskId: string;
  title: string;
  repeat: number;
  passed: boolean;
  /** 0–1; null for measurements. */
  score: number | null;
  seconds: number;
  completionTokens?: number;
  tokensPerSecond?: number;
  promptTokensPerSecond?: number;
  ttftMs?: number;
  detail: BenchResultDetail;
}

export interface BenchResultDetail {
  prompt: string;
  output: string;
  reasoning?: string;
  expected?: string;
  /** Why it passed or failed, in words. */
  verdict: string;
  error?: string;
}

export interface BenchLeaderboardRow {
  model: ModelRef;
  modelName: string;
  runId: string;
  finishedAt: number;
  repeats: number;
  thinking: ThinkingLevel;
  maxTokens?: number | null;
  mode: BenchMode;
  summary: BenchSummary;
}

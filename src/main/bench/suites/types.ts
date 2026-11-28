import type { BenchMode, BenchResultDetail, BenchSpeed, BenchSuiteInfo } from '@shared/types/bench';
import type { ThinkingLevel } from '@shared/types/chat';
import type { ModelEntry } from '@shared/types/models';
import { ask, loopVerdict, TIME_LIMIT_MS, type Answer } from '../model';

export interface TaskContext {
  entry: ModelEntry;
  thinking: ThinkingLevel;
  signal: AbortSignal;
  /** An upper limit on answer length for the whole run (Quick mode). */
  maxTokens?: number;
  /** A limit the user chose for every reply (thinking included): used as it is, even above a task's usual one. */
  tokenLimit?: number;
}

/** How many tokens one reply may take: the user's own limit, else the task's usual one (kept under the Quick cap). */
export const replyLimit = (usual: number, ctx: TaskContext): number => ctx.tokenLimit ?? Math.min(usual, ctx.maxTokens ?? Infinity);

export interface TaskOutcome {
  passed: boolean;
  /** 0–1; null for measurements. */
  score: number | null;
  detail: BenchResultDetail;
  answer?: Answer;
  /** Measurements that belong to the whole run (load time, graphics memory). */
  speed?: Partial<BenchSpeed>;
}

export interface BenchTask {
  id: string;
  title: string;
  run(ctx: TaskContext): Promise<TaskOutcome>;
}

export interface Suite {
  info: Omit<BenchSuiteInfo, 'taskCount' | 'quickTaskCount'>;
  /** The tasks for a seed; the same seed gives the same tasks, and Quick ones are the first of the Full ones. */
  tasks(seed: string, mode: BenchMode): BenchTask[];
  /** Measured once per run, whatever the repeats. */
  once?: boolean;
  /** Whether the model can take this suite at all (Tool use needs native tool calling); skipped otherwise, not scored 0. */
  supports?: (entry: ModelEntry) => boolean;
}

/** A task that is one question and a check of the reply. */
export function questionTask(spec: {
  id: string;
  title: string;
  prompt: string;
  system?: string;
  maxTokens?: number;
  expected?: string;
  check: (text: string) => { passed: boolean; verdict: string; score?: number };
}): BenchTask {
  return {
    id: spec.id,
    title: spec.title,
    async run(ctx) {
      const messages = [...(spec.system ? [{ role: 'system' as const, content: spec.system }] : []), { role: 'user' as const, content: spec.prompt }];
      const maxTokens = replyLimit(spec.maxTokens ?? 16_384, ctx);
      const answer = await ask(ctx.entry, messages, { thinking: ctx.thinking, maxTokens, signal: ctx.signal });
      const detail = { prompt: spec.prompt, output: answer.text, reasoning: answer.reasoning || undefined, expected: spec.expected };
      if (answer.loop) return { passed: false, score: 0, answer, detail: { ...detail, verdict: loopVerdict(answer.loop) } };
      if (answer.timedOut) {
        // Out of time is a fail, even if an answer happens to be in what was written so far.
        return { passed: false, score: 0, answer, detail: { ...detail, verdict: `Ran out of time (${TIME_LIMIT_MS / 60_000} minutes) while ${answer.text.trim() ? 'answering' : 'still thinking'}.` } };
      }
      const graded = spec.check(answer.text);
      const cutOff = answer.stopReason === 'length' ? `Hit the ${maxTokens.toLocaleString('en-US')}-token limit${answer.text.trim() ? '' : ' before answering'}. ` : '';
      return {
        passed: graded.passed,
        score: graded.score ?? (graded.passed ? 1 : 0),
        answer,
        detail: { ...detail, verdict: `${cutOff}${graded.verdict}` },
      };
    },
  };
}

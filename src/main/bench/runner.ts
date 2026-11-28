/**
 * Runs benchmark runs one at a time (one model each): every suite's tasks for every repeat, each result
 * saved with its transcript as it finishes, then a summary for the leaderboard.
 */
import { offeredEffort } from '@shared/reasoning';
import { BENCH_VERSION, QUICK_MAX_TOKENS,type BenchMode, type BenchResult, type BenchRun, type BenchRunRequest, type BenchSpeed, type BenchSuiteId, type BenchSuiteInfo, type BenchSummary } from '@shared/types/bench';
import type { ThinkingLevel } from '@shared/types/chat';
import type { ModelEntry } from '@shared/types/models';
import { logger } from '../lib/log';
import { errorMessage } from '../lib/util';
import { localModels } from '../models/local-index';
import { getPreset } from '../models/presets';
import { providers } from '../providers/registry';
import { addResult, createRun, getRun, listResults, updateRun } from './store';
import { bugsSuite } from './suites/bugs';
import { codingSuite } from './suites/coding';
import { instructionsSuite } from './suites/instructions';
import { reasoningSuite } from './suites/reasoning';
import { speedSuite } from './suites/speed';
import { toolsSuite } from './suites/tools';
import type { Suite } from './suites/types';

const log = logger('bench');

/** In the order a run goes through them: Speed first, so the load it measures is a cold one. */
export const SUITES: Suite[] = [speedSuite, reasoningSuite, instructionsSuite, codingSuite, toolsSuite, bugsSuite];

const suiteById = (id: BenchSuiteId) => SUITES.find((s) => s.info.id === id);

export function suiteInfo(): BenchSuiteInfo[] {
  return SUITES.map((s) => ({ ...s.info, taskCount: s.tasks(`v${BENCH_VERSION}`, 'full').length, quickTaskCount: s.tasks(`v${BENCH_VERSION}`, 'quick').length }));
}

/** The seed tasks are built from: the fixed benchmark version, or the run's own. */
export const seedFor = (seed: string | null) => seed ?? `v${BENCH_VERSION}`;

/** What "thinking on" means for this model's kind of reasoning control. */
export function thinkingFor(entry: ModelEntry, wanted: ThinkingLevel): ThinkingLevel {
  if (entry.reasoningStyle === 'none') return 'off';
  if (wanted === 'off') return 'off';
  // Recorded as the level the model really gets: a template without Low (or Medium) runs the one that sends the same.
  return entry.reasoningStyle === 'effort' || entry.reasoningStyle === 'effort-off' ? offeredEffort(wanted === 'on' ? 'medium' : wanted, entry.effortValues) : 'on';
}

const SAMPLING_KEYS = ['temperature', 'topK', 'topP', 'minP', 'repeatPenalty', 'presencePenalty', 'frequencyPenalty', 'dryMultiplier', 'xtcProbability', 'xtcThreshold', 'seed'] as const;

/** The sampling the model's preset sets (unset values fall back to the server's own defaults), and its context length. */
export function samplingOf(entry: ModelEntry): Record<string, number | string> {
  const preset = getPreset(entry.ref, entry.contextLength);
  const out: Record<string, number | string> = {};
  for (const key of SAMPLING_KEYS) {
    const value = preset.inference[key];
    if (typeof value === 'number') out[key] = value;
  }
  if (typeof preset.load.contextLength === 'number') out.contextLength = preset.load.contextLength;
  return out;
}

const median = (values: number[]) => {
  const v = values.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  if (!v.length) return undefined;
  const mid = Math.floor(v.length / 2);
  return v.length % 2 ? v[mid] : (v[mid - 1] + v[mid]) / 2;
};

export function summarize(results: BenchResult[], suites: BenchSuiteId[], extra: Partial<BenchSpeed> = {}): BenchSummary {
  const scores = suites.map((suite) => {
    const rows = results.filter((r) => r.suite === suite);
    const graded = rows.filter((r) => r.score !== null);
    const byTask = new Map<string, boolean[]>();
    for (const r of graded) byTask.set(r.taskId, [...(byTask.get(r.taskId) ?? []), r.passed]);
    return {
      suite,
      score: graded.length ? graded.reduce((sum, r) => sum + r.score!, 0) / graded.length : null,
      passed: graded.filter((r) => r.passed).length,
      total: graded.length,
      inconsistent: [...byTask.values()].filter((v) => v.includes(true) && v.includes(false)).length,
    };
  });
  const graded = scores.filter((s) => s.score !== null);
  return {
    suites: scores,
    overall: graded.length ? graded.reduce((sum, s) => sum + s.score!, 0) / graded.length : null,
    speed: {
      ...extra,
      tokensPerSecond: median(results.map((r) => r.tokensPerSecond ?? NaN)),
      // Reading speed only means something on a long prompt: short ones are a few dozen tokens.
      promptTokensPerSecond: results.find((r) => r.taskId === 'long-prompt')?.promptTokensPerSecond ?? median(results.map((r) => r.promptTokensPerSecond ?? NaN)),
      ttftMs: median(results.map((r) => r.ttftMs ?? NaN)),
    },
    completionTokens: results.reduce((sum, r) => sum + (r.completionTokens ?? 0), 0),
    seconds: results.reduce((sum, r) => sum + r.seconds, 0),
  };
}

class BenchRunner {
  private queue: string[] = [];
  private running: { id: string; controller: AbortController; current?: string } | null = null;

  /** Queues one run per model; returns their ids. */
  async start(request: BenchRunRequest): Promise<string[]> {
    const suites = SUITES.map((s) => s.info.id).filter((id) => request.suites.includes(id));
    if (!suites.length) throw new Error('Pick at least one suite.');
    const repeats = Math.max(1, Math.min(5, Math.round(request.repeats)));
    const ids: string[] = [];
    for (const ref of request.models) {
      const entry = await providers.findModel(ref);
      if (!entry) throw new Error('One of the models is not available right now.');
      const settings = { mode: request.mode ?? 'full', suites, repeats, thinking: thinkingFor(entry, request.thinking), maxTokens: request.maxTokens ?? null, seed: request.seed?.trim() || null };
      const run = createRun(entry.ref, entry.displayName, settings, BENCH_VERSION);
      const seed = seedFor(settings.seed);
      const total = suites.reduce((sum, id) => {
        const suite = suiteById(id)!;
        return sum + suite.tasks(seed, settings.mode).length * (suite.once ? 1 : repeats);
      }, 0);
      updateRun(run.id, { total });
      this.queue.push(run.id);
      ids.push(run.id);
    }
    void this.pump();
    return ids;
  }

  cancel(runId: string): void {
    if (this.running?.id === runId) {
      this.running.controller.abort(new Error('Stopped.'));
      return;
    }
    if (this.queue.includes(runId)) {
      this.queue = this.queue.filter((id) => id !== runId);
      updateRun(runId, { status: 'stopped', finishedAt: Date.now() });
    }
  }

  /** What the running run is doing now (not stored). */
  current(runId: string): string | undefined {
    return this.running?.id === runId ? this.running.current : undefined;
  }

  private async pump(): Promise<void> {
    if (this.running) return;
    const id = this.queue.shift();
    if (!id) return;
    const controller = new AbortController();
    this.running = { id, controller };
    try {
      await this.execute(id, controller.signal);
    } catch (err) {
      const stopped = controller.signal.aborted;
      if (!stopped) log.warn('benchmark run failed', errorMessage(err));
      // What finished still gets a summary on the run's page (the leaderboard only counts finished runs).
      const run = getRun(id);
      const summary = run ? summarize(listResults(id), run.settings.suites) : undefined;
      updateRun(id, { status: stopped ? 'stopped' : 'error', error: stopped ? undefined : errorMessage(err), finishedAt: Date.now(), summary });
    } finally {
      this.running = null;
      void this.pump();
    }
  }

  private setCurrent(runId: string, text: string): void {
    if (this.running?.id !== runId) return;
    this.running.current = text;
    updateRun(runId, {});
  }

  /**
   * The model as the run should see it. Right after Cellar starts, llama.cpp lists its models before their
   * headers are read; until then a model looks as if it cannot think or call tools, so the thinking switch
   * would not be sent and Tool use would be skipped.
   */
  private async readyEntry(run: BenchRun, signal: AbortSignal): Promise<ModelEntry> {
    const until = Date.now() + 90_000;
    for (;;) {
      const local = run.model.providerId === providers.llamacpp.id ? localModels.get(run.model.modelId) : undefined;
      if (!local || local.gguf || local.ggufError || Date.now() > until) {
        // A fresh list: one cached before the header was read would still say "no thinking, no tools".
        const entry = (await providers.listModels(true)).find((m) => m.ref.providerId === run.model.providerId && m.ref.modelId === run.model.modelId);
        if (!entry) throw new Error(`${run.modelName} is not available right now.`);
        return entry;
      }
      this.setCurrent(run.id, 'Reading the model file…');
      await new Promise((resolve) => setTimeout(resolve, 1000));
      if (signal.aborted) throw signal.reason;
    }
  }

  private async execute(runId: string, signal: AbortSignal): Promise<void> {
    const run = getRun(runId);
    if (!run) return;
    const entry = await this.readyEntry(run, signal);
    updateRun(runId, { status: 'running', startedAt: Date.now(), settings: { ...run.settings, sampling: samplingOf(entry) } });
    const thinking = thinkingFor(entry, run.settings.thinking);
    const seed = seedFor(run.settings.seed);
    const mode: BenchMode = run.settings.mode ?? 'full';
    const maxTokens = mode === 'quick' ? QUICK_MAX_TOKENS : undefined;
    const extra: Partial<BenchSpeed> = {};
    let done = 0;
    let total = run.total;
    for (const suiteId of run.settings.suites) {
      const suite = suiteById(suiteId);
      if (!suite) continue;
      const tasks = suite.tasks(seed, mode);
      const repeats = suite.once ? 1 : run.settings.repeats;
      if (suite.supports && !suite.supports(entry)) {
        // Not something this model can do (no native tool calling): left out of its score, not counted as 0.
        total -= tasks.length * repeats;
        updateRun(runId, { total });
        continue;
      }
      for (let repeat = 1; repeat <= repeats; repeat++) {
        for (const task of tasks) {
          if (signal.aborted) throw signal.reason;
          this.setCurrent(runId, `${suite.info.title} · ${task.title}${repeats > 1 ? ` · repeat ${repeat} of ${repeats}` : ''}`);
          const started = Date.now();
          let result: Omit<BenchResult, 'id'>;
          try {
            const outcome = await task.run({ entry, thinking, signal, maxTokens, tokenLimit: run.settings.maxTokens ?? undefined });
            Object.assign(extra, outcome.speed);
            const a = outcome.answer;
            result = {
              runId,
              suite: suiteId,
              taskId: task.id,
              title: task.title,
              repeat,
              passed: outcome.passed,
              score: outcome.score,
              seconds: (Date.now() - started) / 1000,
              completionTokens: a?.completionTokens,
              tokensPerSecond: a?.tokensPerSecond,
              promptTokensPerSecond: a?.promptTokensPerSecond,
              ttftMs: a?.ttftMs,
              detail: outcome.detail,
            };
          } catch (err) {
            if (signal.aborted) throw signal.reason;
            // A task that errors counts as failed; the run goes on.
            result = {
              runId,
              suite: suiteId,
              taskId: task.id,
              title: task.title,
              repeat,
              passed: false,
              score: suite.info.measureOnly ? null : 0,
              seconds: (Date.now() - started) / 1000,
              detail: { prompt: '', output: '', verdict: 'The task failed to run.', error: errorMessage(err) },
            };
          }
          addResult(result);
          updateRun(runId, { done: ++done });
        }
      }
    }
    updateRun(runId, { status: 'done', finishedAt: Date.now(), summary: summarize(listResults(runId), run.settings.suites, extra) });
    log.info(`benchmark run of ${run.modelName} finished`);
  }
}

export const benchRunner = new BenchRunner();

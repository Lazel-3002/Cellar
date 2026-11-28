import type { BenchLeaderboardRow, BenchMode, BenchResult, BenchRun, BenchRunSettings, BenchRunStatus, BenchSummary } from '@shared/types/bench';
import type { ModelRef } from '@shared/types/models';
import { all, get, run } from '../db/client';
import { bus } from '../lib/events';
import { newId, safeJsonParse } from '../lib/util';

interface RunRow {
  id: string;
  model: string;
  model_name: string;
  settings: string;
  version: number;
  status: BenchRunStatus;
  done: number;
  total: number;
  error: string | null;
  summary: string | null;
  created_at: number;
  started_at: number | null;
  finished_at: number | null;
}

interface ResultRow {
  id: string;
  run_id: string;
  suite: BenchResult['suite'];
  task_id: string;
  title: string;
  repeat: number;
  passed: number;
  score: number | null;
  seconds: number;
  metrics: string;
  detail: string;
}

function toRun(row: RunRow): BenchRun {
  return {
    id: row.id,
    model: safeJsonParse<ModelRef>(row.model, { providerId: '', modelId: '' }),
    modelName: row.model_name,
    settings: safeJsonParse<BenchRunSettings>(row.settings, { suites: [], repeats: 1, thinking: 'off', seed: null }),
    version: row.version,
    status: row.status,
    done: row.done,
    total: row.total,
    error: row.error ?? undefined,
    summary: row.summary ? safeJsonParse<BenchSummary | undefined>(row.summary, undefined) : undefined,
    createdAt: row.created_at,
    startedAt: row.started_at ?? undefined,
    finishedAt: row.finished_at ?? undefined,
  };
}

function toResult(row: ResultRow): BenchResult {
  const metrics = safeJsonParse<Pick<BenchResult, 'completionTokens' | 'tokensPerSecond' | 'promptTokensPerSecond' | 'ttftMs'>>(row.metrics, {});
  return {
    id: row.id,
    runId: row.run_id,
    suite: row.suite,
    taskId: row.task_id,
    title: row.title,
    repeat: row.repeat,
    passed: row.passed === 1,
    score: row.score,
    seconds: row.seconds,
    ...metrics,
    detail: safeJsonParse(row.detail, { prompt: '', output: '', verdict: '' }),
  };
}

const changed = (runId: string) => bus.emit('bench:changed', { runId });

export function createRun(model: ModelRef, modelName: string, settings: BenchRunSettings, version: number): BenchRun {
  const id = newId();
  run(
    'INSERT INTO bench_runs (id, model, model_name, settings, version, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    id,
    JSON.stringify({ providerId: model.providerId, modelId: model.modelId }),
    modelName,
    JSON.stringify(settings),
    version,
    'queued',
    Date.now(),
  );
  changed(id);
  return getRun(id)!;
}

export function getRun(id: string): BenchRun | undefined {
  const row = get<RunRow>('SELECT * FROM bench_runs WHERE id = ?', id);
  return row ? toRun(row) : undefined;
}

export function listRuns(): BenchRun[] {
  return all<RunRow>('SELECT * FROM bench_runs ORDER BY created_at DESC LIMIT 200').map(toRun);
}

export function updateRun(id: string, patch: Partial<Pick<BenchRun, 'status' | 'done' | 'total' | 'error' | 'summary' | 'settings' | 'startedAt' | 'finishedAt'>>): void {
  const sets: string[] = [];
  const values: unknown[] = [];
  const column: Record<string, string> = { status: 'status', done: 'done', total: 'total', error: 'error', summary: 'summary', settings: 'settings', startedAt: 'started_at', finishedAt: 'finished_at' };
  for (const [key, value] of Object.entries(patch)) {
    sets.push(`${column[key]} = ?`);
    values.push((key === 'summary' || key === 'settings') && value ? JSON.stringify(value) : value);
  }
  if (!sets.length) return;
  run(`UPDATE bench_runs SET ${sets.join(', ')} WHERE id = ?`, ...values, id);
  changed(id);
}

export function deleteRun(id: string): void {
  run('DELETE FROM bench_runs WHERE id = ?', id);
  changed(id);
}

export function addResult(result: Omit<BenchResult, 'id'>): BenchResult {
  const id = newId();
  const { completionTokens, tokensPerSecond, promptTokensPerSecond, ttftMs } = result;
  run(
    'INSERT INTO bench_results (id, run_id, suite, task_id, title, repeat, passed, score, seconds, metrics, detail) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    id,
    result.runId,
    result.suite,
    result.taskId,
    result.title,
    result.repeat,
    result.passed ? 1 : 0,
    result.score,
    result.seconds,
    JSON.stringify({ completionTokens, tokensPerSecond, promptTokensPerSecond, ttftMs }),
    JSON.stringify(result.detail),
  );
  return { ...result, id };
}

export function listResults(runId: string): BenchResult[] {
  return all<ResultRow>('SELECT * FROM bench_results WHERE run_id = ? ORDER BY rowid', runId).map(toResult);
}

/** Runs that ended while Cellar was closed did not finish. */
export function markInterrupted(): void {
  run("UPDATE bench_runs SET status = 'stopped', finished_at = ? WHERE status IN ('queued', 'running')", Date.now());
}

/**
 * One row per model and thinking level, on the fixed tasks of `version`: for each suite the newest finished
 * run that has it, so suites run on different days still add up to one row.
 */
export function leaderboard(version: number, mode: BenchMode): BenchLeaderboardRow[] {
  const runs = all<RunRow>("SELECT * FROM bench_runs WHERE status = 'done' AND version = ? AND summary IS NOT NULL ORDER BY finished_at DESC", version)
    .map(toRun)
    .filter((r) => r.settings.seed === null && r.summary && (r.settings.mode ?? 'full') === mode);
  const rows = new Map<string, BenchLeaderboardRow>();
  for (const r of runs) {
    const key = `${r.model.providerId}::${r.model.modelId}::${r.settings.thinking}::${r.settings.maxTokens ?? ''}`;
    let row = rows.get(key);
    if (!row) {
      row = {
        model: r.model,
        modelName: r.modelName,
        runId: r.id,
        finishedAt: r.finishedAt ?? r.createdAt,
        repeats: r.settings.repeats,
        thinking: r.settings.thinking,
        maxTokens: r.settings.maxTokens ?? null,
        mode,
        summary: { suites: [], overall: null, speed: {}, completionTokens: 0, seconds: 0 },
      };
      rows.set(key, row);
    }
    const summary = row.summary;
    for (const suite of r.summary!.suites) if (!summary.suites.some((s) => s.suite === suite.suite)) summary.suites.push(suite);
    for (const [k, v] of Object.entries(r.summary!.speed)) if (v !== undefined && summary.speed[k as keyof typeof summary.speed] === undefined) summary.speed[k as keyof typeof summary.speed] = v;
  }
  const out = [...rows.values()];
  for (const row of out) {
    const graded = row.summary.suites.filter((s) => s.score !== null);
    row.summary.overall = graded.length ? graded.reduce((sum, s) => sum + s.score!, 0) / graded.length : null;
  }
  return out.sort((a, b) => (b.summary.overall ?? -1) - (a.summary.overall ?? -1));
}

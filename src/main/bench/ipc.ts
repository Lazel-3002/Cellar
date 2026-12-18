import { z } from 'zod';
import { BENCH_VERSION } from '@shared/types/bench';
import { THINKING_LEVELS } from '@shared/types/chat';
import { handle } from '../ipc/register';
import { benchRunner, suiteInfo } from './runner';
import { deleteRun, getRun, leaderboard, listResults, listRuns, markInterrupted } from './store';

const id = z.string().min(1).max(80);

const mode = z.enum(['quick', 'full']);

const runRequest = z.object({
  mode: mode.optional(),
  models: z.array(z.object({ providerId: z.string().min(1).max(200), modelId: z.string().min(1).max(1000) })).min(1).max(20),
  suites: z.array(z.enum(['reasoning', 'instructions', 'coding', 'tools', 'bugs', 'speed'])).min(1),
  repeats: z.number().int().min(1).max(5),
  thinking: z.enum(THINKING_LEVELS),
  maxTokens: z.number().int().min(512).max(262_144).nullable().optional(),
  seed: z.string().max(80).nullable(),
});

const withCurrent = <T extends { id: string }>(run: T) => ({ ...run, current: benchRunner.current(run.id) });

export function registerBenchHandlers(): void {
  markInterrupted();
  handle('bench:suites', () => suiteInfo());
  handle('bench:start', (request) => benchRunner.start(runRequest.parse(request)));
  handle('bench:cancel', (runId) => benchRunner.cancel(id.parse(runId)));
  handle('bench:runs', () => listRuns().map(withCurrent));
  handle('bench:run', (runId) => {
    const run = getRun(id.parse(runId));
    if (!run) throw new Error('This benchmark run no longer exists.');
    return { run: withCurrent(run), results: listResults(run.id) };
  });
  handle('bench:leaderboard', (which) => leaderboard(BENCH_VERSION, mode.parse(which ?? 'full')));
  handle('bench:delete', (runId) => {
    const run = getRun(id.parse(runId));
    if (run && (run.status === 'running' || run.status === 'queued')) benchRunner.cancel(run.id);
    deleteRun(id.parse(runId));
  });
}

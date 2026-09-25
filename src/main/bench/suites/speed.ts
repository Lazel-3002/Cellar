/** Speed: measured, not graded — a cold load, reading a long prompt, and writing a short and a long reply. */
import { providers } from '../../providers/registry';
import { loadModel, unloadModel } from '../../services/models';
import { Rng } from '../grading';
import { ask } from '../model';
import type { BenchTask, Suite, TaskOutcome } from './types';

/** About 3,000 words of dock records: the size of a real document, different on every run so no prompt cache helps. */
function longDocument(): string {
  const rng = new Rng(`speed:${Date.now()}`);
  const lines = [`Run ${Date.now()}. Harbour log.`];
  for (let i = 1; i <= 230; i++) lines.push(`Entry ${i}: the ${rng.pick(['morning', 'noon', 'evening', 'night'])} courier left crate ${rng.int(100, 999)} at dock ${rng.int(1, 40)}, signed by ${rng.pick(['Ada', 'Bora', 'Cem', 'Deniz', 'Ece'])}.`);
  return lines.join('\n');
}

function measured(id: string, title: string, prompt: string, maxTokens: number): BenchTask {
  return {
    id,
    title,
    async run(ctx): Promise<TaskOutcome> {
      const answer = await ask(ctx.entry, [{ role: 'user', content: prompt }], { thinking: 'off', maxTokens, signal: ctx.signal });
      const parts = [
        answer.promptTokensPerSecond ? `read ${Math.round(answer.promptTokensPerSecond)} tok/s` : null,
        answer.tokensPerSecond ? `wrote ${answer.tokensPerSecond.toFixed(1)} tok/s` : null,
        answer.ttftMs !== undefined ? `first token after ${(answer.ttftMs / 1000).toFixed(2)} s` : null,
      ].filter(Boolean);
      return { passed: true, score: null, answer, detail: { prompt: prompt.length > 400 ? `${prompt.slice(0, 400)}…` : prompt, output: answer.text, verdict: parts.join(', ') || 'The server reported no timings.' } };
    },
  };
}

const coldLoad: BenchTask = {
  id: 'cold-load',
  title: 'Load the model from disk',
  async run(ctx): Promise<TaskOutcome> {
    const provider = providers.get(ctx.entry.ref.providerId);
    if (!provider.load || !provider.unload) return { passed: true, score: null, detail: { prompt: '', output: '', verdict: `${provider.name} loads models on its own; load time not measured.` } };
    await unloadModel(ctx.entry.ref).catch(() => undefined);
    const started = Date.now();
    const info = await loadModel(ctx.entry.ref);
    const loadMs = Date.now() - started;
    const gpuMiB = info.gpuBufferMiB || undefined;
    return {
      passed: true,
      score: null,
      speed: { loadMs, gpuMiB },
      detail: { prompt: '', output: '', verdict: `Loaded in ${(loadMs / 1000).toFixed(1)} s${gpuMiB ? `, ${(gpuMiB / 1024).toFixed(1)} GB of graphics memory` : ''}.` },
    };
  },
};

export const speedSuite: Suite = {
  info: {
    id: 'speed',
    title: 'Speed',
    description: 'Load time, graphics memory, how fast a long prompt is read and how fast replies are written. Measured, not graded.',
    measureOnly: true,
  },
  once: true,
  tasks: () => [
    coldLoad,
    measured('long-prompt', 'Read a 3,000-word document', `${longDocument()}\n\nWhich dock did entry 117 go to? Reply with the number only.`, 64),
    measured('short-reply', 'Write a short reply', 'Count from 1 to 60, separated by spaces. Nothing else.', 400),
    measured('long-reply', 'Write a long reply', 'Write a 500-word story about a lighthouse keeper who finds a message in a bottle.', 1200),
  ],
};

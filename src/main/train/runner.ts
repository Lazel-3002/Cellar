/**
 * Training runs, one at a time: check the dataset, find trainable weights for the GGUF's original model, write a
 * replay set with the GGUF itself, train a LoRA with Unsloth while holding the GPU, convert it with llama.cpp's
 * converter and put the adapter GGUF in the models folder, where the model's load settings offer it.
 */
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { TrainDatasetCheck, TrainRun, TrainRunRequest, TrainPreset } from '@shared/types/train';
import { bus } from '../lib/events';
import { logger } from '../lib/log';
import { errorMessage, fetchWithTimeout, newId, safeJsonParse, throttle } from '../lib/util';
import { localModels, type LocalModel } from '../models/local-index';
import { getPreset } from '../models/presets';
import { providers } from '../providers/registry';
import { loadedModels, loadModel, unloadModel } from '../services/models';
import { settings } from '../services/settings';
import { gpuGate } from '../system/gpu-gate';
import { paths } from '../system/paths';
import { runLogged, trainEnv, trainRuntime, venvPython } from './runtime';
import TRAIN_PY from './train.py?raw';

const log = logger('train');

const runsDir = () => join(paths().cellarHome, 'train', 'runs');
const runDir = (id: string) => join(runsDir(), id);
const ACTIVE: TrainRun['state'][] = ['queued', 'preparing', 'downloading', 'training', 'converting'];

export const PRESETS: Record<TrainPreset, { epochs: number; rank: number; lr: number }> = {
  quick: { epochs: 1, rank: 8, lr: 2e-4 },
  balanced: { epochs: 2, rank: 16, lr: 2e-4 },
  careful: { epochs: 3, rank: 16, lr: 1e-4 },
};

/** General prompts the base model answers before training, so the adapter learns where its new skill does not apply. */
const TOPICS = ['the ocean', 'autumn', 'coffee', 'a lost key', 'robots', 'friendship', 'mountains', 'a city at night', 'chess', 'the moon'];
const TASKS = ['Write a haiku about {t}.', 'Write two sentences of a short story about {t}.', 'Give me three fun facts about {t}.', 'Explain {t} to a five-year-old in two sentences.', 'Suggest a title for a blog post about {t}.'];
const MISC = [
  'What is 17 * 23?', 'What is 144 divided by 12?', 'Is 97 a prime number?', 'Convert 5 kilometres to miles.', 'What is the square root of 225?',
  'Give me one tip for learning Python.', 'What does HTTP stand for?', 'Write a Python function that reverses a string.', 'What is the difference between a list and a tuple in Python?',
  'Explain what a git commit is in one sentence.', 'Who wrote Romeo and Juliet?', 'Who painted the Mona Lisa?', 'What is photosynthesis?', 'Why is the sky blue?',
  'How many legs does a spider have?', 'What is the boiling point of water in Celsius?', "Translate 'thank you' into Spanish.", "Translate 'good night' into German.",
  "Give me a synonym for 'happy'.", 'Summarise the plot of Cinderella in one sentence.', 'Suggest a name for a grey cat.', 'How do I boil an egg?',
  "What's a good stretch for a stiff neck?", 'Give me a quick breakfast idea.', 'What is the largest planet in the solar system?', 'How many continents are there?',
  'What language is spoken in Brazil?', 'Which ocean is the largest?', 'What is the tallest mountain in the world?', 'Name a famous landmark in Paris.',
  'Recommend a classic science fiction novel.', "What's the plural of 'mouse'?", "Correct this sentence: 'he go to school yesterday'.", 'Write a limerick about a cat.',
  'What does CPU stand for?', 'Explain recursion in one sentence.', 'What is 2 to the power of 10?', 'List three primary colours.', "What is the opposite of 'ancient'?",
  'What is the longest river in Africa?', 'Plan a relaxed weekend in one short paragraph.',
];
export const REPLAY_PROMPTS = [...TOPICS.flatMap((t) => TASKS.map((p) => p.replace('{t}', t))), ...MISC];

type Message = { role: string; content: string };

/** One chat per line: {"messages":[…]} ending with the assistant, or prompt/response style columns. */
export function parseDatasetLine(line: string): Message[] | null {
  const row = safeJsonParse<Record<string, unknown> | null>(line, null);
  if (!row || typeof row !== 'object') return null;
  if (Array.isArray(row.messages)) {
    const msgs = (row.messages as Array<Record<string, unknown>>)
      .filter((m) => m && typeof m.content === 'string' && ['system', 'user', 'assistant'].includes(String(m.role)))
      .map((m) => ({ role: String(m.role), content: String(m.content) }));
    if (msgs.length < 2 || msgs[msgs.length - 1].role !== 'assistant' || !msgs[msgs.length - 1].content.trim() || !msgs.some((m) => m.role === 'user')) return null;
    return msgs;
  }
  const ask = [row.prompt, row.instruction, row.question, row.input].find((v) => typeof v === 'string' && v.trim()) as string | undefined;
  const answer = [row.response, row.output, row.answer, row.completion].find((v) => typeof v === 'string' && v.trim()) as string | undefined;
  if (!ask || !answer) return null;
  const context = typeof row.instruction === 'string' && typeof row.input === 'string' && row.input.trim() ? `${row.instruction}\n\n${row.input}` : ask;
  const system = typeof row.system === 'string' && row.system.trim() ? [{ role: 'system', content: row.system }] : [];
  return [...system, { role: 'user', content: context }, { role: 'assistant', content: answer }];
}

export async function checkDataset(path: string): Promise<TrainDatasetCheck & { rows: Message[][] }> {
  const text = await readFile(path, 'utf8');
  const rows: Message[][] = [];
  let skipped = 0;
  let longest = 0;
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const msgs = parseDatasetLine(line);
    if (!msgs) {
      skipped++;
      continue;
    }
    rows.push(msgs);
    longest = Math.max(longest, Math.ceil(msgs.reduce((n, m) => n + m.content.length, 0) / 3.5));
  }
  const problems: string[] = [];
  if (rows.length === 0) problems.push('No usable examples. Each line must be JSON: {"messages":[{"role":"user",…},{"role":"assistant",…}]} or {"prompt":…,"response":…}.');
  else if (rows.length < 20) problems.push(`Only ${rows.length} examples. A LoRA needs at least 20, and a few hundred work much better.`);
  if (skipped) problems.push(`${skipped} line${skipped === 1 ? '' : 's'} could not be read and will be skipped.`);
  const first = rows[0];
  const sample = first ? { user: first.filter((m) => m.role === 'user').pop()?.content ?? '', assistant: first[first.length - 1].content } : undefined;
  return { examples: rows.length, skipped, longestTokens: longest, sample, problems, rows };
}

async function hfModelExists(repo: string): Promise<{ bytes: number } | null> {
  try {
    const res = await fetchWithTimeout(`https://huggingface.co/api/models/${repo}?blobs=true`, { timeoutMs: 15_000 });
    if (!res.ok) return null;
    const info = (await res.json()) as { siblings?: Array<{ rfilename: string; size?: number }> };
    const weights = (info.siblings ?? []).filter((s) => s.rfilename.endsWith('.safetensors'));
    if (weights.length === 0) return null;
    return { bytes: weights.reduce((n, s) => n + (s.size ?? 0), 0) };
  } catch {
    return null;
  }
}

/** The original model of a GGUF (for the adapter's config) and the smallest trainable copy of it. */
export async function resolveRepos(model: LocalModel, override?: string): Promise<{ baseRepo: string; trainRepo: string; trainBytes: number }> {
  const candidates = [override, model.gguf?.baseModelRepo, model.publisher && model.repo ? `${model.publisher}/${model.repo.replace(/-GGUF$/i, '')}` : undefined].filter(
    (r): r is string => !!r && /^[\w.-]+\/[\w.-]+$/.test(r),
  );
  for (const baseRepo of [...new Set(candidates)]) {
    const base = await hfModelExists(baseRepo);
    if (!base) continue;
    const name = baseRepo.split('/')[1];
    // Unsloth publishes 4-bit copies of popular models: about a quarter of the download.
    for (const trainRepo of [`unsloth/${name}-unsloth-bnb-4bit`, `unsloth/${name}-bnb-4bit`]) {
      const quant = await hfModelExists(trainRepo);
      if (quant) return { baseRepo, trainRepo, trainBytes: quant.bytes };
    }
    return { baseRepo, trainRepo: baseRepo, trainBytes: base.bytes };
  }
  throw new Error(
    `Could not find the original model of ${model.fileName} on Hugging Face${candidates.length ? ` (tried ${candidates.join(', ')})` : ''}. Enter its repo (for example Qwen/Qwen3-4B-Instruct-2507) under Advanced.`,
  );
}

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'adapter';

class TrainRunner {
  private runs = new Map<string, TrainRun>();
  private kill: (() => void) | null = null;
  private activeId: string | null = null;
  private loaded = false;

  private async load(): Promise<void> {
    if (this.loaded) return;
    this.loaded = true;
    const dirs = await readdir(runsDir()).catch(() => [] as string[]);
    for (const id of dirs) {
      const run = safeJsonParse<TrainRun | null>(await readFile(join(runDir(id), 'run.json'), 'utf8').catch(() => ''), null);
      if (!run) continue;
      // A run that was going when Cellar closed did not finish.
      if (ACTIVE.includes(run.state)) Object.assign(run, { state: 'error', error: 'Cellar was closed while this run was going.', finishedAt: run.finishedAt ?? Date.now() });
      this.runs.set(run.id, run);
    }
  }

  get busy(): boolean {
    return this.activeId !== null;
  }

  async list(): Promise<TrainRun[]> {
    await this.load();
    return [...this.runs.values()].sort((a, b) => b.createdAt - a.createdAt);
  }

  async get(id: string): Promise<TrainRun | undefined> {
    await this.load();
    return this.runs.get(id);
  }

  async log(id: string): Promise<string[]> {
    const text = await readFile(join(runDir(id), 'log.txt'), 'utf8').catch(() => '');
    return text.split('\n').slice(-200);
  }

  private persist = throttle((run: TrainRun) => void writeFile(join(runDir(run.id), 'run.json'), JSON.stringify(run, null, 1)).catch(() => {}), 1000);

  private update(run: TrainRun, patch: Partial<TrainRun>): void {
    Object.assign(run, patch);
    this.persist(run);
    bus.emit('train:run', run);
  }

  async start(request: TrainRunRequest): Promise<TrainRun> {
    await this.load();
    if (this.activeId) throw new Error('A training run is already going. Wait for it to finish or stop it.');
    if (!trainRuntime.ready) throw new Error('Set up training first.');
    const model = localModels.get(request.modelId);
    if (!model?.gguf) throw new Error('That model is no longer in your library.');
    const check = await checkDataset(request.datasetPath);
    if (check.examples < 20) throw new Error(check.problems[0] ?? 'The dataset has too few examples.');

    const id = newId();
    const run: TrainRun = {
      id,
      name: request.name.trim() || `${model.gguf.name ?? model.fileName} adapter`,
      modelId: model.id,
      modelName: model.gguf.name ?? model.fileName,
      baseRepo: '',
      trainRepo: request.trainRepo?.trim() ?? '',
      datasetPath: request.datasetPath,
      examples: check.examples,
      replayExamples: 0,
      preset: request.preset,
      state: 'queued',
      createdAt: Date.now(),
      step: 0,
      steps: 0,
      losses: [],
    };
    await mkdir(runDir(id), { recursive: true });
    await writeFile(join(runDir(id), 'data.jsonl'), check.rows.map((messages) => JSON.stringify({ messages })).join('\n') + '\n');
    this.runs.set(id, run);
    this.activeId = id;
    this.update(run, {});
    void this.execute(run, model, request).finally(() => {
      this.activeId = null;
      this.kill = null;
    });
    return run;
  }

  async cancel(id: string): Promise<void> {
    const run = this.runs.get(id);
    if (!run || !ACTIVE.includes(run.state)) return;
    this.update(run, { state: 'cancelled', message: 'Stopped.', finishedAt: Date.now() });
    this.kill?.();
  }

  async remove(id: string): Promise<void> {
    const run = this.runs.get(id);
    if (run && ACTIVE.includes(run.state)) throw new Error('Stop the run first.');
    this.runs.delete(id);
    await rm(runDir(id), { recursive: true, force: true });
  }

  private async execute(run: TrainRun, model: LocalModel, request: TrainRunRequest): Promise<void> {
    const dir = runDir(run.id);
    const logLines: string[] = [];
    const writeLog = throttle(() => void writeFile(join(dir, 'log.txt'), logLines.join('\n')).catch(() => {}), 1000);
    const note = (line: string) => {
      logLines.push(line);
      writeLog();
    };
    const cancelled = () => run.state === 'cancelled';
    let releaseGate: (() => boolean) | null = null;
    try {
      this.update(run, { state: 'preparing', message: 'Finding the model on Hugging Face…', startedAt: Date.now() });
      const repos = await resolveRepos(model, request.trainRepo);
      note(`base ${repos.baseRepo}, training on ${repos.trainRepo} (${(repos.trainBytes / 1e9).toFixed(1)} GB)`);
      this.update(run, { baseRepo: repos.baseRepo, trainRepo: repos.trainRepo });
      if (cancelled()) return;

      const data = [join(dir, 'data.jsonl')];
      if (request.keepSkills) {
        this.update(run, { message: `Writing ${REPLAY_PROMPTS.length} general answers with ${run.modelName}, so it keeps its other skills…` });
        const replay = await this.writeReplay(model, (i) => this.update(run, { message: `Writing general answers with ${run.modelName} (${i}/${REPLAY_PROMPTS.length})…` }), cancelled);
        if (cancelled()) return;
        await writeFile(join(dir, 'replay.jsonl'), replay.map((messages) => JSON.stringify({ messages })).join('\n') + '\n');
        data.push(join(dir, 'replay.jsonl'));
        this.update(run, { replayExamples: replay.length });
      }

      // Training takes the whole GPU: chat models wait, and loaded ones go.
      releaseGate = gpuGate.hold('training');
      for (const loaded of await loadedModels()) {
        if (loaded.config?.gpuLayers === 0) continue;
        await unloadModel(loaded.ref).catch((err) => log.warn('could not unload', loaded.ref.modelId, errorMessage(err)));
      }

      const preset = PRESETS[request.preset];
      const ggufPy = join((await trainRuntime.converter()).replace(/[\\/]convert_lora_to_gguf\.py$/, ''), 'gguf-py');
      const out = join(dir, 'adapter');
      const config = {
        trainRepo: repos.trainRepo,
        data,
        out,
        templateGguf: model.path,
        ggufPy,
        epochs: preset.epochs,
        rank: preset.rank,
        lr: preset.lr,
        maxLength: request.maxLength ?? 2048,
      };
      await writeFile(join(dir, 'config.json'), JSON.stringify(config, null, 1));
      await writeFile(join(dir, 'train.py'), TRAIN_PY);
      this.update(run, { state: 'downloading', message: `Downloading ${repos.trainRepo} (${(repos.trainBytes / 1e9).toFixed(1)} GB, once)…` });

      const proc = runLogged(venvPython(), [join(dir, 'train.py'), join(dir, 'config.json')], (line) => {
        if (!line.startsWith('@@')) return note(line);
        note(line);
        const e = safeJsonParse<Record<string, unknown>>(line.slice(2), {});
        if (e.event === 'stage' && e.stage === 'loading') this.update(run, { state: 'training', message: 'Loading the model onto the graphics card…' });
        if (e.event === 'stage' && e.stage === 'training') this.update(run, { state: 'training', message: 'Training…', trainingStartedAt: Date.now() });
        if (e.event === 'step') this.update(run, { step: Number(e.step), steps: Number(e.of), epoch: Number(e.epoch), peakGb: Number(e.peak_gb) });
        if (e.event === 'log' && (typeof e.loss === 'number' || typeof e.eval_loss === 'number')) {
          const point = { step: Number(e.step), loss: typeof e.loss === 'number' ? e.loss : undefined, evalLoss: typeof e.eval_loss === 'number' ? e.eval_loss : undefined };
          this.update(run, { losses: [...run.losses, point] });
        }
        if (e.event === 'done') this.update(run, { trainSeconds: Number(e.train_seconds), peakGb: Number(e.peak_gb) });
      }, { cwd: dir, env: trainEnv() });
      this.kill = proc.kill;
      const code = await proc.done;
      if (cancelled()) return;
      if (code !== 0 || !existsSync(join(out, 'adapter_model.safetensors'))) throw new Error(trainingFailure(logLines, code));

      this.update(run, { state: 'converting', message: 'Converting the adapter for llama.cpp…' });
      const target = join(settings.get().modelsDir, 'Cellar', 'adapters', `${slug(run.name)}-${run.id.slice(0, 6)}.gguf`);
      await mkdir(join(settings.get().modelsDir, 'Cellar', 'adapters'), { recursive: true });
      // The converter reads the base's config from Hugging Face: it cannot read a 4-bit (bitsandbytes) copy.
      const conv = runLogged(venvPython(), [await trainRuntime.converter(), out, '--base-model-id', repos.baseRepo, '--outtype', 'f16', '--outfile', target], note, { cwd: dir, env: trainEnv() });
      this.kill = conv.kill;
      const convCode = await conv.done;
      if (cancelled()) return;
      if (convCode !== 0 || !existsSync(target)) throw new Error(`Converting the adapter failed (exit code ${convCode}). ${logLines.slice(-3).join(' ')}`);
      const bytes = (await stat(target)).size;
      await rm(join(dir, 'adapter-work'), { recursive: true, force: true });
      await localModels.scan();
      this.update(run, { state: 'done', message: undefined, adapterPath: target, adapterBytes: bytes, finishedAt: Date.now() });
    } catch (err) {
      if (!cancelled()) {
        log.error('training run failed', run.id, err);
        this.update(run, { state: 'error', error: errorMessage(err), message: undefined, finishedAt: Date.now() });
      }
    } finally {
      releaseGate?.();
      writeLog.flush();
      this.persist.flush();
    }
  }

  /** The base model answers the general prompts through Cellar's own llama.cpp, without any adapter, then goes. */
  private async writeReplay(model: LocalModel, onProgress: (i: number) => void, cancelled: () => boolean): Promise<Message[][]> {
    const ref = { providerId: providers.llamacpp.id, modelId: model.id };
    const entry = await providers.findModel(ref);
    if (!entry) throw new Error('The model is no longer in your library.');
    const base = getPreset(ref, entry.contextLength).load;
    await loadModel(ref, { ...base, loras: [], contextLength: 4096 });
    const lease = await providers.llamacpp.lease(entry);
    const out: Message[][] = [];
    try {
      for (const [i, prompt] of REPLAY_PROMPTS.entries()) {
        if (cancelled()) break;
        onProgress(i);
        const res = await fetchWithTimeout(`${lease.baseUrl}/v1/chat/completions`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${lease.apiKey}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ messages: [{ role: 'user', content: prompt }], temperature: 0.7, max_tokens: 400, chat_template_kwargs: { enable_thinking: false } }),
          timeoutMs: 120_000,
        });
        if (!res.ok) continue;
        const body = (await res.json()) as { choices?: Array<{ message?: { content?: string }; finish_reason?: string }> };
        const answer = body.choices?.[0]?.message?.content?.trim();
        // A cut-off answer would teach the model to stop mid-sentence.
        if (answer && body.choices?.[0]?.finish_reason === 'stop') out.push([{ role: 'user', content: prompt }, { role: 'assistant', content: answer }]);
      }
    } finally {
      lease.release();
      await unloadModel(ref).catch(() => {});
    }
    return out;
  }
}

function trainingFailure(lines: string[], code: number): string {
  const text = lines.join('\n');
  if (/OutOfMemoryError|CUDA out of memory/i.test(text)) return 'The graphics card ran out of memory. Try a smaller model, or a shorter maximum length under Advanced.';
  if (/401|403|gated|Access to model/i.test(text)) return 'Hugging Face would not give out the training weights (the repo may be gated). Enter another copy of the model under Advanced.';
  const last = lines.filter((l) => !l.startsWith('@@') && /error|exception/i.test(l)).slice(-2).join(' ');
  return `Training stopped (exit code ${code}).${last ? ` ${last}` : ''}`;
}

export const trainRunner = new TrainRunner();

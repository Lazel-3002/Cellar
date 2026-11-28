/**
 * Runs Image jobs one at a time with sd-cli: frees the graphics memory chat models hold, writes the inputs
 * to temporary files, follows sd-cli's log for the stage and step, and saves the picture as a new version.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import type { ImageAspect, ImageGenerateRequest, ImageJob, ImageSettings, ImageVersion } from '@shared/types/image';
import type { LoadedModelInfo } from '@shared/types/models';
import { attachmentFromBytes, attachmentImage } from '../chat/attachments';
import { imageDimensions } from '../design/images';
import { bus } from '../lib/events';
import { logger } from '../lib/log';
import { errorMessage, newId } from '../lib/util';
import { loadedModels, loadModel, unloadModel } from '../services/models';
import { settings } from '../services/settings';
import { gpuGate } from '../system/gpu-gate';
import { decisionServer } from '../computer/decision-server';
import { detectHardware } from '../system/hardware';
import { paths } from '../system/paths';
import { imageRuntime } from './runtime';
import { addVersion, getProject, MAX_REFS } from './store';

const log = logger('image');

/** Qwen Image 2.1 wants sides divisible by 32, up to 2752×1536. */
const MAX_SIDE = 2752;
const round32 = (n: number) => Math.max(256, Math.min(MAX_SIDE, Math.round(n / 32) * 32));

const ASPECT_RATIO: Record<ImageAspect, number> = { '1:1': 1, '4:3': 4 / 3, '3:4': 3 / 4, '3:2': 3 / 2, '2:3': 2 / 3, '16:9': 16 / 9, '9:16': 9 / 16 };

export function sizeFor(ratio: number, longSide: number): { width: number; height: number } {
  const long = Math.min(MAX_SIDE, longSide);
  return ratio >= 1 ? { width: round32(long), height: round32(long / ratio) } : { width: round32(long * ratio), height: round32(long) };
}

export const sizeForAspect = (aspect: ImageAspect, longSide: number) => sizeFor(ASPECT_RATIO[aspect], longSide);

/** What the model is told when the picture carries the user's marks. */
export const MARKS_NOTE =
  'The colored circles, lines, arrows and scribbles drawn on <image1> only show where to make the changes. Remove all of these marks: they must not appear in the result. Keep everything else unchanged.';

const TRANSPARENT_PREFIX = 'This is an RGBA image with transparency.';

/** Qwen Image 2.1 Turbo is distilled for this one 8-step schedule at CFG 1 (its model card); the default schedule draws another picture. */
const TURBO_SIGMAS = [1.0, 0.978453, 0.95418, 0.926626, 0.89508, 0.845148, 0.704534, 0.414568, 0.0];

/**
 * An explicit graphics-memory budget (GiB) for stable-diffusion.cpp. Its newer builds (master-1056) read the free VRAM
 * of an RTX 5060 as 0 MB and then fail encoding the prompt ("cannot make enough memory available"); a given budget
 * skips that reading. Null for the CPU build or when the card is unknown.
 */
async function vramBudgetGiB(variant: string): Promise<number | null> {
  if (variant === 'cpu') return null;
  const total = (await detectHardware().catch(() => null))?.gpus[0]?.vramTotalBytes ?? 0;
  return total > 0 ? Math.max(2, Math.floor((total / 1024 ** 3) * 0.6)) : null;
}

export function buildPrompt(prompt: string, options: { marked: boolean; transparent: boolean }): string {
  let text = prompt.trim();
  if (options.marked) text = `${text}\n${MARKS_NOTE}`;
  if (options.transparent && !text.startsWith(TRANSPARENT_PREFIX)) text = `${TRANSPARENT_PREFIX} ${text} The image has alpha channel and the background is transparent.`;
  return text;
}

/** Where sd-cli is from one log chunk: its stage, and the step when sampling. */
export function parseProgress(chunk: string): { stage?: ImageJob['stage']; step?: number; steps?: number; secondsPerStep?: number } {
  const out: ReturnType<typeof parseProgress> = {};
  for (const line of chunk.split(/[\r\n]+/)) {
    const step = /\|\s*(\d+)\/(\d+)\s*-\s*([\d.]+)(s\/it|it\/s)/.exec(line);
    if (step) {
      out.stage = 'sampling';
      out.step = Number(step[1]);
      out.steps = Number(step[2]);
      const value = Number(step[3]);
      out.secondsPerStep = step[4] === 's/it' ? value : value > 0 ? 1 / value : undefined;
      continue;
    }
    if (/loading (diffusion model|llm|vae) from/.test(line)) out.stage = 'loading';
    else if (/sampling using|get_learned_condition/.test(line)) out.stage = out.stage === 'sampling' ? 'sampling' : 'encoding';
    else if (/generating image: \d+\/\d+/.test(line)) out.stage = 'sampling';
    else if (/decoding \d+ latents|sampling completed/.test(line)) out.stage = 'decoding';
  }
  return out;
}

interface QueuedJob {
  job: ImageJob;
  request: ImageGenerateRequest;
  seed: number;
  /** The references as they were when the job was queued. */
  refs: string[];
}

/** How long a chat reply that is already streaming may finish before its model is unloaded anyway. */
const REPLY_GRACE_MS = 120_000;

class ImageEngine {
  private queue: QueuedJob[] = [];
  private jobs = new Map<string, ImageJob>();
  private running: { id: string; child: ChildProcess | null; cancelled: boolean } | null = null;
  /** Opens the GPU gate again; held from the first job until the queue is empty. */
  private releaseGpu: (() => boolean) | null = null;
  /** Chat models unloaded for this run of jobs, to load again afterwards. */
  private unloaded: LoadedModelInfo[] = [];

  list(): ImageJob[] {
    return [...this.jobs.values()].sort((a, b) => a.startedAt - b.startedAt);
  }

  private publish(job: ImageJob): void {
    this.jobs.set(job.id, job);
    bus.emit('image:job', job);
    // Keep finished jobs a while so a page opened late still sees how they ended.
    if (job.finishedAt) setTimeout(() => this.jobs.get(job.id) === job && this.jobs.delete(job.id), 10 * 60_000);
  }

  /** Queues one job per variation; returns their ids. */
  enqueue(request: ImageGenerateRequest): string[] {
    const s = request.settings;
    const base = s.seed ?? Math.floor(Math.random() * 2 ** 31);
    const refs = (request.refs ?? getProject(request.projectId).refs).slice(0, MAX_REFS);
    const ids: string[] = [];
    for (let i = 0; i < Math.max(1, Math.min(8, s.variations)); i++) {
      const job: ImageJob = {
        id: newId(),
        projectId: request.projectId,
        prompt: request.prompt,
        mode: request.baseVersionId ? 'edit' : 'generate',
        stage: 'queued',
        steps: s.steps,
        startedAt: Date.now(),
      };
      this.queue.push({ job, request, seed: base + i, refs });
      this.publish(job);
      ids.push(job.id);
    }
    void this.pump();
    return ids;
  }

  /** Queues one picture and waits for it (the model's image tools); stopping the run stops the job. */
  runOne(request: ImageGenerateRequest, signal?: AbortSignal): Promise<ImageVersion> {
    const [jobId] = this.enqueue({ ...request, settings: { ...request.settings, variations: 1 } });
    return new Promise((resolve, reject) => {
      const onAbort = () => this.cancel(jobId);
      signal?.addEventListener('abort', onAbort, { once: true });
      const off = bus.on('image:job', (job) => {
        if (job.id !== jobId || !job.finishedAt) return;
        off();
        signal?.removeEventListener('abort', onAbort);
        const version = job.versionId ? getProject(job.projectId).versions.find((v) => v.id === job.versionId) : undefined;
        if (job.stage === 'done' && version) resolve(version);
        else reject(new Error(job.stage === 'cancelled' ? 'Stopped.' : (job.message ?? 'The picture could not be made.')));
      });
    });
  }

  cancel(jobId: string): void {
    const queued = this.queue.findIndex((q) => q.job.id === jobId);
    if (queued >= 0) {
      const [removed] = this.queue.splice(queued, 1);
      this.publish({ ...removed.job, stage: 'cancelled', finishedAt: Date.now() });
      return;
    }
    if (this.running?.id === jobId) {
      this.running.cancelled = true;
      this.running.child?.kill();
    }
  }

  private async pump(): Promise<void> {
    if (this.running) return;
    const next = this.queue.shift();
    if (!next) return this.finishRun();
    this.running = { id: next.job.id, child: null, cancelled: false };
    if (!this.releaseGpu && settings.get().imageFreeVram) {
      this.releaseGpu = gpuGate.hold('Image');
      decisionServer.stop();
    }
    let job = next.job;
    const update = (patch: Partial<ImageJob>) => {
      job = { ...job, ...patch };
      this.publish(job);
    };
    try {
      const version = await this.run(next, update);
      update({ stage: 'done', versionId: version.id, finishedAt: Date.now() });
    } catch (err) {
      if (this.running?.cancelled) update({ stage: 'cancelled', finishedAt: Date.now() });
      else {
        log.warn('image job failed', errorMessage(err));
        update({ stage: 'error', message: errorMessage(err), finishedAt: Date.now() });
      }
    } finally {
      this.running = null;
      void this.pump();
    }
  }

  /** The queue is empty: open the GPU gate, and load the chat models again unless a chat already wanted the GPU. */
  private finishRun(): void {
    const someoneWaited = this.releaseGpu?.() ?? false;
    this.releaseGpu = null;
    const restore = this.unloaded;
    this.unloaded = [];
    // A waiting chat loads the model it needs itself; loading the old ones too would evict it.
    if (someoneWaited || !restore.length) return;
    void (async () => {
      for (const model of restore) {
        await loadModel(model.ref, model.config).catch((err) => log.warn('could not load again after Image', model.ref.modelId, errorMessage(err)));
      }
    })();
  }

  /** Unloads the chat models that hold graphics memory, letting replies that are streaming finish first. */
  private async freeGpu(update: (patch: Partial<ImageJob>) => void): Promise<void> {
    // A model known to sit wholly in RAM (the prompt helper runs that way) can stay.
    const onGpu = async () => (await loadedModels().catch(() => [])).filter((m) => m.gpuBufferMiB !== 0 && m.config?.gpuLayers !== 0);
    let loaded = await onGpu();
    if (!loaded.length) return;
    update({ stage: 'freeing' });
    const until = Date.now() + REPLY_GRACE_MS;
    while (loaded.some((m) => (m.activeRequests ?? 0) > 0) && Date.now() < until && !this.running?.cancelled) {
      update({ stage: 'freeing', message: 'Waiting for a chat reply to finish…' });
      await new Promise((resolve) => setTimeout(resolve, 1000));
      loaded = await onGpu();
    }
    if (this.running?.cancelled) throw new Error('Stopped.');
    update({ message: undefined });
    for (const model of loaded) {
      await unloadModel(model.ref).catch((err) => log.warn('could not unload', model.ref.modelId, errorMessage(err)));
      if (!this.unloaded.some((m) => m.ref.providerId === model.ref.providerId && m.ref.modelId === model.ref.modelId)) this.unloaded.push(model);
    }
  }

  private async run({ request, seed, refs }: QueuedJob, update: (patch: Partial<ImageJob>) => void): Promise<ImageVersion> {
    const status = await imageRuntime.status();
    if (!status.runtime) throw new Error('Image needs stable-diffusion.cpp. Install it from the Image page.');
    const { found } = await imageRuntime.files();
    if (!found.denoiser || !found.encoder || !found.vae) throw new Error('Some of the image model files are missing. Download them from the Image page.');
    const project = getProject(request.projectId);
    const s: ImageSettings = request.settings;
    const base = request.baseVersionId ? project.versions.find((v) => v.id === request.baseVersionId) : undefined;
    if (request.baseVersionId && !base) throw new Error('The picture to edit no longer exists.');
    const edit = !!base || refs.length > 0;
    if (edit && !found.vision) throw new Error('Editing and reference pictures need the vision part of the text encoder. Download it from the Image page.');

    if (settings.get().imageFreeVram) await this.freeGpu(update);

    const dir = join(paths().tmp, `image-${newId()}`);
    await mkdir(dir, { recursive: true });
    try {
      // The inputs, in order: the picture being edited (with the marks when there are any), then the references.
      const inputs: string[] = [];
      let size = sizeForAspect(s.aspect, s.longSide);
      if (base) {
        const picture = request.markedPng
          ? { bytes: Buffer.from(request.markedPng.replace(/^data:image\/png;base64,/, ''), 'base64'), mime: 'image/png' }
          : await attachmentImage(base.attachmentId);
        if (!picture) throw new Error('The picture to edit could not be read.');
        const file = join(dir, `input-0.${picture.mime === 'image/jpeg' ? 'jpg' : 'png'}`);
        await writeFile(file, picture.bytes);
        inputs.push(file);
        const dims = imageDimensions(picture.bytes);
        if (dims) size = sizeFor(dims.width / dims.height, s.longSide);
      }
      for (const [i, id] of refs.entries()) {
        const picture = await attachmentImage(id);
        if (!picture) continue;
        const file = join(dir, `ref-${i + 1}.${picture.mime === 'image/jpeg' ? 'jpg' : 'png'}`);
        await writeFile(file, picture.bytes);
        inputs.push(file);
      }

      const output = join(dir, 'out.png');
      const prompt = buildPrompt(request.prompt, { marked: !!request.markedPng, transparent: s.transparent });
      const turbo = /turbo/i.test(basename(found.denoiser));
      const steps = turbo ? TURBO_SIGMAS.length - 1 : s.steps;
      const cfg = turbo ? 1 : s.cfg;
      const args = [
        '--diffusion-model', found.denoiser,
        '--vae', found.vae,
        '--llm', found.encoder,
        '-p', prompt,
        '--steps', String(steps),
        '--cfg-scale', String(cfg),
        '--sampling-method', 'euler',
        '-W', String(size.width),
        '-H', String(size.height),
        '-s', String(seed),
        '--offload-to-cpu',
        '--diffusion-fa',
        '-o', output,
      ];
      if (turbo) args.push('--sigmas', TURBO_SIGMAS.join(','));
      if (edit && found.vision) args.push('--llm_vision', found.vision);
      for (const file of inputs) args.push('-r', file);
      if (s.cleanDecode) args.push('--backend', 'vae=cpu');
      const budget = await vramBudgetGiB(status.runtime.variant);
      if (budget) args.push('--max-vram', String(budget));

      update({ stage: 'loading', steps });
      const started = Date.now();
      await this.spawn(status.runtime.cliPath, args, status.runtime.dir, update);
      const bytes = await readFile(output).catch(() => null);
      if (!bytes) throw new Error('stable-diffusion.cpp finished without saving a picture.');
      const attachment = await attachmentFromBytes(`image-${seed}.png`, 'image/png', bytes);
      const dims = imageDimensions(bytes) ?? size;
      return addVersion(project.id, {
        parentId: base?.id ?? null,
        attachmentId: attachment.id,
        prompt: request.prompt,
        mode: base ? 'edit' : 'generate',
        width: dims.width,
        height: dims.height,
        seed,
        steps,
        cfg,
        refs,
        marked: !!request.markedPng,
        durationMs: Date.now() - started,
      });
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  private spawn(cli: string, args: string[], cwd: string, update: (patch: Partial<ImageJob>) => void): Promise<void> {
    return new Promise((resolve, reject) => {
      const child = spawn(cli, args, { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      if (this.running) this.running.child = child;
      const tail: string[] = [];
      let stage: ImageJob['stage'] = 'loading';
      const onData = (chunk: Buffer) => {
        const text = chunk.toString('utf8');
        for (const line of text.split(/[\r\n]+/)) if (/\[(E|W|ERROR|WARN)\]/.test(line)) tail.push(line.trim());
        if (tail.length > 20) tail.splice(0, tail.length - 20);
        const p = parseProgress(text);
        // Stages only move forward (the tensor-loading bars count in GB/s, so they never read as steps).
        const order = ['loading', 'encoding', 'sampling', 'decoding'];
        if (p.stage && order.indexOf(p.stage) >= order.indexOf(stage)) {
          stage = p.stage;
          update({ stage, ...(p.step !== undefined ? { step: p.step, secondsPerStep: p.secondsPerStep } : {}) });
        }
      };
      child.stdout.on('data', onData);
      child.stderr.on('data', onData);
      child.on('error', reject);
      child.on('close', (code) => {
        if (code === 0) resolve();
        else {
          // Newer builds log "[E] message --- file.cpp:123"; older ones "[ERROR] file.cpp:123 - message".
          const clean = (l: string) => l.replace(/^\[\w+\s*\]\s*[\w.:]+\s*-\s+/, '').replace(/^\[\w+\]\s*/, '').replace(/\s+---\s+\S+:\d+$/, '');
          const errors = tail.filter((l) => /\[(E|ERROR)\]/.test(l));
          const detail = (errors.length ? errors : tail).slice(-2).map(clean).join(' · ');
          reject(new Error(`stable-diffusion.cpp stopped (exit code ${code})${detail ? `: ${detail}` : ''}`));
        }
      });
    });
  }
}

export const imageEngine = new ImageEngine();

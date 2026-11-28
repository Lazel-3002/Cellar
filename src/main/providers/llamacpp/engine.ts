import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createServer } from 'node:net';
import { basename } from 'node:path';
import { templateEffortValues } from '@shared/reasoning';
import type { StreamEvent } from '@shared/types/chat';
import type { LoadConfig, LoadedModelInfo, LoadProgressEvent, ModelEntry } from '@shared/types/models';
import type { ProviderStatus } from '@shared/types/providers';
import { bus } from '../../lib/events';
import { logger } from '../../lib/log';
import { fetchWithTimeout, sleep } from '../../lib/util';
import { isAdapterFile } from '../../models/adapters';
import { isEmbeddingModel } from '../../models/gguf';
import { localModels, type LocalModel } from '../../models/local-index';
import { getPreset } from '../../models/presets';
import { runtimeForModel, runtimes } from '../../runtimes/llamacpp-runtimes';
import { settings } from '../../services/settings';
import { fetchEmbeddings, samplingBody, streamChatCompletion, thinkingBody,toOpenAIMessages, toolsBody, withPreservedThinking } from '../openai-compat';
import type { ChatRequest, Provider } from '../types';
import { buildServerArgs, MTP_MIN_BUILD, validateLoadConfig } from './args';
import { kvStore, runKvCleanup } from './kv';
import { kvFingerprint, restoreSlot, saveSlot } from './kv-slots';
import { kvFileName } from './kv-store';
import { describeStage, emptyLoadInfo, failureHint, parseLogLine, type LoadInfo } from './log-parser';
import { isImageModelFile } from '../../image/runtime';
import { cpuOnly, gpuGate } from '../../system/gpu-gate';
import { detectHardware, vramBudgetBytes } from '../../system/hardware';

const log = logger('llamacpp');
const MAX_LOG_LINES = 4000;
/** Conversations shorter than this are cheaper to read again than to save and load. */
const KV_MIN_TOKENS = 4096;
const KV_CLEANUP_EVERY_MS = 60 * 60_000;

interface Instance {
  modelId: string;
  child: ChildProcess;
  port: number;
  apiKey: string;
  config: LoadConfig;
  logs: string[];
  info: LoadInfo;
  state: 'loading' | 'ready' | 'error' | 'stopped';
  ready: Promise<void>;
  startedAt: number;
  lastUsed: number;
  activeRequests: number;
  contextLength?: number;
  /** The only reasoning_effort values the chat template takes, when it refuses others. */
  effortValues?: string[];
  exited: boolean;
  /** Embedding servers are small and do not count toward the loaded-models limit. */
  embedding: boolean;
  /** What a saved context must match to be reusable; set once the server is up. Null for embedding servers. */
  kv: { fingerprint: string } | null;
  /** The files behind the fingerprint. */
  kvSeed: { modelPath: string; mmprojPath?: string; build?: number } | null;
  /**
   * Whose conversation fills the server's only slot, and whether it changed since it was last saved. Saves happen when
   * another prompt is about to take the slot, and before the model unloads, not after every reply.
   */
  slot: { owner: string | null; dirty: boolean; tokens: number };
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

export function prettyModelName(model: Pick<LocalModel, 'repo' | 'fileName' | 'quant'>): string {
  if (model.repo) return model.repo.replace(/[-_.]GGUF$/i, '');
  let name = model.fileName.replace(/\.gguf$/i, '').replace(/-\d{5}-of-\d{5}$/, '');
  if (model.quant) name = name.replace(new RegExp(`[-_.]${model.quant.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i'), '');
  return name;
}

export function formatParamCount(count?: number): string | undefined {
  if (!count) return undefined;
  if (count >= 1e9) return `${(count / 1e9).toFixed(count >= 1e10 ? 0 : 1)}B`;
  return `${Math.round(count / 1e6)}M`;
}

const sameConfig = (a: LoadConfig, b: LoadConfig) => JSON.stringify(a) === JSON.stringify(b);

/** Whether a mixture-of-experts model keeps part of its experts in RAM: asked for, or too big for the GPU. */
async function spillsExperts(model: LocalModel, config: LoadConfig): Promise<boolean> {
  if ((model.gguf?.expertCount ?? 0) <= 1) return false;
  if (config.moeCpuLayers === 'all' || config.moeCpuLayers > 0) return true;
  const hw = await detectHardware().catch(() => null);
  const budget = hw ? vramBudgetBytes(hw) : 0;
  return budget > 0 && model.sizeBytes > budget;
}

export class LlamaCppProvider implements Provider {
  readonly id = 'llamacpp';
  readonly kind = 'llamacpp' as const;
  readonly name = 'llama.cpp';
  readonly canManageModels = true;
  readonly canDownload = true;

  private instances = new Map<string, Instance>();
  private lastLogs = new Map<string, string[]>();
  private idleTimer: NodeJS.Timeout;
  private lastKvCleanup = 0;

  constructor() {
    this.idleTimer = setInterval(() => {
      void this.unloadIdle();
      if (Date.now() - this.lastKvCleanup > KV_CLEANUP_EVERY_MS) {
        this.lastKvCleanup = Date.now();
        void runKvCleanup();
      }
    }, 60_000);
    this.idleTimer.unref();
    setTimeout(() => {
      this.lastKvCleanup = Date.now();
      void runKvCleanup();
    }, 20_000).unref();
  }

  async status(): Promise<ProviderStatus> {
    const runtime = await runtimes.active();
    const modelCount = localModels.list().filter((m) => !isAdapterFile(m)).length;
    const base = { id: this.id, kind: this.kind, name: this.name, baseUrl: 'built-in', canManageModels: true, canDownload: true, modelCount };
    if (!runtime) {
      return { ...base, state: 'not-installed', message: 'No llama.cpp runtime found. Install one in Settings → Engines & runtimes.' };
    }
    return {
      ...base,
      state: 'online',
      version: runtime.label,
      message: runtime.devices.length ? runtime.devices.map((d) => d.name).join(', ') : 'CPU only',
    };
  }

  toEntry(model: LocalModel): ModelEntry {
    const g = model.gguf;
    const inst = this.instances.get(model.id);
    const reasoningStyle = g?.reasoningStyle ?? 'none';
    return {
      ref: { providerId: this.id, modelId: model.id },
      providerKind: this.kind,
      providerName: this.name,
      displayName: prettyModelName(model),
      publisher: model.publisher,
      repo: model.repo,
      architecture: g?.architecture,
      paramsLabel: g?.sizeLabel ?? formatParamCount(g?.parameterCount),
      quant: model.quant ?? g?.fileType,
      sizeBytes: model.sizeBytes,
      format: 'gguf',
      contextLength: g?.contextLength,
      capabilities: {
        vision: !!model.mmprojPath,
        tools: g?.supportsTools ?? false,
        reasoning: reasoningStyle !== 'none',
        embedding: g ? isEmbeddingModel(g) : false,
        ...(g?.preservesThinking ? { preserveThinking: true } : {}),
      },
      reasoningStyle,
      effortValues: g?.effortValues,
      loaded: inst?.state === 'ready',
      loading: inst?.state === 'loading',
      loadedContextLength: inst?.contextLength,
      path: model.path,
      mmprojPath: model.mmprojPath,
      mtpPath: model.mtpPath,
      source: model.source,
    };
  }

  async listModels(): Promise<ModelEntry[]> {
    // Image models (Qwen Image and its VAE) are GGUFs too, but belong to Image, not to chat; LoRA adapters are
    // picked in a model's load settings, and decision models in computer use's.
    return localModels
      .list()
      .filter((m) => !isImageModelFile(m.path) && !isAdapterFile(m) && !m.gguf?.decisionType)
      .map((m) => this.toEntry(m));
  }

  private emitProgress(modelId: string, info: LoadInfo, onProgress?: (e: LoadProgressEvent) => void, stage?: LoadProgressEvent['stage']) {
    const event: LoadProgressEvent = {
      ref: { providerId: this.id, modelId },
      stage: stage ?? (info.stage === 'warming' ? 'allocating' : info.stage),
      message: describeStage(info),
      offloadedLayers: info.offloadedLayers,
      totalLayers: info.totalLayers,
    };
    onProgress?.(event);
    bus.emit('models:loadProgress', event);
  }

  async load(entry: ModelEntry, config: LoadConfig, onProgress?: (e: LoadProgressEvent) => void): Promise<LoadedModelInfo> {
    const model = localModels.get(entry.ref.modelId);
    if (!model) throw new Error('The model file is no longer in your library. Rescan your models folder.');

    const existing = this.instances.get(model.id);
    if (existing && (existing.state === 'loading' || existing.state === 'ready')) {
      if (sameConfig(existing.config, config)) {
        await existing.ready;
        return this.describe(existing);
      }
      await this.stop(existing);
    }

    const problems = validateLoadConfig(config);
    const missing = (config.loras ?? []).filter((l) => !existsSync(l.path)).map((l) => basename(l.path));
    if (missing.length) problems.push(`The adapter ${missing.join(', ')} is no longer in your library. Turn it off in this model's load settings.`);
    if (problems.length) throw new Error(problems.join(' '));
    const runtime = runtimeForModel(await runtimes.list(), await runtimes.active(), basename(model.path));
    if (!runtime) throw new Error('No llama.cpp runtime is installed. Open Settings → Engines & runtimes to install one.');

    const embedding = entry.capabilities.embedding;
    // Embedding models and CPU-only ones (a small helper model, e.g. Voice anywhere's clean-up, next to
    // the chat model) take no graphics memory, so they never push the chat model out.
    if (!embedding && !cpuOnly(config.gpuLayers)) await this.evictFor(model.id);
    const port = await freePort();
    const apiKey = randomBytes(24).toString('hex');
    const mtp = (!!model.gguf?.mtpLayers || !!model.mtpPath) && (runtime.build ?? 0) >= MTP_MIN_BUILD;
    const moeSpill = !embedding && !cpuOnly(config.gpuLayers) && (await spillsExperts(model, config));
    // The folder only switches llama-server's save/restore endpoints on; nothing is written unless saving is turned on in Settings.
    if (!embedding) await kvStore().ensureDir().catch(() => undefined);
    const launch = { modelPath: model.path, mmprojPath: model.mmprojPath, port, alias: model.id, embedding, mtp, mtpPath: model.mtpPath, moeSpill, slotSavePath: embedding ? undefined : kvStore().dir };
    const args = buildServerArgs(launch, config);
    log.info('starting llama-server', runtime.serverPath, args.join(' '));

    const child = spawn(runtime.serverPath, args, {
      cwd: runtime.dir,
      env: { ...process.env, LLAMA_API_KEY: apiKey },
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const inst: Instance = {
      modelId: model.id,
      child,
      port,
      apiKey,
      config,
      logs: [`$ ${runtime.serverPath} ${args.join(' ')}`],
      info: emptyLoadInfo(),
      state: 'loading',
      ready: Promise.resolve(),
      startedAt: Date.now(),
      lastUsed: Date.now(),
      activeRequests: 0,
      exited: false,
      embedding,
      // From the file for now; the template the server reports once it is up wins (a template file may replace it).
      effortValues: model.gguf?.effortValues,
      kv: null,
      kvSeed: embedding ? null : { modelPath: model.path, mmprojPath: model.mmprojPath, build: runtime.build },
      slot: { owner: null, dirty: false, tokens: 0 },
    };
    this.instances.set(model.id, inst);
    this.emitProgress(model.id, inst.info, onProgress, 'starting');
    bus.emit('models:changed', { reason: 'loading' });

    const onChunk = (() => {
      let partial = '';
      return (chunk: Buffer) => {
        const text = partial + chunk.toString('utf8');
        const lines = text.split(/\r?\n/);
        partial = lines.pop() ?? '';
        for (const line of lines) {
          if (!line.trim()) continue;
          inst.logs.push(line);
          if (inst.logs.length > MAX_LOG_LINES) inst.logs.splice(0, inst.logs.length - MAX_LOG_LINES);
          const before = inst.info;
          inst.info = parseLogLine(inst.info, line);
          if (inst.state === 'loading' && (before.stage !== inst.info.stage || before.offloadedLayers !== inst.info.offloadedLayers)) {
            this.emitProgress(model.id, inst.info, onProgress);
          }
        }
      };
    })();
    child.stdout?.on('data', onChunk);
    child.stderr?.on('data', onChunk);
    child.on('error', (err) => {
      inst.logs.push(`spawn error: ${err.message}`);
      inst.info = { ...inst.info, error: err.message };
      inst.exited = true;
    });
    child.on('exit', (code) => {
      inst.exited = true;
      inst.logs.push(`llama-server exited with code ${code}`);
      this.lastLogs.set(model.id, inst.logs);
      if (inst.state === 'ready') {
        inst.state = 'stopped';
        if (this.instances.get(model.id) === inst) this.instances.delete(model.id);
        log.warn('llama-server stopped unexpectedly', model.id, code);
        this.emitProgress(model.id, { ...inst.info, stage: 'error', error: `llama.cpp stopped (exit code ${code})` }, undefined, 'error');
        bus.emit('models:changed', { reason: 'crashed' });
      }
    });

    inst.ready = this.waitUntilReady(inst);
    try {
      await inst.ready;
    } catch (err) {
      inst.state = 'error';
      if (this.instances.get(model.id) === inst) this.instances.delete(model.id);
      this.lastLogs.set(model.id, inst.logs);
      if (!inst.exited) child.kill();
      const hint = failureHint(inst.info);
      const detail = inst.info.error ?? (err instanceof Error ? err.message : String(err));
      this.emitProgress(model.id, { ...inst.info, stage: 'error', error: detail }, onProgress, 'error');
      bus.emit('models:changed', { reason: 'load-failed' });
      throw new Error(hint ? `${detail}\n\n${hint}` : detail);
    }

    inst.state = 'ready';
    this.emitProgress(model.id, { ...inst.info, stage: 'ready' }, onProgress, 'ready');
    bus.emit('models:changed', { reason: 'loaded' });
    return this.describe(inst);
  }

  private async waitUntilReady(inst: Instance): Promise<void> {
    const deadline = Date.now() + 30 * 60_000;
    const headers = { Authorization: `Bearer ${inst.apiKey}` };
    for (;;) {
      if (inst.exited) throw new Error(inst.info.error ?? 'llama-server exited while loading the model.');
      if (inst.state === 'stopped') throw new Error('Loading was cancelled.');
      if (Date.now() > deadline) throw new Error('Timed out waiting for the model to load.');
      try {
        const res = await fetchWithTimeout(`http://127.0.0.1:${inst.port}/health`, { headers, timeoutMs: 1500 });
        if (res.ok) break;
      } catch {
        // server not listening yet
      }
      await sleep(350);
    }
    try {
      const res = await fetchWithTimeout(`http://127.0.0.1:${inst.port}/props`, { headers, timeoutMs: 4000 });
      if (res.ok) {
        const props = (await res.json()) as { n_ctx?: number; default_generation_settings?: { n_ctx?: number }; chat_template?: string };
        inst.contextLength = props.default_generation_settings?.n_ctx ?? props.n_ctx ?? inst.info.contextLength;
        if (props.chat_template) inst.effortValues = templateEffortValues(props.chat_template);
      }
    } catch {
      inst.contextLength = inst.info.contextLength;
    }
    inst.contextLength ??= inst.info.contextLength;
    await this.applyLoraScales(inst);
    if (inst.kvSeed) inst.kv = { fingerprint: await kvFingerprint({ ...inst.kvSeed, contextLength: inst.contextLength, config: inst.config }) };
  }

  private kvOn(inst: Instance): boolean {
    return !!inst.kv && !inst.exited && settings.get().kvCacheSave;
  }

  /**
   * Writes the conversation that fills the slot to disk. It never throws: a failed save only means that conversation is
   * read again from the start next time.
   */
  private async flushSlot(inst: Instance): Promise<void> {
    const { owner, dirty, tokens } = inst.slot;
    if (!owner || !dirty || !inst.kv || inst.exited) return;
    inst.slot.dirty = false;
    if (tokens > 0 && tokens < KV_MIN_TOKENS) return;
    const started = Date.now();
    try {
      await kvStore().ensureDir();
      const name = kvFileName(owner, inst.modelId, inst.kv.fingerprint);
      const saved = await saveSlot({ port: inst.port, apiKey: inst.apiKey }, name);
      const file = await kvStore().recordSaved({ key: owner, modelId: inst.modelId, fingerprint: inst.kv.fingerprint, tokens: saved.tokens ?? tokens });
      log.info(`saved the context of a conversation: ${saved.tokens ?? tokens} tokens, ${file ? Math.round(file.bytes / 1048576) : '?'} MiB, ${Date.now() - started} ms`);
      void runKvCleanup();
    } catch (err) {
      log.warn('could not save the conversation context', err instanceof Error ? err.message : err);
    }
  }

  /** `/kv save`: writes the conversation now, when a loaded model holds it. Needs saving to be on in Settings. */
  async saveContext(key: string): Promise<void> {
    for (const inst of this.instances.values()) {
      if (inst.state !== 'ready' || inst.activeRequests > 0 || !this.kvOn(inst) || inst.slot.owner !== key) continue;
      inst.slot.dirty = true;
      await this.flushSlot(inst);
    }
  }

  /** Loads a conversation's saved context into the slot, when there is one that matches this model and its settings. */
  private async restoreSaved(inst: Instance, key: string, onStatus: (message: string) => void): Promise<void> {
    if (!inst.kv) return;
    const file = await kvStore().find(key, inst.modelId, inst.kv.fingerprint);
    if (!file) return;
    onStatus('Restoring saved context…');
    const started = Date.now();
    try {
      const restored = await restoreSlot({ port: inst.port, apiKey: inst.apiKey }, file.name);
      inst.slot.tokens = restored.tokens ?? file.tokens;
      const ms = Date.now() - started;
      await kvStore().recordRestored(file, ms);
      log.info(`restored a saved context: ${inst.slot.tokens} tokens in ${ms} ms`);
    } catch (err) {
      // A file the server will not take is of no use.
      log.warn('could not restore the saved context', err instanceof Error ? err.message : err);
      await kvStore().remove(file.name).catch(() => undefined);
      inst.slot.tokens = 0;
    } finally {
      onStatus('');
    }
  }

  /**
   * Before a request: if the slot holds another conversation's unsaved context, save it; then, for a conversation that
   * is not already in the slot, load its saved context. Requests without a key (titles, memory, the local API) take the
   * slot without keeping anything.
   */
  private async prepareSlot(inst: Instance, key: string | undefined, onStatus: (message: string) => void): Promise<void> {
    if (!this.kvOn(inst)) {
      inst.slot = { owner: null, dirty: false, tokens: 0 };
      return;
    }
    // Another request is using the slot right now, so nothing about it can be trusted.
    if (inst.activeRequests > 0) {
      inst.slot = { owner: null, dirty: false, tokens: 0 };
      return;
    }
    if (key && inst.slot.owner === key) return;
    await this.flushSlot(inst);
    inst.slot = { owner: key ?? null, dirty: false, tokens: 0 };
    if (key) await this.restoreSaved(inst, key, onStatus);
  }

  /**
   * `--lora` loads every adapter at strength 1. `--lora-scaled` would set others, but it splits each entry on ':'
   * and so cannot take a Windows path (`C:\…`); the server sets them instead. Requests that name no adapters use these.
   */
  private async applyLoraScales(inst: Instance): Promise<void> {
    const loras = inst.embedding ? [] : (inst.config.loras ?? []);
    if (!loras.some((l) => l.scale !== 1)) return;
    const res = await fetchWithTimeout(`http://127.0.0.1:${inst.port}/lora-adapters`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${inst.apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(loras.map((l, id) => ({ id, scale: l.scale }))),
      timeoutMs: 5000,
    });
    if (!res.ok) throw new Error(`llama.cpp did not take the adapter strengths (${res.status} ${await res.text().catch(() => '')})`.trim());
  }

  private describe(inst: Instance): LoadedModelInfo {
    return {
      ref: { providerId: this.id, modelId: inst.modelId },
      contextLength: inst.contextLength,
      offloadedLayers: inst.info.offloadedLayers,
      totalLayers: inst.info.totalLayers,
      gpuBufferMiB: Math.round(inst.info.gpuModelMiB),
      cpuBufferMiB: Math.round(inst.info.cpuModelMiB),
      kvBufferMiB: Math.round(inst.info.kvMiB),
      port: inst.port,
      startedAt: inst.startedAt,
      config: inst.config,
      activeRequests: inst.activeRequests,
    };
  }

  private async stop(inst: Instance): Promise<void> {
    // While the server is still up: its conversation is saved before the model goes, so the next message does not start over.
    if (inst.state === 'ready' && inst.activeRequests === 0 && this.kvOn(inst)) await this.flushSlot(inst);
    inst.state = 'stopped';
    if (this.instances.get(inst.modelId) === inst) this.instances.delete(inst.modelId);
    if (!inst.exited) {
      const exited = new Promise<void>((resolve) => inst.child.once('exit', () => resolve()));
      inst.child.kill();
      await Promise.race([exited, sleep(5000)]);
      if (!inst.exited && inst.child.pid && process.platform === 'win32') {
        spawn('taskkill', ['/PID', String(inst.child.pid), '/T', '/F'], { windowsHide: true });
      }
    }
    bus.emit('models:loadProgress', { ref: { providerId: this.id, modelId: inst.modelId }, stage: 'unloaded', message: 'Unloaded' });
    bus.emit('models:changed', { reason: 'unloaded' });
  }

  private async evictFor(modelId: string): Promise<void> {
    const max = settings.get().maxLoadedModels;
    const others = [...this.instances.values()].filter((i) => i.modelId !== modelId && !i.embedding && !cpuOnly(i.config.gpuLayers)).sort((a, b) => a.lastUsed - b.lastUsed);
    while (others.length >= max) {
      const victim = others.shift();
      if (!victim) break;
      log.info('evicting model to make room', victim.modelId);
      await this.stop(victim);
    }
  }

  private async unloadIdle(): Promise<void> {
    const minutes = settings.get().idleUnloadMinutes;
    if (!minutes) return;
    for (const inst of [...this.instances.values()]) {
      if (inst.state === 'ready' && inst.activeRequests === 0 && Date.now() - inst.lastUsed > minutes * 60_000) {
        log.info('unloading idle model', inst.modelId);
        await this.stop(inst);
      }
    }
  }

  async unload(entry: ModelEntry): Promise<void> {
    const inst = this.instances.get(entry.ref.modelId);
    if (inst) await this.stop(inst);
  }

  async loadedModels(): Promise<LoadedModelInfo[]> {
    return [...this.instances.values()].filter((i) => i.state === 'ready').map((i) => this.describe(i));
  }

  logs(modelId: string): string[] {
    return this.instances.get(modelId)?.logs ?? this.lastLogs.get(modelId) ?? [];
  }

  async *chat(req: ChatRequest): AsyncGenerator<StreamEvent> {
    // An Image job holds the graphics memory: wait for it rather than load (or keep using) the GPU next to it.
    if (!cpuOnly(req.load.gpuLayers)) await gpuGate.whenFree(req.onStatus, req.signal);
    let inst = this.instances.get(req.entry.ref.modelId);
    if (!inst || inst.state === 'error' || inst.state === 'stopped') {
      if (!settings.get().jitLoad) throw new Error('This model is not loaded. Load it from the model picker first.');
      req.onStatus('Loading model…');
      await this.load(req.entry, req.load, (e) => req.onStatus(e.message));
      inst = this.instances.get(req.entry.ref.modelId);
      req.onStatus('');
    } else if (inst.state === 'loading') {
      req.onStatus('Loading model…');
      await inst.ready;
      req.onStatus('');
    }
    if (!inst) throw new Error('The model failed to load.');

    const key = req.cacheKey;
    await this.prepareSlot(inst, key, req.onStatus);
    const thinking = thinkingBody(req.entry.reasoningStyle, req.thinking, 'llamacpp', inst.effortValues);
    const body = {
      model: inst.modelId,
      messages: toOpenAIMessages(req.messages, 'llamacpp'),
      cache_prompt: true,
      ...samplingBody(req.params, 'llamacpp'),
      ...(req.entry.capabilities.preserveThinking ? withPreservedThinking(thinking) : thinking),
      ...toolsBody(req.tools, 'llamacpp'),
    };
    inst.activeRequests++;
    inst.lastUsed = Date.now();
    let used = 0;
    try {
      for await (const event of streamChatCompletion({
        baseUrl: `http://127.0.0.1:${inst.port}`,
        apiKey: inst.apiKey,
        body,
        signal: req.signal,
        reasoningStyle: req.entry.reasoningStyle,
      })) {
        if (event.type === 'usage') used = (event.promptTokens ?? 0) + (event.completionTokens ?? 0) || used;
        yield event;
      }
    } finally {
      inst.activeRequests--;
      inst.lastUsed = Date.now();
      // Whatever ran last now fills the slot: this conversation (changed since its last save), or nobody's.
      if (key && this.kvOn(inst) && inst.slot.owner === key) inst.slot = { owner: key, dirty: true, tokens: used || inst.slot.tokens };
      else inst.slot = { owner: null, dirty: false, tokens: 0 };
    }
  }

  /**
   * Loads the model when it is not running and hands back where its llama-server listens, for requests
   * that arrive from outside the app (the local API server). Call `release` when the request is over so
   * the idle timer and the loaded-models limit see the model as busy only while it is.
   */
  async lease(entry: ModelEntry, signal?: AbortSignal): Promise<{ baseUrl: string; apiKey: string; modelId: string; effortValues?: string[]; release: () => void }> {
    const config = getPreset(entry.ref, entry.contextLength).load;
    if (!cpuOnly(config.gpuLayers)) await gpuGate.whenFree(undefined, signal);
    let inst = this.instances.get(entry.ref.modelId);
    if (!inst || inst.state === 'error' || inst.state === 'stopped') {
      if (!settings.get().jitLoad) throw new Error('This model is not loaded. Load it in Cellar first, or turn on "Load models on demand" in Settings → Models.');
      await this.load(entry, config);
      inst = this.instances.get(entry.ref.modelId);
    } else if (inst.state === 'loading') {
      await inst.ready;
    }
    if (!inst) throw new Error('The model failed to load.');
    const held = inst;
    // An outside request takes the slot: keep what is in it first.
    await this.prepareSlot(held, undefined, () => undefined);
    held.activeRequests++;
    held.lastUsed = Date.now();
    let released = false;
    return {
      baseUrl: `http://127.0.0.1:${held.port}`,
      apiKey: held.apiKey,
      modelId: held.modelId,
      effortValues: held.effortValues,
      release: () => {
        if (released) return;
        released = true;
        held.activeRequests--;
        held.lastUsed = Date.now();
      },
    };
  }

  async embed(entry: ModelEntry, input: string[], signal?: AbortSignal): Promise<number[][]> {
    if (!entry.capabilities.embedding) throw new Error(`${entry.displayName} is not an embedding model.`);
    let inst = this.instances.get(entry.ref.modelId);
    if (!inst || inst.state === 'error' || inst.state === 'stopped') {
      await this.load(entry, getPreset(entry.ref, entry.contextLength).load);
      inst = this.instances.get(entry.ref.modelId);
    } else if (inst.state === 'loading') {
      await inst.ready;
    }
    if (!inst) throw new Error('The embedding model failed to load.');
    inst.activeRequests++;
    inst.lastUsed = Date.now();
    try {
      return await fetchEmbeddings({ baseUrl: `http://127.0.0.1:${inst.port}`, apiKey: inst.apiKey, model: inst.modelId, input, signal });
    } finally {
      inst.activeRequests--;
      inst.lastUsed = Date.now();
    }
  }

  async deleteModel(entry: ModelEntry): Promise<void> {
    await this.unload(entry);
    await localModels.deleteFiles(entry.ref.modelId);
  }

  async dispose(): Promise<void> {
    clearInterval(this.idleTimer);
    // Quitting: save what is in each slot (briefly: the app should not hang on a slow disk).
    const saves = [...this.instances.values()].filter((i) => i.state === 'ready' && i.activeRequests === 0 && this.kvOn(i)).map((i) => this.flushSlot(i));
    if (saves.length) await Promise.race([Promise.allSettled(saves), sleep(20_000)]);
    for (const inst of this.instances.values()) {
      inst.state = 'stopped';
      if (!inst.exited) inst.child.kill();
    }
    this.instances.clear();
  }
}

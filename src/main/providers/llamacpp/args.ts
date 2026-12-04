import type { LoadConfig } from '@shared/types/models';

export interface ServerLaunch {
  modelPath: string;
  mmprojPath?: string;
  port: number;
  alias: string;
  /** Serve /v1/embeddings (embedding models). */
  embedding?: boolean;
  /** The model has multi-token prediction layers, or a separate drafter, and the runtime can use them. */
  mtp?: boolean;
  /** A separate multi-token prediction drafter (mtp-*.gguf); without it the layers come from the model file. */
  mtpPath?: string;
  /** A mixture-of-experts model larger than the GPU, so llama.cpp keeps part of the experts in RAM. */
  moeSpill?: boolean;
  /** Folder llama-server may write slot (KV cache) files to; this only switches the save/restore endpoints on. */
  slotSavePath?: string;
}

/** The oldest llama.cpp build Cellar has seen with --spec-type draft-mtp. */
export const MTP_MIN_BUILD = 10685;

/**
 * Extra --fit margin while MTP drafts. --fit sizes the model before the draft context exists, so its buffers are
 * not counted; on an 8 GB card with the desktop's own VRAM in flux, the default 1024 MiB margin ran out at warm-up
 * (CUDA out of memory) on Qwen3.6-35B-A3B at 32K, while 1536 loaded every time. The draft context grows with the
 * context (its KV and the attention temporaries): ~440 MiB at 32K, ~570-930 MiB at 128K, ~1.1 GB at 262K.
 */
export function mtpFitExtraMiB(contextLength: number | 'auto'): number {
  const ctx = typeof contextLength === 'number' ? contextLength : 32768;
  return 512 + Math.ceil((Math.max(0, ctx - 32768) * 3) / 1024);
}

/**
 * Batch for a mixture-of-experts model whose experts spill into RAM. The GPU reads a prompt by copying those
 * experts over PCIe once per batch, so the default 512 tokens spent most of the time copying: Qwen3.6-35B-A3B on an
 * RTX 5060 (PCIe 4.0 x8) read an 8K prompt at 484 tok/s, at 2048 at 1,107. The compute buffer grows with batch ×
 * context, though: 4096 at 32K, or 1024 at 128K, pushed attention layers off an 8 GB card (128K at 1024: 45 tok/s,
 * at 512: 54). So the batch shrinks as the context grows, and past 64K it stays at llama.cpp's 512.
 */
export function moeSpillBatch(contextLength: number | 'auto'): number | null {
  if (typeof contextLength !== 'number') return null;
  if (contextLength <= 32768) return 2048;
  if (contextLength <= 65536) return 1024;
  return null;
}

/**
 * Draft length for MTP when experts spill into RAM. Each drafted token the model checks touches its own experts
 * in RAM, so a rejected guess costs nearly a full token; with 3 (llama.cpp's default) prose at temperature 0.6
 * kept only 45% of the drafts and ran slower than no drafting at all. 2 was the best on code, prose and thinking.
 */
export const MOE_SPILL_DRAFT_MAX = 2;

/** Split a user-supplied argument string, honouring double and single quotes. */
export function splitArgs(input: string): string[] {
  const out: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  let hasToken = false;
  for (const ch of input) {
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        out.push(current);
        current = '';
        hasToken = false;
      }
      continue;
    }
    current += ch;
    hasToken = true;
  }
  if (hasToken) out.push(current);
  return out;
}

/**
 * Translate a LoadConfig into llama-server flags. Anything left at its default is omitted so
 * llama.cpp's own `--fit` logic can size it; explicit user choices are always passed.
 */
export function buildServerArgs(launch: ServerLaunch, cfg: LoadConfig): string[] {
  const args: string[] = [
    '--host', '127.0.0.1',
    '--port', String(launch.port),
    '-m', launch.modelPath,
    '--alias', launch.alias,
    '--no-webui',
    '--jinja',
    '--reasoning-format', 'deepseek',
    // Verbosity 4 includes the offloaded-layer and buffer-size lines Cellar parses for load progress.
    '-lv', '4',
  ];

  if (typeof cfg.contextLength === 'number') args.push('-c', String(cfg.contextLength));

  if (cfg.gpuLayers === 'all') args.push('-ngl', 'all');
  else if (typeof cfg.gpuLayers === 'number') args.push('-ngl', String(Math.max(0, Math.round(cfg.gpuLayers))));

  // The model's own prediction layers (in the file, or a drafter beside it) draft a few tokens that the model
  // then checks in one pass: the same replies, faster. A draft model or a --spec-type in the extra arguments
  // takes precedence.
  const useMtp = !cfg.draftModelPath && !!launch.mtp && cfg.mtp && !launch.embedding && !/--spec-type\b/.test(cfg.extraArgs);

  args.push('--fit', cfg.fit ? 'on' : 'off');
  // A separate drafter file is counted by --fit; layers inside the model file are not.
  const fitTarget = cfg.fitTargetMiB + (useMtp && !launch.mtpPath ? mtpFitExtraMiB(cfg.contextLength) : 0);
  if (cfg.fit && fitTarget !== 1024) args.push('--fit-target', String(fitTarget));

  args.push('-fa', cfg.flashAttention);
  if (cfg.cacheTypeK !== 'f16') args.push('-ctk', cfg.cacheTypeK);
  if (cfg.cacheTypeV !== 'f16') args.push('-ctv', cfg.cacheTypeV);

  const moeOffload = cfg.moeCpuLayers === 'all' || cfg.moeCpuLayers > 0;
  if (cfg.moeCpuLayers === 'all') args.push('--cpu-moe');
  else if (cfg.moeCpuLayers > 0) args.push('--n-cpu-moe', String(cfg.moeCpuLayers));

  if (cfg.threads) args.push('-t', String(cfg.threads));
  // Embedding requests are processed in one physical batch, so it must hold a whole chunk. Experts in RAM are
  // copied to the GPU once per batch, so a bigger one reads prompts much faster.
  const autoBatch = launch.embedding ? 4096 : launch.moeSpill && !cfg.batchSize && !cfg.ubatchSize ? moeSpillBatch(cfg.contextLength) : null;
  const batch = cfg.batchSize ?? autoBatch;
  const ubatch = cfg.ubatchSize ?? autoBatch;
  if (batch) args.push('-b', String(batch));
  if (ubatch) args.push('-ub', String(ubatch));
  if (launch.embedding) args.push('--embedding');
  else if (launch.slotSavePath) args.push('--slot-save-path', launch.slotSavePath);
  // llama.cpp warns that CPU tensor overrides are slow with mmap; read weights fully instead.
  const loadMode = moeOffload && cfg.loadMode === 'mmap' ? 'none' : cfg.loadMode;
  if (loadMode !== 'mmap') args.push('--load-mode', loadMode);
  // Only when asked: llama.cpp's own default is right otherwise, and older builds do not know the flag.
  if (cfg.keepNgramTableInRam) args.push('--lazy-mode', 'off');
  if (!cfg.kvOffload) args.push('--no-kv-offload');
  if (cfg.parallel) args.push('-np', String(cfg.parallel));
  if (cfg.ropeScaling !== 'default') args.push('--rope-scaling', cfg.ropeScaling);
  if (cfg.seed !== null) args.push('-s', String(cfg.seed));

  if (launch.mmprojPath && cfg.useMmproj) {
    args.push('--mmproj', launch.mmprojPath);
    if (!cfg.mmprojOffload) args.push('--no-mmproj-offload');
  }
  if (cfg.draftModelPath) args.push('-md', cfg.draftModelPath);
  else if (useMtp) {
    if (launch.mtpPath) args.push('-md', launch.mtpPath);
    args.push('--spec-type', 'draft-mtp');
    // The draft context keeps its own KV cache, f16 unless told otherwise: at 128K that is 256 MiB instead of 136.
    if (cfg.cacheTypeK !== 'f16') args.push('-ctkd', cfg.cacheTypeK);
    if (cfg.cacheTypeV !== 'f16') args.push('-ctvd', cfg.cacheTypeV);
  }
  // Every guessed token is checked by the full model; with experts in RAM a long guess costs more than it saves.
  if ((cfg.draftModelPath || useMtp) && !/--spec-draft-n-max\b/.test(cfg.extraArgs)) {
    const draftMax = cfg.draftMax ?? (useMtp && launch.moeSpill ? MOE_SPILL_DRAFT_MAX : null);
    if (draftMax) args.push('--spec-draft-n-max', String(Math.max(1, Math.round(draftMax))));
  }
  if (cfg.reasoningBudget !== null) args.push('--reasoning-budget', String(cfg.reasoningBudget));
  if (cfg.chatTemplateFile) args.push('--chat-template-file', cfg.chatTemplateFile);
  // One --lora per adapter (each adds to the list). The value is a CSV row, so a path with a comma is quoted.
  // Strengths other than 1 are set once the server is up (see the engine's applyLoraScales).
  if (!launch.embedding) for (const lora of cfg.loras ?? []) args.push('--lora', lora.path.includes(',') ? `"${lora.path}"` : lora.path);
  if (cfg.extraArgs.trim()) args.push(...splitArgs(cfg.extraArgs));
  return args;
}

/** Quantized V cache needs flash attention; surface the conflict before llama.cpp fails. */
export function validateLoadConfig(cfg: LoadConfig): string[] {
  const problems: string[] = [];
  if (cfg.flashAttention === 'off' && cfg.cacheTypeV !== 'f16' && cfg.cacheTypeV !== 'f32' && cfg.cacheTypeV !== 'bf16') {
    problems.push('A quantized V cache requires flash attention. Set Flash attention to Auto or On.');
  }
  if (typeof cfg.contextLength === 'number' && cfg.contextLength < 256) problems.push('Context length must be at least 256 tokens.');
  return problems;
}

import type { ProviderKind } from './providers';

export interface ModelRef {
  providerId: string;
  modelId: string;
}

export const modelKey = (ref: ModelRef): string => `${ref.providerId}::${ref.modelId}`;

export interface ModelCapabilities {
  vision: boolean;
  tools: boolean;
  reasoning: boolean;
  embedding: boolean;
  /** The chat template takes `preserve_thinking`: earlier replies' thinking is sent again, so the server keeps its cache between messages. */
  preserveThinking?: boolean;
}

/**
 * How a model's thinking can be controlled.
 * - toggle: chat template accepts enable_thinking
 * - effort: chat template accepts reasoning_effort (low/medium/high)
 * - effort-off: like effort, and thinking can also be switched off completely (Strata; templates with both
 *   reasoning_effort and enable_thinking, such as Bonsai 2.5 and Spark 2.6)
 * - always: model always thinks (e.g. <think> baked into the template)
 * - none: no reasoning support detected
 */
export type ReasoningStyle = 'none' | 'toggle' | 'effort' | 'effort-off' | 'always';

export type ModelSource = 'cellar' | 'hf-cache' | 'lmstudio' | 'folder' | 'remote';

export interface ModelEntry {
  ref: ModelRef;
  providerKind: ProviderKind;
  providerName: string;
  displayName: string;
  publisher?: string;
  repo?: string;
  architecture?: string;
  paramsLabel?: string;
  quant?: string;
  sizeBytes?: number;
  format?: 'gguf' | 'mlx' | 'safetensors' | 'unknown';
  /** Trained / maximum context length. */
  contextLength?: number;
  capabilities: ModelCapabilities;
  reasoningStyle: ReasoningStyle;
  /** The only `reasoning_effort` values the chat template takes, when it refuses others (see @shared/reasoning). */
  effortValues?: string[];
  loaded: boolean;
  loading?: boolean;
  loadedContextLength?: number;
  path?: string;
  mmprojPath?: string;
  /** A separate multi-token prediction drafter shipped beside the model. */
  mtpPath?: string;
  source?: ModelSource;
}

export type KvCacheType = 'f16' | 'bf16' | 'f32' | 'q8_0' | 'q5_1' | 'q5_0' | 'q4_1' | 'q4_0' | 'iq4_nl';
export const KV_CACHE_TYPES: KvCacheType[] = ['f16', 'bf16', 'f32', 'q8_0', 'q5_1', 'q5_0', 'q4_1', 'q4_0', 'iq4_nl'];

export type LoadMode = 'mmap' | 'mlock' | 'mmap+mlock' | 'none';

export interface LoadConfig {
  /** Tokens, or 'auto' to let llama.cpp fit the context to memory. */
  contextLength: number | 'auto';
  gpuLayers: 'auto' | 'all' | number;
  fit: boolean;
  fitTargetMiB: number;
  flashAttention: 'auto' | 'on' | 'off';
  cacheTypeK: KvCacheType;
  cacheTypeV: KvCacheType;
  /** Number of layers whose MoE expert weights stay on CPU; 'all' keeps every expert on CPU. */
  moeCpuLayers: number | 'all';
  threads: number | null;
  batchSize: number | null;
  ubatchSize: number | null;
  loadMode: LoadMode;
  /** Keep a model's large n-gram table in RAM (`--lazy-mode off`) instead of reading its rows from disk as needed. */
  keepNgramTableInRam: boolean;
  kvOffload: boolean;
  parallel: number | null;
  ropeScaling: 'default' | 'none' | 'linear' | 'yarn';
  seed: number | null;
  useMmproj: boolean;
  mmprojOffload: boolean;
  draftModelPath: string | null;
  /** Use the model's own multi-token prediction layers for speculative decoding when it has them: the same replies, faster. */
  mtp: boolean;
  /** Most tokens the drafter guesses per step (MTP or a draft model); null lets Cellar pick. */
  draftMax: number | null;
  reasoningBudget: number | null;
  chatTemplateFile: string | null;
  /** LoRA adapter GGUFs applied on top of the model (llama.cpp `--lora`), in order. */
  loras: LoraSetting[];
  extraArgs: string;
  /** Ollama keep_alive in minutes. */
  keepAliveMinutes: number;
}

export interface LoraSetting {
  path: string;
  /** How strongly the adapter applies: 1 as trained, 0 off, up to 2. */
  scale: number;
}

/** A LoRA adapter GGUF in the library (`general.type = adapter`), as offered for one model. */
export interface AdapterInfo {
  path: string;
  fileName: string;
  sizeBytes: number;
  /** `general.name`: usually the model it was trained on. */
  trainedOn?: string;
  rank?: number;
  alpha?: number;
}

export const DEFAULT_LOAD_CONFIG: LoadConfig = {
  contextLength: 16384,
  gpuLayers: 'auto',
  fit: true,
  fitTargetMiB: 1024,
  flashAttention: 'auto',
  cacheTypeK: 'f16',
  cacheTypeV: 'f16',
  moeCpuLayers: 0,
  threads: null,
  batchSize: null,
  ubatchSize: null,
  loadMode: 'mmap',
  keepNgramTableInRam: false,
  kvOffload: true,
  parallel: 1,
  ropeScaling: 'default',
  seed: null,
  useMmproj: true,
  mmprojOffload: true,
  draftModelPath: null,
  mtp: true,
  draftMax: null,
  reasoningBudget: null,
  chatTemplateFile: null,
  loras: [],
  extraArgs: '',
  keepAliveMinutes: 30,
};

export type ContextOverflowPolicy = 'stop' | 'truncate-middle' | 'rolling';

export interface InferenceParams {
  systemPrompt: string;
  temperature: number | null;
  topK: number | null;
  topP: number | null;
  minP: number | null;
  repeatPenalty: number | null;
  presencePenalty: number | null;
  frequencyPenalty: number | null;
  dryMultiplier: number | null;
  xtcProbability: number | null;
  xtcThreshold: number | null;
  maxTokens: number | null;
  stop: string[];
  seed: number | null;
  jsonSchema: string;
  contextOverflow: ContextOverflowPolicy;
}

export const DEFAULT_INFERENCE_PARAMS: InferenceParams = {
  systemPrompt: '',
  temperature: null,
  topK: null,
  topP: null,
  minP: null,
  repeatPenalty: null,
  presencePenalty: null,
  frequencyPenalty: null,
  dryMultiplier: null,
  xtcProbability: null,
  xtcThreshold: null,
  maxTokens: null,
  stop: [],
  seed: null,
  jsonSchema: '',
  contextOverflow: 'truncate-middle',
};

export interface ModelPreset {
  load: LoadConfig;
  inference: InferenceParams;
}

export interface GgufSummary {
  /** What the summary was read with; older cached summaries are read again (see GGUF_SUMMARY_VERSION). */
  version?: number;
  architecture: string;
  name?: string;
  sizeLabel?: string;
  fileType?: string;
  quantizedBy?: string;
  contextLength?: number;
  blockCount: number;
  embeddingLength?: number;
  headCount?: number;
  headCountKv?: number;
  /** Per-layer KV head counts when the model varies them (0 = recurrent/no attention). */
  headCountKvPerLayer?: number[];
  keyLength?: number;
  valueLength?: number;
  expertCount?: number;
  expertUsedCount?: number;
  slidingWindow?: number;
  fullAttentionInterval?: number;
  /** The sizes behind the state of linear-attention layers, in hybrid models. */
  recurrent?: { stateSize: number; innerSize: number; convKernel: number; groupCount: number };
  /** Multi-token prediction layers (nextn_predict_layers) the model carries for drafting its own next tokens. */
  mtpLayers?: number;
  vocabSize?: number;
  poolingType?: number;
  parameterCount?: number;
  hasChatTemplate: boolean;
  supportsTools: boolean;
  reasoningStyle: ReasoningStyle;
  /** The only `reasoning_effort` values the chat template takes, when it refuses others. */
  effortValues?: string[];
  /** The chat template has a `preserve_thinking` switch (Qwen 3.5 and 3.6). */
  preservesThinking?: boolean;
  /** A decision model (picks options for computer use, does not chat): the GGUF's `{arch}.decision.type`. */
  decisionType?: string;
  /** `general.base_model.0.repo_url` as an `org/name` Hugging Face id: the original model a quant was made from. */
  baseModelRepo?: string;
  /** Set when the file is a LoRA adapter rather than a model; the shape it needs comes from its tensors. */
  adapter?: {
    type: string;
    alpha?: number;
    rank?: number;
    /** Hidden size the adapter was trained for (input width of its attention/feed-forward `lora_a`). */
    embeddingLength?: number;
  };
  /** Byte totals derived from tensor infos. */
  tensorBytes: {
    total: number;
    nonLayer: number;
    outputLayer: number;
    perLayer: number[];
    expertsPerLayer: number[];
    /** `per_layer_token_embd.weight`, part of nonLayer: Qwen4's n-gram table, Gemma 3n's per-layer embeddings. */
    perLayerEmbd?: number;
  };
}

/** llama.cpp's `--lazy-mode auto` (its default) leaves a table larger than this on disk, whatever the load mode. */
export const LAZY_TENSOR_MIN_BYTES = 4 * 1024 ** 3;

export type FitLevel = 'full' | 'partial' | 'too-large' | 'unknown';

export interface MemoryEstimate {
  fit: FitLevel;
  totalLayers: number;
  gpuLayers: number;
  contextLength: number;
  weightsBytes: number;
  kvBytes: number;
  computeBytes: number;
  mmprojBytes: number;
  gpuBytes: number;
  cpuBytes: number;
  /** Weights read from disk as needed (a large n-gram table): in neither gpuBytes nor cpuBytes. */
  diskBytes: number;
  vramBudgetBytes: number;
  ramBudgetBytes: number;
}

export interface LoadProgressEvent {
  ref: ModelRef;
  stage: 'starting' | 'loading' | 'allocating' | 'ready' | 'error' | 'unloaded';
  message: string;
  progress?: number;
  offloadedLayers?: number;
  totalLayers?: number;
}

export interface LoadedModelInfo {
  ref: ModelRef;
  contextLength?: number;
  offloadedLayers?: number;
  totalLayers?: number;
  gpuBufferMiB?: number;
  cpuBufferMiB?: number;
  kvBufferMiB?: number;
  port?: number;
  startedAt: number;
  config?: LoadConfig;
  /** Replies streaming from it right now (llama.cpp only). */
  activeRequests?: number;
}

export interface ModelDetail {
  entry: ModelEntry;
  gguf?: GgufSummary;
  preset: ModelPreset;
  loaded?: LoadedModelInfo;
  shards?: string[];
  /** LoRA adapters in the library that fit this model (same architecture and shape). */
  adapters?: AdapterInfo[];
}

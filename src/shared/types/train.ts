/** M15 Train: LoRA fine-tuning of small models on this computer, set up on request. */

export type TrainRuntimeState = 'not-installed' | 'installing' | 'ready' | 'error';

export interface TrainRuntimeInfo {
  python: string;
  torch: string;
  unsloth: string;
  /** llama.cpp tag whose conversion scripts were fetched (matches the llama.cpp runtime). */
  llamaTag: string;
  installedAt: number;
}

export interface TrainStatus {
  state: TrainRuntimeState;
  runtime?: TrainRuntimeInfo;
  /** Bytes the training folder takes on disk (Python, PyTorch, caches, downloaded base weights). */
  sizeBytes?: number;
  /** Why training cannot be set up here (no NVIDIA GPU), when that is the case. */
  unsupported?: string;
  gpu?: string;
  /** While installing: what is happening, and recent output. */
  stage?: string;
  step?: number;
  steps?: number;
  log?: string[];
  error?: string;
}

export type TrainPreset = 'quick' | 'balanced' | 'careful';

export interface TrainRunRequest {
  name: string;
  /** Local llama.cpp model id (the GGUF the adapter is for). */
  modelId: string;
  /** JSONL file: one chat per line ({"messages":[…]} or {"prompt","response"}). */
  datasetPath: string;
  preset: TrainPreset;
  /** Mix in the base model's own answers to general prompts so it keeps its other skills. */
  keepSkills: boolean;
  /** Hugging Face repo with the trainable weights; empty lets Cellar find one. */
  trainRepo?: string;
  maxLength?: number;
}

export type TrainRunState = 'queued' | 'preparing' | 'downloading' | 'training' | 'converting' | 'done' | 'error' | 'cancelled';

export interface TrainLossPoint {
  step: number;
  loss?: number;
  evalLoss?: number;
}

export interface TrainRun {
  id: string;
  name: string;
  modelId: string;
  modelName: string;
  /** Original model repo (for the adapter's config) and the repo trained on. */
  baseRepo: string;
  trainRepo: string;
  datasetPath: string;
  examples: number;
  replayExamples: number;
  preset: TrainPreset;
  state: TrainRunState;
  message?: string;
  createdAt: number;
  startedAt?: number;
  /** When the first training step began (after downloading and loading), for the time left. */
  trainingStartedAt?: number;
  finishedAt?: number;
  step: number;
  steps: number;
  epoch?: number;
  peakGb?: number;
  losses: TrainLossPoint[];
  trainSeconds?: number;
  /** The finished adapter GGUF, in the models folder. */
  adapterPath?: string;
  adapterBytes?: number;
  error?: string;
}

export interface TrainDatasetCheck {
  examples: number;
  skipped: number;
  /** Rough token count of the longest example (characters / 3.5). */
  longestTokens: number;
  sample?: { user: string; assistant: string };
  problems: string[];
}

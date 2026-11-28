/** Image: pictures made and edited on this computer with stable-diffusion.cpp. */

export type ImageRuntimeVariant = 'cuda-12' | 'vulkan' | 'cpu';

export interface ImageRuntime {
  variant: ImageRuntimeVariant;
  tag: string;
  dir: string;
  cliPath: string;
}

/** A file the image model needs: the model itself, its text encoder, the encoder's vision part, the VAE. */
export type ImageFileRole = 'denoiser' | 'encoder' | 'vision' | 'vae';

export interface ImageModelFile {
  role: ImageFileRole;
  label: string;
  /** Where it is, when found. */
  path?: string;
  sizeBytes: number;
  /** What editing needs but generating does not. */
  editOnly?: boolean;
}

export interface ImageStatus {
  runtime: ImageRuntime | null;
  recommendedVariant: ImageRuntimeVariant;
  /** Image models found in the models folder. */
  denoisers: Array<{ path: string; name: string; sizeBytes: number }>;
  /** Text encoders found in the models folder (Qwen3-VL GGUFs, of any fine-tune). */
  encoders: Array<{ path: string; name: string; sizeBytes: number }>;
  /** The model in use (a path from `denoisers`). */
  model: string | null;
  /** The text encoder in use (a path from `encoders`). */
  encoder: string | null;
  files: ImageModelFile[];
  /** Generating works. */
  ready: boolean;
  /** Editing works (needs the vision part too). */
  canEdit: boolean;
}

export interface ImageDownloadProgress {
  id: string;
  stage: 'downloading' | 'extracting' | 'done' | 'error';
  receivedBytes: number;
  totalBytes: number;
  message?: string;
}

export type ImageAspect = '1:1' | '4:3' | '3:4' | '3:2' | '2:3' | '16:9' | '9:16';
export const IMAGE_ASPECTS: ImageAspect[] = ['1:1', '4:3', '3:4', '3:2', '2:3', '16:9', '9:16'];

export interface ImageSettings {
  aspect: ImageAspect;
  /** Pixels on the long side; the short side follows the aspect. */
  longSide: number;
  steps: number;
  cfg: number;
  /** null: a new random seed each time. */
  seed: number | null;
  variations: number;
  /** Decode on the CPU: slower; avoids a CUDA decoder bug in stable-diffusion.cpp builds before master-914 (white blocks on bright highlights). */
  cleanDecode: boolean;
  /** Transparent background (Qwen Image 2.1 decides from the prompt). */
  transparent: boolean;
}

export const DEFAULT_IMAGE_SETTINGS: ImageSettings = {
  aspect: '1:1',
  longSide: 1024,
  steps: 20,
  cfg: 1,
  seed: null,
  variations: 1,
  cleanDecode: false,
  transparent: false,
};

export interface ImageVersion {
  id: string;
  parentId: string | null;
  /** The picture, stored as a Cellar attachment (`cellar-attachment://image/<id>`). */
  attachmentId: string;
  prompt: string;
  mode: 'generate' | 'edit' | 'import';
  width: number;
  height: number;
  seed: number;
  steps: number;
  cfg: number;
  /** Reference attachments sent with it, in order after the edited picture. */
  refs: string[];
  /** Drawn marks were sent with the edit. */
  marked: boolean;
  durationMs: number;
  createdAt: number;
}

export interface ImageProject {
  id: string;
  title: string;
  /** Reference attachment ids, numbered in order (at most 10 go to the model with the picture being edited). */
  refs: string[];
  versions: ImageVersion[];
  currentId: string | null;
  settings: ImageSettings;
  createdAt: number;
  updatedAt: number;
}

export interface ImageProjectSummary {
  id: string;
  title: string;
  cover: string | null;
  versionCount: number;
  updatedAt: number;
}

export interface ImageGenerateRequest {
  projectId: string;
  prompt: string;
  /** Edit this version; omitted for a new picture. */
  baseVersionId?: string;
  /** The version with the user's marks drawn on it, as a PNG data URL at the picture's own size. */
  markedPng?: string;
  /** Reference pictures (attachment ids) for this request only; omitted: the project's references when it is queued. */
  refs?: string[];
  settings: ImageSettings;
}

export type ImageJobStage = 'queued' | 'freeing' | 'loading' | 'encoding' | 'sampling' | 'decoding' | 'done' | 'error' | 'cancelled';

export interface ImageJob {
  id: string;
  projectId: string;
  prompt: string;
  mode: 'generate' | 'edit';
  stage: ImageJobStage;
  step?: number;
  steps: number;
  /** Seconds per step, once known. */
  secondsPerStep?: number;
  message?: string;
  versionId?: string;
  startedAt: number;
  finishedAt?: number;
}

export interface ImageChangedEvent {
  projectId: string;
}

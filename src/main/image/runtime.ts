/**
 * Image's engine: an official leejet/stable-diffusion.cpp Windows build (sd-cli), and the model files
 * Qwen Image 2.1 needs — the model, its Qwen3-VL text encoder, the encoder's vision part (for edits) and the VAE.
 */
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import extractZip from 'extract-zip';
import type { ImageFileRole, ImageModelFile, ImageRuntime, ImageRuntimeVariant, ImageStatus } from '@shared/types/image';
import { downloadFile } from '../lib/download';
import { bus } from '../lib/events';
import { logger } from '../lib/log';
import { errorMessage, fetchWithTimeout, safeJsonParse, throttle } from '../lib/util';
import { settings } from '../services/settings';
import { detectHardware } from '../system/hardware';
import { paths } from '../system/paths';

const log = logger('image');
const CLI = process.platform === 'win32' ? 'sd-cli.exe' : 'sd-cli';

/** Windows x64 assets of a stable-diffusion.cpp release; CUDA also needs the separate cudart zip. */
const VARIANT_ASSETS: Record<ImageRuntimeVariant, RegExp[]> = {
  'cuda-12': [/^sd-.*-bin-win-cuda12-x64\.zip$/, /^cudart-sd-bin-win-cu12-x64\.zip$/],
  vulkan: [/^sd-.*-bin-win-vulkan-x64\.zip$/],
  cpu: [/^sd-.*-bin-win-cpu-x64\.zip$/],
};

interface ReleaseInfo {
  tag_name: string;
  assets: Array<{ name: string; browser_download_url: string; size: number }>;
}

const root = () => paths().sdcpp;
const recordFile = () => join(root(), 'runtime.json');

/** A file and where to get it when it is missing. */
interface KnownFile {
  role: ImageFileRole;
  label: string;
  repo: string;
  file: string;
  sizeBytes: number;
  /** Recognises the same file, or an equivalent one, already in the models folder. */
  match: RegExp;
  editOnly?: boolean;
}

export const IMAGE_FILES: KnownFile[] = [
  {
    role: 'denoiser',
    label: 'Qwen Image 2.1 (Q4_K_M)',
    repo: 'unsloth/Qwen-Image-2.1-GGUF',
    file: 'qwen-image-2.1-Q4_K_M.gguf',
    sizeBytes: 4_200_000_000,
    match: /qwen[-_ ]?image[-_ ]?2\.1(?!.*(vae|text[-_]?encoder)).*\.(gguf|safetensors)$/i,
  },
  {
    role: 'encoder',
    label: 'Text encoder (Qwen3-VL 8B)',
    repo: 'unsloth/Qwen3-VL-8B-Instruct-GGUF',
    file: 'Qwen3-VL-8B-Instruct-UD-Q4_K_XL.gguf',
    sizeBytes: 5_148_699_488,
    match: /^(?!.*mmproj).*qwen3[-_]?vl[-_]?8b.*\.gguf$/i,
  },
  {
    role: 'vision',
    label: 'Vision part of the encoder (for edits)',
    repo: 'unsloth/Qwen3-VL-8B-Instruct-GGUF',
    file: 'mmproj-F16.gguf',
    sizeBytes: 1_159_030_336,
    match: /mmproj.*\.gguf$/i,
    editOnly: true,
  },
  {
    role: 'vae',
    label: 'Image decoder (VAE)',
    repo: 'unsloth/Qwen-Image-2.1-FP8',
    file: 'vae/qwen_image_2.1_vae_bf16.safetensors',
    sizeBytes: 675_508_656,
    match: /qwen[-_]?image[-_]?2\.1[-_]?vae.*\.safetensors$/i,
  },
];

/** A GGUF or safetensors file that is an image model rather than a chat model (kept out of the chat model list). */
export function isImageModelFile(path: string): boolean {
  const name = basename(path);
  return IMAGE_FILES.some((f) => (f.role === 'denoiser' || f.role === 'vae') && f.match.test(name));
}

async function walk(dir: string, depth: number, out: string[]): Promise<void> {
  for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (depth > 0 && !entry.name.startsWith('.')) await walk(full, depth - 1, out);
    } else if (/\.(gguf|safetensors)$/i.test(entry.name)) out.push(full);
  }
}

async function modelFiles(): Promise<string[]> {
  const files: string[] = [];
  await walk(settings.get().modelsDir, 4, files);
  return files;
}

async function sizeOf(path: string): Promise<number> {
  return (await stat(path).catch(() => null))?.size ?? 0;
}

const progress = throttle((id: string, stage: 'downloading' | 'extracting' | 'done' | 'error', receivedBytes: number, totalBytes: number, message?: string) => {
  bus.emit('image:progress', { id, stage, receivedBytes, totalBytes, message });
}, 200);

const installing = new Set<string>();

class ImageRuntimeService {
  async runtime(): Promise<ImageRuntime | null> {
    const record = safeJsonParse<{ variant: ImageRuntimeVariant; tag: string } | null>(await readFile(recordFile(), 'utf8').catch(() => ''), null);
    if (!record) return null;
    const dir = join(root(), record.variant);
    const cliPath = join(dir, CLI);
    return existsSync(cliPath) ? { variant: record.variant, tag: record.tag, dir, cliPath } : null;
  }

  async recommendedVariant(): Promise<ImageRuntimeVariant> {
    const hw = await detectHardware();
    if (hw.gpus.some((g) => g.vendor === 'nvidia')) return 'cuda-12';
    if (hw.gpus.some((g) => g.vendor === 'amd' || g.vendor === 'intel')) return 'vulkan';
    return 'cpu';
  }

  /** The files in place: the chosen model, and for the other roles the first match in the models folder. */
  async files(): Promise<{ denoisers: ImageStatus['denoisers']; model: string | null; found: Partial<Record<ImageFileRole, string>> }> {
    const all = await modelFiles();
    const denoiserSpec = IMAGE_FILES.find((f) => f.role === 'denoiser')!;
    const denoisers = await Promise.all(
      all.filter((p) => denoiserSpec.match.test(basename(p))).map(async (path) => ({ path, name: basename(path).replace(/\.(gguf|safetensors)$/i, ''), sizeBytes: await sizeOf(path) })),
    );
    const chosen = settings.get().imageModel;
    const model = denoisers.find((d) => d.path === chosen)?.path ?? denoisers[0]?.path ?? null;
    const found: Partial<Record<ImageFileRole, string>> = {};
    if (model) found.denoiser = model;
    const encoder = all.find((p) => IMAGE_FILES[1].match.test(basename(p)));
    if (encoder) {
      found.encoder = encoder;
      // The vision part belongs next to its encoder.
      const vision = all.find((p) => dirname(p) === dirname(encoder) && IMAGE_FILES[2].match.test(basename(p)));
      if (vision) found.vision = vision;
    }
    const vae = all.find((p) => IMAGE_FILES[3].match.test(basename(p)));
    if (vae) found.vae = vae;
    return { denoisers, model, found };
  }

  async status(): Promise<ImageStatus> {
    const [runtime, recommendedVariant, { denoisers, model, found }] = await Promise.all([this.runtime(), this.recommendedVariant(), this.files()]);
    const files: ImageModelFile[] = await Promise.all(
      IMAGE_FILES.map(async (f) => ({
        role: f.role,
        label: f.role === 'denoiser' && found.denoiser ? basename(found.denoiser) : f.label,
        path: found[f.role],
        sizeBytes: found[f.role] ? await sizeOf(found[f.role]!) : f.sizeBytes,
        editOnly: f.editOnly,
      })),
    );
    const ready = !!runtime && !!found.denoiser && !!found.encoder && !!found.vae;
    return { runtime, recommendedVariant, denoisers, model, files, ready, canEdit: ready && !!found.vision };
  }

  /** The newest release that has every asset of this build. */
  private async latestRelease(variant: ImageRuntimeVariant): Promise<ReleaseInfo> {
    const res = await fetchWithTimeout('https://api.github.com/repos/leejet/stable-diffusion.cpp/releases?per_page=10', {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'Cellar' },
      timeoutMs: 15_000,
    });
    if (!res.ok) throw new Error(`GitHub API error ${res.status}`);
    const releases = (await res.json()) as ReleaseInfo[];
    const release = releases.find((r) => VARIANT_ASSETS[variant].every((re) => r.assets.some((a) => re.test(a.name))));
    if (!release) throw new Error('No recent stable-diffusion.cpp release has this Windows build.');
    return release;
  }

  /** The tag of a newer build of the installed variant, or null when it is current (or cannot be checked). */
  async checkUpdate(): Promise<string | null> {
    const installed = await this.runtime();
    if (!installed) return null;
    const latest = await this.latestRelease(installed.variant).catch((err) => {
      log.warn('could not check for a newer stable-diffusion.cpp', errorMessage(err));
      return null;
    });
    return latest && latest.tag_name !== installed.tag ? latest.tag_name : null;
  }

  async installRuntime(variant: ImageRuntimeVariant): Promise<ImageRuntime> {
    const key = `runtime:${variant}`;
    if (installing.has(key)) throw new Error('This build is already being installed.');
    installing.add(key);
    const target = join(root(), variant);
    // Unpack next to the working build and swap only when complete, so a failed update keeps it.
    const staging = `${target}.new`;
    try {
      const release = await this.latestRelease(variant);
      const assets = VARIANT_ASSETS[variant].map((re) => release.assets.find((a) => re.test(a.name))!);
      const total = assets.reduce((sum, a) => sum + a.size, 0);
      await rm(staging, { recursive: true, force: true });
      let done = 0;
      for (const asset of assets) {
        const zip = join(paths().tmp, asset.name);
        await downloadFile({ url: asset.browser_download_url, dest: zip, expectedSize: asset.size, onProgress: (r) => progress(key, 'downloading', done + r, total) });
        done += asset.size;
        progress(key, 'extracting', done, total);
        await extractZip(zip, { dir: staging });
        await rm(zip, { force: true });
      }
      if (!existsSync(join(staging, CLI))) throw new Error('The download did not contain sd-cli.');
      // Move the old build aside in one step: Windows refuses while a picture is being made (sd-cli.exe is
      // open), and then nothing has changed yet.
      const old = `${target}.old`;
      await rm(old, { recursive: true, force: true });
      if (existsSync(target)) {
        await rename(target, old).catch(() => {
          throw new Error('The engine is in use. Update once the picture is done.');
        });
      }
      await rename(staging, target);
      await rm(old, { recursive: true, force: true }).catch(() => undefined);
      const cliPath = join(target, CLI);
      await mkdir(root(), { recursive: true });
      await writeFile(recordFile(), JSON.stringify({ variant, tag: release.tag_name }), 'utf8');
      for (const other of Object.keys(VARIANT_ASSETS)) if (other !== variant) await rm(join(root(), other), { recursive: true, force: true }).catch(() => undefined);
      progress(key, 'done', total, total, release.tag_name);
      progress.flush();
      log.info('installed stable-diffusion.cpp', release.tag_name, variant);
      return { variant, tag: release.tag_name, dir: target, cliPath };
    } catch (err) {
      await rm(staging, { recursive: true, force: true }).catch(() => undefined);
      progress(key, 'error', 0, 0, errorMessage(err));
      progress.flush();
      throw err;
    } finally {
      installing.delete(key);
    }
  }

  /** Downloads a missing file into the models folder, under its Hugging Face publisher and repo like Model Hub does. */
  async download(role: ImageFileRole): Promise<void> {
    const spec = IMAGE_FILES.find((f) => f.role === role);
    if (!spec) throw new Error('Unknown file.');
    const key = `file:${role}`;
    if (installing.has(key)) throw new Error('This file is already downloading.');
    installing.add(key);
    try {
      const { found } = await this.files();
      // The vision part must sit next to the encoder it belongs to.
      const dir = role === 'vision' && found.encoder ? dirname(found.encoder) : join(settings.get().modelsDir, ...spec.repo.split('/'));
      const dest = join(dir, basename(spec.file));
      await downloadFile({
        url: `https://huggingface.co/${spec.repo}/resolve/main/${spec.file}`,
        dest,
        onProgress: (received, total) => progress(key, 'downloading', received, total || spec.sizeBytes),
      });
      progress(key, 'done', spec.sizeBytes, spec.sizeBytes);
      progress.flush();
    } catch (err) {
      progress(key, 'error', 0, 0, errorMessage(err));
      progress.flush();
      throw err;
    } finally {
      installing.delete(key);
    }
  }
}

export const imageRuntime = new ImageRuntimeService();

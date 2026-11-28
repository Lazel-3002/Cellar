/**
 * Training's own Python: a standalone uv (one exe) builds a venv with CUDA PyTorch and Unsloth under
 * ~/.cellar/runtimes/train, with uv's and Hugging Face's caches inside it, so Remove frees everything. Nothing is
 * downloaded until the user presses Set up. llama.cpp's LoRA converter comes from the same tag as the llama.cpp runtime.
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readdir, readFile, rm, stat, writeFile, mkdir, lstat } from 'node:fs/promises';
import { join } from 'node:path';
import extractZip from 'extract-zip';
import type { TrainRuntimeInfo, TrainStatus } from '@shared/types/train';
import { downloadFile } from '../lib/download';
import { bus } from '../lib/events';
import { logger } from '../lib/log';
import { errorMessage, fetchWithTimeout, safeJsonParse } from '../lib/util';
import { runtimes } from '../runtimes/llamacpp-runtimes';
import { detectHardware } from '../system/hardware';
import { paths } from '../system/paths';

const log = logger('train');

/** PyTorch's CUDA 12.8 wheels are the oldest with Blackwell (sm_120) kernels and run on every NVIDIA card since Turing. */
const TORCH_INDEX = 'https://download.pytorch.org/whl/cu128';
const PYTHON = '3.12';

export const trainRoot = () => join(paths().cellarHome, 'runtimes', 'train');
const uvExe = () => join(trainRoot(), 'bin', 'uv.exe');
export const venvPython = () => join(trainRoot(), 'venv', 'Scripts', 'python.exe');
const recordFile = () => join(trainRoot(), 'runtime.json');
export const converterDir = (tag: string) => join(trainRoot(), `llama.cpp-${tag}`);

/** Environment for every training process: caches inside the training folder, UTF-8 output. */
export function trainEnv(): NodeJS.ProcessEnv {
  const root = trainRoot();
  return {
    ...process.env,
    UV_CACHE_DIR: join(root, 'cache', 'uv'),
    UV_PYTHON_INSTALL_DIR: join(root, 'python'),
    HF_HOME: join(root, 'cache', 'huggingface'),
    HF_HUB_DISABLE_TELEMETRY: '1',
    PYTHONIOENCODING: 'utf-8',
    PYTHONUTF8: '1',
    // Unsloth phones home for statistics unless told not to.
    UNSLOTH_DISABLE_STATISTICS: '1',
  };
}

/** Runs a command, passing each output line on; resolves with the exit code. */
export function runLogged(cmd: string, args: string[], onLine: (line: string) => void, opts: { cwd?: string; env?: NodeJS.ProcessEnv } = {}): { done: Promise<number>; kill: () => void; pid?: number } {
  const child = spawn(cmd, args, { cwd: opts.cwd, env: opts.env ?? trainEnv(), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const split = () => {
    let partial = '';
    return (chunk: Buffer) => {
      const lines = (partial + chunk.toString('utf8')).split(/\r?\n|\r/);
      partial = lines.pop() ?? '';
      for (const line of lines) if (line.trim()) onLine(line);
    };
  };
  child.stdout?.on('data', split());
  child.stderr?.on('data', split());
  const done = new Promise<number>((resolve) => {
    child.on('error', (err) => {
      onLine(`failed to start ${cmd}: ${err.message}`);
      resolve(-1);
    });
    child.on('exit', (code) => resolve(code ?? -1));
  });
  // The trainer starts worker processes of its own; take the whole tree down.
  const kill = () => {
    if (child.pid && child.exitCode === null) spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
  };
  return { done, kill, pid: child.pid };
}

/**
 * Bytes on disk. uv hard-links the venv's files to its cache, so the same file appears twice; each one is counted
 * once (by inode), or a ~5 GB setup reads as ~10 GB.
 */
async function folderBytes(dir: string, seen = new Set<string>()): Promise<number> {
  let total = 0;
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const e of entries) {
    const full = join(dir, e.name);
    if (e.isSymbolicLink()) continue;
    if (e.isDirectory()) {
      total += await folderBytes(full, seen);
      continue;
    }
    const st = await stat(full, { bigint: true }).catch(() => null);
    if (!st) continue;
    if (st.nlink > 1n) {
      const key = `${st.dev}:${st.ino}`;
      if (seen.has(key)) continue;
      seen.add(key);
    }
    total += Number(st.size);
  }
  return total;
}

class TrainRuntime {
  private status: TrainStatus = { state: 'not-installed' };
  private installing: Promise<void> | null = null;
  private sizeCache: { at: number; bytes: number } | null = null;

  async info(): Promise<TrainRuntimeInfo | undefined> {
    if (!existsSync(recordFile()) || !existsSync(venvPython())) return undefined;
    return safeJsonParse<TrainRuntimeInfo | undefined>(await readFile(recordFile(), 'utf8').catch(() => ''), undefined);
  }

  async getStatus(): Promise<TrainStatus> {
    const hw = await detectHardware();
    const nvidia = hw.gpus.find((g) => g.vendor === 'nvidia');
    const unsupported = nvidia ? undefined : 'Training needs an NVIDIA graphics card (CUDA). On the processor it would take days for even a small model.';
    if (this.installing) return { ...this.status, gpu: nvidia?.name };
    const runtime = await this.info();
    if (runtime) {
      if (!this.sizeCache || Date.now() - this.sizeCache.at > 60_000) this.sizeCache = { at: Date.now(), bytes: await folderBytes(trainRoot()) };
      return { state: 'ready', runtime, sizeBytes: this.sizeCache.bytes, gpu: nvidia?.name, unsupported };
    }
    return { ...this.status, state: this.status.state === 'error' ? 'error' : 'not-installed', gpu: nvidia?.name, unsupported };
  }

  get ready(): boolean {
    return !this.installing && existsSync(venvPython()) && existsSync(recordFile());
  }

  private update(patch: Partial<TrainStatus>) {
    this.status = { ...this.status, ...patch };
    bus.emit('train:status', this.status);
  }

  private line(text: string) {
    const log = [...(this.status.log ?? []), text.slice(0, 400)].slice(-40);
    this.update({ log });
  }

  install(): Promise<void> {
    if (this.installing) return this.installing;
    this.installing = this.doInstall()
      .catch((err) => {
        log.error('training setup failed', err);
        this.update({ state: 'error', error: errorMessage(err), stage: undefined });
        throw err;
      })
      .finally(() => {
        this.installing = null;
        this.sizeCache = null;
        bus.emit('train:status', this.status);
      });
    return this.installing;
  }

  private async step(n: number, stage: string, cmd: string, args: string[]): Promise<void> {
    this.update({ stage, step: n });
    this.line(`$ ${[cmd.split(/[\\/]/).pop(), ...args].join(' ')}`);
    const code = await runLogged(cmd, args, (l) => this.line(l)).done;
    if (code !== 0) throw new Error(`${stage} failed (exit code ${code}). The last lines of output are shown above.`);
  }

  private async doInstall(): Promise<void> {
    const steps = 6;
    this.status = { state: 'installing', stage: 'Checking this computer', step: 0, steps, log: [] };
    bus.emit('train:status', this.status);
    const hw = await detectHardware();
    if (!hw.gpus.some((g) => g.vendor === 'nvidia')) throw new Error('Training needs an NVIDIA graphics card.');
    const llama = await runtimes.active();
    if (!llama?.build) throw new Error('Install a llama.cpp runtime first (Settings → Engines & runtimes): training converts adapters with its scripts.');
    const tag = `b${llama.build}`;
    const root = trainRoot();
    await mkdir(join(root, 'bin'), { recursive: true });

    // 1. uv
    if (!existsSync(uvExe())) {
      this.update({ stage: 'Downloading uv (the Python installer)', step: 1 });
      const rel = (await (await fetchWithTimeout('https://api.github.com/repos/astral-sh/uv/releases/latest', { timeoutMs: 15_000, headers: { Accept: 'application/vnd.github+json' } })).json()) as {
        tag_name: string;
        assets: Array<{ name: string; browser_download_url: string; size: number }>;
      };
      const asset = rel.assets.find((a) => a.name === 'uv-x86_64-pc-windows-msvc.zip');
      if (!asset) throw new Error(`uv ${rel.tag_name} has no Windows build.`);
      const zip = join(root, 'bin', asset.name);
      await downloadFile({ url: asset.browser_download_url, dest: zip, expectedSize: asset.size });
      await extractZip(zip, { dir: join(root, 'bin') });
      await rm(zip, { force: true });
      this.line(`uv ${rel.tag_name}`);
    }

    // 2. Python + venv
    if (!existsSync(venvPython())) await this.step(2, `Installing Python ${PYTHON}`, uvExe(), ['venv', '--python', PYTHON, join(root, 'venv')]);

    // 3. PyTorch with CUDA (the big one, ~3 GB).
    const py = venvPython();
    await this.step(3, 'Downloading PyTorch with CUDA (about 3 GB)', uvExe(), ['pip', 'install', '--python', py, 'torch', '--index-url', TORCH_INDEX]);
    const torchVersion = await this.pythonOut(['-c', 'import torch; print(torch.__version__)']);

    // 4. Unsloth and the training libraries. PyPI's torch is CPU-only on Windows, so pin the one just installed.
    const constraints = join(root, 'constraints.txt');
    await writeFile(constraints, `torch==${torchVersion}\n`);
    await this.step(4, 'Installing Unsloth and the training libraries', uvExe(), [
      'pip', 'install', '--python', py, 'unsloth', '-c', constraints, '--extra-index-url', TORCH_INDEX, '--index-strategy', 'unsafe-best-match',
    ]);

    // 5. llama.cpp's converter for this runtime's tag.
    if (!existsSync(join(converterDir(tag), 'convert_lora_to_gguf.py'))) {
      this.update({ stage: `Downloading llama.cpp ${tag}'s adapter converter`, step: 5 });
      const tarball = join(root, `llama.cpp-${tag}.tar.gz`);
      await downloadFile({ url: `https://codeload.github.com/ggml-org/llama.cpp/tar.gz/refs/tags/${tag}`, dest: tarball });
      const out = join(root, 'extract');
      await rm(out, { recursive: true, force: true });
      await mkdir(out, { recursive: true });
      // Windows' own bsdtar; its patterns are globs where * also matches '/'.
      const tar = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe');
      const code = await runLogged(tar, ['-xzf', tarball, '-C', out, '*/convert_lora_to_gguf.py', '*/convert_hf_to_gguf.py', '*/gguf-py/*', '*/conversion/*'], (l) => this.line(l)).done;
      if (code !== 0) throw new Error(`Unpacking llama.cpp ${tag} failed (exit code ${code}).`);
      const [top] = await readdir(out);
      if (!top) throw new Error(`llama.cpp ${tag} unpacked to nothing.`);
      await rm(converterDir(tag), { recursive: true, force: true });
      const { rename } = await import('node:fs/promises');
      await rename(join(out, top), converterDir(tag));
      await rm(out, { recursive: true, force: true });
      await rm(tarball, { force: true });
    }

    // 6. Check it all works on this GPU.
    this.update({ stage: 'Checking PyTorch can use the graphics card', step: 6 });
    const check = await this.pythonOut([
      '-c',
      'import json, torch, importlib.metadata as m, platform; assert torch.cuda.is_available(), "PyTorch cannot see the graphics card"; ' +
        'print(json.dumps({"python": platform.python_version(), "torch": torch.__version__, "unsloth": m.version("unsloth"), "gpu": torch.cuda.get_device_name(0)}))',
    ]);
    const versions = safeJsonParse<{ python: string; torch: string; unsloth: string; gpu: string }>(check.split('\n').pop() ?? '', { python: '?', torch: '?', unsloth: '?', gpu: '?' });
    this.line(`ready: Python ${versions.python}, torch ${versions.torch}, Unsloth ${versions.unsloth}, ${versions.gpu}`);
    // Drop what uv downloaded but the venv does not use; the venv's own files are hard links and stay.
    await runLogged(uvExe(), ['cache', 'prune'], (l) => this.line(l)).done;
    const record: TrainRuntimeInfo = { python: versions.python, torch: versions.torch, unsloth: versions.unsloth, llamaTag: tag, installedAt: Date.now() };
    await writeFile(recordFile(), JSON.stringify(record, null, 2));
    this.update({ state: 'ready', runtime: record, stage: undefined, step: steps, error: undefined });
  }

  /** The converter for the active llama.cpp runtime, fetching it when the runtime was updated since setup. */
  async converter(): Promise<string> {
    const llama = await runtimes.active();
    const info = await this.info();
    const tag = llama?.build ? `b${llama.build}` : info?.llamaTag;
    if (tag && existsSync(join(converterDir(tag), 'convert_lora_to_gguf.py'))) return join(converterDir(tag), 'convert_lora_to_gguf.py');
    if (info && existsSync(join(converterDir(info.llamaTag), 'convert_lora_to_gguf.py'))) return join(converterDir(info.llamaTag), 'convert_lora_to_gguf.py');
    throw new Error('The adapter converter is missing. Remove training and set it up again.');
  }

  private async pythonOut(args: string[]): Promise<string> {
    const lines: string[] = [];
    const code = await runLogged(venvPython(), args, (l) => lines.push(l)).done;
    if (code !== 0) throw new Error(lines.slice(-6).join('\n') || `python exited with ${code}`);
    return lines.filter((l) => !/warning|warn\(|^\s/i.test(l)).pop()?.trim() ?? '';
  }

  async remove(busy: boolean): Promise<void> {
    if (this.installing) throw new Error('Training is being set up; wait for it to finish first.');
    if (busy) throw new Error('A training run is in progress. Stop it first.');
    const root = trainRoot();
    // The folder holds no links, but never follow one if something put it there.
    if ((await lstat(root).catch(() => null))?.isSymbolicLink()) throw new Error(`${root} is a link; remove it by hand.`);
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
    this.status = { state: 'not-installed' };
    this.sizeCache = null;
    bus.emit('train:status', this.status);
  }
}

export const trainRuntime = new TrainRuntime();

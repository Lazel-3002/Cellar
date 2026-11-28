/**
 * Saved conversation contexts on disk. llama-server writes a slot's KV cache to a file (`--slot-save-path`);
 * this keeps one file per conversation and model, with a small `.json` beside it that says what it is, and
 * deletes old or surplus ones. Plain files, nothing here talks to llama-server.
 */
import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export interface KvMeta {
  /** The conversation. */
  key: string;
  modelId: string;
  /** Hash of everything that must match for the file to be usable (model file, context size, cache types, …). */
  fingerprint: string;
  tokens: number;
  savedAt: number;
  lastUsedAt: number;
  pinned: boolean;
  restoredMs?: number;
}

export interface KvFile extends KvMeta {
  /** File name of the cache (what llama-server was asked to write). */
  name: string;
  bytes: number;
}

const DAY_MS = 86_400_000;
/** A cache file with no `.json` beside it is the leftover of a save that never finished, unless it is very recent. */
const ORPHAN_GRACE_MS = 10 * 60_000;

const safe = (text: string) => text.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 80);
const hash = (text: string, length: number) => createHash('sha1').update(text).digest('hex').slice(0, length);

/** The cache file's name for one conversation, model and fingerprint. */
export function kvFileName(key: string, modelId: string, fingerprint: string): string {
  return `${safe(key)}__${hash(modelId, 10)}__${fingerprint.slice(0, 12)}.bin`;
}

export class KvStore {
  constructor(readonly dir: string) {}

  async ensureDir(): Promise<void> {
    await mkdir(this.dir, { recursive: true });
  }

  private metaPath(name: string) {
    return join(this.dir, `${name.replace(/\.bin$/, '')}.json`);
  }

  private async readMeta(name: string): Promise<KvMeta | null> {
    try {
      const meta = JSON.parse(await readFile(this.metaPath(name), 'utf8')) as Partial<KvMeta>;
      if (typeof meta.key !== 'string' || typeof meta.modelId !== 'string' || typeof meta.fingerprint !== 'string') return null;
      return {
        key: meta.key,
        modelId: meta.modelId,
        fingerprint: meta.fingerprint,
        tokens: Number(meta.tokens) || 0,
        savedAt: Number(meta.savedAt) || 0,
        lastUsedAt: Number(meta.lastUsedAt) || Number(meta.savedAt) || 0,
        pinned: !!meta.pinned,
        ...(typeof meta.restoredMs === 'number' ? { restoredMs: meta.restoredMs } : {}),
      };
    } catch {
      return null;
    }
  }

  private async writeMeta(name: string, meta: KvMeta): Promise<void> {
    await this.ensureDir();
    const target = this.metaPath(name);
    const tmp = `${target}.tmp`;
    await writeFile(tmp, JSON.stringify(meta), 'utf8');
    await rename(tmp, target);
  }

  /** The saved file for this conversation, model and fingerprint, when it is there and complete. */
  async find(key: string, modelId: string, fingerprint: string): Promise<KvFile | null> {
    const name = kvFileName(key, modelId, fingerprint);
    const [meta, info] = await Promise.all([this.readMeta(name), stat(join(this.dir, name)).catch(() => null)]);
    if (!meta || !info?.isFile()) return null;
    return { ...meta, name, bytes: info.size };
  }

  /** Notes that llama-server has just written `name`. Keeps the pin when the file is saved again. */
  async recordSaved(input: { key: string; modelId: string; fingerprint: string; tokens: number; now?: number }): Promise<KvFile | null> {
    const name = kvFileName(input.key, input.modelId, input.fingerprint);
    const info = await stat(join(this.dir, name)).catch(() => null);
    if (!info?.isFile()) return null;
    const now = input.now ?? Date.now();
    const previous = await this.readMeta(name);
    const meta: KvMeta = {
      key: input.key,
      modelId: input.modelId,
      fingerprint: input.fingerprint,
      tokens: input.tokens,
      savedAt: now,
      lastUsedAt: now,
      pinned: previous?.pinned ?? false,
    };
    await this.writeMeta(name, meta);
    return { ...meta, name, bytes: info.size };
  }

  /** Notes that a file was restored (so the days rule counts from now), and how long that took. */
  async recordRestored(file: KvFile, restoredMs: number, now = Date.now()): Promise<void> {
    const { name, bytes: _bytes, ...meta } = file;
    await this.writeMeta(name, { ...meta, lastUsedAt: now, restoredMs });
  }

  async list(): Promise<KvFile[]> {
    const names = await readdir(this.dir).catch(() => [] as string[]);
    const out: KvFile[] = [];
    for (const file of names) {
      if (!file.endsWith('.bin')) continue;
      const [meta, info] = await Promise.all([this.readMeta(file), stat(join(this.dir, file)).catch(() => null)]);
      if (meta && info?.isFile()) out.push({ ...meta, name: file, bytes: info.size });
    }
    return out.sort((a, b) => b.lastUsedAt - a.lastUsedAt);
  }

  async totalBytes(): Promise<number> {
    const names = await readdir(this.dir).catch(() => [] as string[]);
    let total = 0;
    for (const file of names) {
      if (file.endsWith('.bin')) total += (await stat(join(this.dir, file)).catch(() => null))?.size ?? 0;
    }
    return total;
  }

  private async removeNamed(name: string): Promise<number> {
    const info = await stat(join(this.dir, name)).catch(() => null);
    await rm(join(this.dir, name), { force: true });
    await rm(this.metaPath(name), { force: true });
    return info?.size ?? 0;
  }

  /** Deletes one saved file (by name). Returns the bytes freed. */
  async remove(name: string): Promise<number> {
    return this.removeNamed(name);
  }

  /** Deletes every saved file of the given conversations (all models). Returns the bytes freed. */
  async removeConversations(keys: string[]): Promise<number> {
    const wanted = new Set(keys);
    let freed = 0;
    for (const file of await this.list()) if (wanted.has(file.key)) freed += await this.removeNamed(file.name);
    return freed;
  }

  async removeAll(): Promise<number> {
    let freed = 0;
    const names = await readdir(this.dir).catch(() => [] as string[]);
    for (const file of names) {
      if (!file.endsWith('.bin') && !file.endsWith('.json') && !file.endsWith('.tmp')) continue;
      const info = file.endsWith('.bin') ? await stat(join(this.dir, file)).catch(() => null) : null;
      await rm(join(this.dir, file), { force: true });
      freed += info?.size ?? 0;
    }
    return freed;
  }

  /** Pins or unpins every saved file of a conversation. Returns how many files changed. */
  async setPinned(key: string, pinned: boolean): Promise<number> {
    let changed = 0;
    for (const file of await this.list()) {
      if (file.key !== key || file.pinned === pinned) continue;
      const { name, bytes: _bytes, ...meta } = file;
      await this.writeMeta(name, { ...meta, pinned });
      changed++;
    }
    return changed;
  }

  /**
   * The rules that keep the folder small: files unused for more than `maxAgeDays` go (0 keeps them forever), then the
   * least recently used ones until the folder fits `maxBytes` (0 = no limit). Pinned files are never deleted by either
   * rule, and leftovers of unfinished saves (a cache file with no `.json`, or the other way round) are always removed.
   */
  async cleanup(options: { maxAgeDays: number; maxBytes: number; now?: number }): Promise<{ removed: number; freedBytes: number }> {
    const now = options.now ?? Date.now();
    let removed = 0;
    let freedBytes = 0;
    const drop = async (name: string) => {
      freedBytes += await this.removeNamed(name);
      removed++;
    };

    const names = await readdir(this.dir).catch(() => [] as string[]);
    for (const file of names) {
      const path = join(this.dir, file);
      if (file.endsWith('.bin')) {
        if (await this.readMeta(file)) continue;
        const info = await stat(path).catch(() => null);
        if (info && now - info.mtimeMs > ORPHAN_GRACE_MS) await drop(file);
      } else if (file.endsWith('.json') && !(await stat(path.replace(/\.json$/, '.bin')).catch(() => null))) {
        await rm(path, { force: true });
      } else if (file.endsWith('.tmp')) {
        const info = await stat(path).catch(() => null);
        if (info && now - info.mtimeMs > ORPHAN_GRACE_MS) await rm(path, { force: true });
      }
    }

    let files = await this.list();
    if (options.maxAgeDays > 0) {
      for (const file of files) if (!file.pinned && now - file.lastUsedAt > options.maxAgeDays * DAY_MS) await drop(file.name);
      files = await this.list();
    }
    if (options.maxBytes > 0) {
      let total = files.reduce((sum, f) => sum + f.bytes, 0);
      for (const file of [...files].sort((a, b) => a.lastUsedAt - b.lastUsedAt)) {
        if (total <= options.maxBytes) break;
        if (file.pinned) continue;
        await drop(file.name);
        total -= file.bytes;
      }
    }
    return { removed, freedBytes };
  }
}

import { createHash, type Hash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, rename, rm, stat } from 'node:fs/promises';
import { dirname } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as NodeWebReadableStream } from 'node:stream/web';
import { DEFAULT_CHUNK_SIZE, downloadParallel, RangeUnsupportedError, readState, removeState, statePath, type ParallelTuning } from './download-parallel';

export interface DownloadOptions {
  url: string;
  dest: string;
  headers?: Record<string, string>;
  signal?: AbortSignal;
  expectedSha256?: string;
  expectedSize?: number;
  /** Called with (receivedBytes, totalBytes). Total is 0 when unknown. */
  onProgress?: (received: number, total: number) => void;
  /** Split a large file across this many connections. Needs `expectedSize` and Range support. */
  connections?: number;
  tuning?: ParallelTuning;
  /** Called when a file fetched in pieces is read back to check its SHA-256. */
  onVerify?: () => void;
}

/** Deletes what an unfinished download of `dest` left behind. */
export async function removePartial(dest: string): Promise<void> {
  await rm(`${dest}.part`, { force: true });
  await removeState(`${dest}.part`);
}

export class ChecksumError extends Error {
  constructor(file: string) {
    super(`Checksum mismatch for ${file}; the partial download was removed.`);
    this.name = 'ChecksumError';
  }
}

async function fileSize(path: string): Promise<number> {
  try {
    return (await stat(path)).size;
  } catch {
    return 0;
  }
}

async function hashExisting(path: string, hash: Hash, signal?: AbortSignal): Promise<void> {
  await pipeline(
    createReadStream(path),
    new Transform({
      transform(chunk: Buffer, _enc, cb) {
        hash.update(chunk);
        cb();
      },
    }),
    { signal },
  );
}

/**
 * Fetches a large file over several connections. Returns false when the single-stream path should
 * handle it instead: small files, one connection, or a server without Range support.
 */
async function fetchInPieces(opts: DownloadOptions, part: string): Promise<boolean> {
  const size = opts.expectedSize;
  const connections = opts.connections ?? 1;
  // A part file written in pieces cannot be resumed from its length: use its state, or start over.
  if (!size) {
    if (await fileSize(statePath(part))) await removePartial(opts.dest);
    return false;
  }
  let state = await readState(part, size);
  if (state === 'invalid' || (state && (await fileSize(part)) === 0)) {
    await removePartial(opts.dest);
    state = null;
  }

  const prefix = state ? 0 : await fileSize(part);
  if (!state && (connections < 2 || prefix > size || size - prefix <= (opts.tuning?.chunkSize ?? DEFAULT_CHUNK_SIZE))) return false;

  try {
    await downloadParallel(
      { ...opts.tuning, url: opts.url, part, size, connections, headers: opts.headers, signal: opts.signal, onProgress: opts.onProgress },
      state ?? (prefix > 0 ? [[0, prefix]] : []),
    );
  } catch (err) {
    // Fall back only while the part file is still a plain prefix. Once it has been written in pieces,
    // fail and keep it: an odd reply from a proxy should not cost what is already downloaded.
    if (!(err instanceof RangeUnsupportedError) || state) throw err;
    if (JSON.stringify(await readState(part, size)) !== JSON.stringify(prefix > 0 ? [[0, prefix]] : [])) throw err;
    await removeState(part);
    return false;
  }
  return true;
}

/**
 * Downloads a URL to disk via a `.part` file, resuming with HTTP Range when a partial file exists,
 * and verifying SHA-256 when an expected digest is supplied.
 */
export async function downloadFile(opts: DownloadOptions): Promise<{ bytes: number; sha256?: string }> {
  const part = `${opts.dest}.part`;
  await mkdir(dirname(opts.dest), { recursive: true });

  const done = await fileSize(opts.dest);
  if (done > 0 && opts.expectedSize && done === opts.expectedSize) {
    await removePartial(opts.dest);
    opts.onProgress?.(done, done);
    return { bytes: done };
  }

  const finish = async (bytes: number, digest: string | undefined) => {
    if (opts.expectedSha256 && digest && digest.toLowerCase() !== opts.expectedSha256.toLowerCase()) {
      await removePartial(opts.dest);
      throw new ChecksumError(opts.dest);
    }
    await rm(opts.dest, { force: true });
    await rename(part, opts.dest);
    await removeState(part);
    return { bytes, sha256: digest };
  };

  if (await fetchInPieces(opts, part)) {
    let digest: string | undefined;
    if (opts.expectedSha256) {
      opts.onVerify?.();
      const hash = createHash('sha256');
      await hashExisting(part, hash, opts.signal);
      digest = hash.digest('hex');
    }
    return finish(opts.expectedSize!, digest);
  }

  let start = await fileSize(part);
  if (opts.expectedSize && start > opts.expectedSize) {
    await rm(part, { force: true });
    start = 0;
  }
  const hash = opts.expectedSha256 ? createHash('sha256') : null;

  const request = async (from: number) =>
    fetch(opts.url, {
      headers: { ...opts.headers, ...(from > 0 ? { Range: `bytes=${from}-` } : {}) },
      signal: opts.signal,
      redirect: 'follow',
    });

  let res = await request(start);
  if (res.status === 416 && start > 0) {
    // The part file is already complete (or the server rejects the range): restart cleanly.
    await res.body?.cancel();
    if (opts.expectedSize && start === opts.expectedSize) {
      res = new Response(null, { status: 206 });
    } else {
      await rm(part, { force: true });
      start = 0;
      res = await request(0);
    }
  }
  if (!res.ok) {
    throw new Error(`Download failed (${res.status} ${res.statusText}) for ${opts.url}`);
  }
  if (start > 0 && res.status !== 206) {
    start = 0; // server ignored Range
  }
  if (hash && start > 0) await hashExisting(part, hash, opts.signal);

  const length = Number(res.headers.get('content-length') ?? '0');
  const total = opts.expectedSize ?? (length > 0 ? start + length : 0);
  let received = start;
  opts.onProgress?.(received, total);

  if (res.body) {
    const meter = new Transform({
      transform(chunk: Buffer, _enc, cb) {
        received += chunk.length;
        hash?.update(chunk);
        opts.onProgress?.(received, total);
        cb(null, chunk);
      },
    });
    await pipeline(
      Readable.fromWeb(res.body as unknown as NodeWebReadableStream<Uint8Array>),
      meter,
      createWriteStream(part, { flags: start > 0 ? 'a' : 'w' }),
      { signal: opts.signal },
    );
  }

  return finish(received, hash?.digest('hex'));
}

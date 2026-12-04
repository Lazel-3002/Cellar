/**
 * Downloads one file over several HTTP Range connections into a single `.part` file.
 *
 * Speed to a CDN varies widely from one connection to the next, so the point is less peak speed than
 * not being stuck with a bad one: work is handed out in small pieces, a connection far slower than
 * the others is dropped and reopened, and when no pieces are left an idle connection takes over half
 * of the largest unfinished one.
 *
 * Which bytes are on disk is kept in `<part>.json`. Once pieces are written out of order the size of
 * `.part` says nothing about progress, so that file is written before the first such write.
 */
import { open, readFile, rename, rm, writeFile, type FileHandle } from 'node:fs/promises';

export interface ParallelTuning {
  /** Largest piece one request asks for. */
  chunkSize?: number;
  /** An unfinished piece is only shared between two connections when both halves are at least this big. */
  minSplit?: number;
  /** How often connection speeds are compared and progress is saved. */
  tickMs?: number;
  /** A connection that delivers nothing for this long is reopened. */
  stallMs?: number;
  /** First retry delay after a failed request; doubles each time. */
  retryMs?: number;
}

export interface ParallelOptions extends ParallelTuning {
  url: string;
  part: string;
  size: number;
  connections: number;
  headers?: Record<string, string>;
  signal?: AbortSignal;
  onProgress?: (received: number, total: number) => void;
}

/** The server answered a Range request with the whole file. */
export class RangeUnsupportedError extends Error {
  constructor() {
    super('The server does not support partial downloads.');
    this.name = 'RangeUnsupportedError';
  }
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

type Span = [start: number, end: number];

export const DEFAULT_CHUNK_SIZE = 16 * 1024 * 1024;
const MAX_FAILURES = 6;
/** Below this share of the average connection speed, a connection is reopened. */
const SLOW_SHARE = 0.25;

export const statePath = (part: string): string => `${part}.json`;

/** Spans of `.part` that already hold data, or null when there is no usable state file. */
export async function readState(part: string, size: number): Promise<Span[] | 'invalid' | null> {
  let text: string;
  try {
    text = await readFile(statePath(part), 'utf8');
  } catch {
    return null;
  }
  try {
    const state = JSON.parse(text) as { size: number; done: Span[] };
    const ok = state.size === size && state.done.every(([s, e]) => Number.isInteger(s) && Number.isInteger(e) && s >= 0 && e > s && e <= size);
    return ok ? merge(state.done) : 'invalid';
  } catch {
    return 'invalid';
  }
}

function merge(spans: Span[]): Span[] {
  const out: Span[] = [];
  for (const [s, e] of [...spans].sort((a, b) => a[0] - b[0])) {
    const last = out[out.length - 1];
    if (last && s <= last[1]) last[1] = Math.max(last[1], e);
    else out.push([s, e]);
  }
  return out;
}

interface Piece {
  start: number;
  pos: number;
  end: number;
}

interface Connection {
  piece: Piece;
  control: AbortController;
  /** Bytes since the last speed check. */
  bytes: number;
  openedAt: number;
  lastDataAt: number;
  /** Set when it was dropped for being slow, which does not count as a failure. */
  dropped: boolean;
}

export async function downloadParallel(opts: ParallelOptions, done: Span[]): Promise<void> {
  const { part, size } = opts;
  const chunkSize = opts.chunkSize ?? DEFAULT_CHUNK_SIZE;
  const minSplit = opts.minSplit ?? 1024 * 1024;
  const tickMs = opts.tickMs ?? 5000;
  const stallMs = opts.stallMs ?? 20_000;
  const retryMs = opts.retryMs ?? 1000;

  const finished: Span[] = merge(done);
  const queue: Piece[] = [];
  let gapStart = 0;
  for (const [s, e] of [...finished, [size, size] as Span]) {
    for (let at = gapStart; at < s; at += chunkSize) queue.push({ start: at, pos: at, end: Math.min(at + chunkSize, s) });
    gapStart = e;
  }
  let received = finished.reduce((sum, [s, e]) => sum + e - s, 0);
  opts.onProgress?.(received, size);
  if (!queue.length) return;

  const active = new Set<Piece>();
  const connections = new Set<Connection>();
  const stop = new AbortController();
  const signal = opts.signal ? AbortSignal.any([opts.signal, stop.signal]) : stop.signal;

  const snapshot = () => {
    const written = [...active].filter((p) => p.pos > p.start).map((p): Span => [p.start, p.pos]);
    return JSON.stringify({ size, done: merge([...finished, ...written]) });
  };
  let saving: Promise<void> = Promise.resolve();
  const save = () => {
    saving = saving
      .catch(() => {})
      .then(async () => {
        const tmp = `${statePath(part)}.tmp`;
        const text = snapshot();
        await writeFile(tmp, text);
        // Windows refuses to replace a file that a scanner has open; write it in place then.
        await rename(tmp, statePath(part)).catch(() => writeFile(statePath(part), text));
      });
    return saving;
  };

  signal.throwIfAborted();
  await save();
  let handle: FileHandle;
  try {
    handle = await open(part, 'r+');
  } catch (err) {
    // Only a missing file may be created: 'w' would empty one that is merely locked.
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    handle = await open(part, 'w');
  }

  /** Where redirects ended up. Reused so that only one request goes through the redirecting server. */
  let direct: string | undefined;
  let announceReady = () => {};
  const ready = new Promise<void>((resolve) => (announceReady = resolve));

  const request = async (piece: Piece, abort: AbortSignal): Promise<Response> => {
    const url = direct ?? opts.url;
    // Credentials are for the original server only, never for the storage address it redirects to.
    const headers = new URL(url).origin === new URL(opts.url).origin ? opts.headers : undefined;
    const res = await fetch(url, { headers: { ...headers, Range: `bytes=${piece.pos}-${piece.end - 1}` }, signal: abort, redirect: 'follow' });
    const range = res.headers.get('content-range')?.match(/^bytes (\d+)-\d+\/(\d+|\*)$/);
    if (res.status === 206 && range && Number(range[1]) === piece.pos && (range[2] === '*' || Number(range[2]) === size)) {
      if (res.url) direct = res.url;
      return res;
    }
    await res.body?.cancel();
    if (res.status === 200) throw new RangeUnsupportedError();
    // A signed address that expired: go back through the original one.
    const expired = url !== opts.url && [401, 403, 410].includes(res.status);
    if (expired) direct = undefined;
    const status = expired || res.ok ? 0 : res.status;
    throw new HttpError(status, `Download failed (${res.status} ${res.statusText}) for ${opts.url}`);
  };

  const transfer = async (conn: Connection): Promise<void> => {
    const { piece } = conn;
    const res = await request(piece, AbortSignal.any([signal, conn.control.signal]));
    announceReady();
    const reader = res.body!.getReader();
    try {
      // `piece.end` can shrink while this runs, when another connection takes over the far half.
      while (piece.pos < piece.end) {
        const { value, done: ended } = await reader.read();
        if (ended) throw new Error('The connection closed early.');
        const length = Math.min(value.length, piece.end - piece.pos);
        for (let written = 0; written < length; ) {
          written += (await handle.write(value, written, length - written, piece.pos + written)).bytesWritten;
        }
        // Another connection may have taken over part of what was just written; count it only once.
        const counted = Math.max(0, Math.min(length, piece.end - piece.pos));
        piece.pos += counted;
        received += counted;
        conn.bytes += length;
        conn.lastDataAt = Date.now();
        opts.onProgress?.(received, size);
        signal.throwIfAborted();
      }
    } finally {
      await reader.cancel().catch(() => {});
    }
  };

  const fetchPiece = async (piece: Piece): Promise<void> => {
    let failures = 0;
    while (piece.pos < piece.end) {
      signal.throwIfAborted();
      const now = Date.now();
      const conn: Connection = { piece, control: new AbortController(), bytes: 0, openedAt: now, lastDataAt: now, dropped: false };
      const from = piece.pos;
      connections.add(conn);
      try {
        await transfer(conn);
      } catch (err) {
        if (signal.aborted || err instanceof RangeUnsupportedError) throw err;
        if (piece.pos > from) failures = 0;
        if (conn.dropped) continue;
        // Asking again will not change a refusal from the original server.
        if (err instanceof HttpError && [401, 403, 404].includes(err.status)) throw err;
        if (++failures >= MAX_FAILURES) throw err;
        await new Promise<void>((resolve) => {
          const wake = () => {
            clearTimeout(timer);
            signal.removeEventListener('abort', wake);
            resolve();
          };
          const timer = setTimeout(wake, retryMs * 2 ** (failures - 1));
          signal.addEventListener('abort', wake);
        });
      } finally {
        connections.delete(conn);
      }
    }
  };

  const nextPiece = (): Piece | undefined => {
    const queued = queue.shift();
    if (queued) return queued;
    let largest: Piece | undefined;
    for (const p of active) if (!largest || p.end - p.pos > largest.end - largest.pos) largest = p;
    if (!largest || largest.end - largest.pos < 2 * minSplit) return undefined;
    const middle = largest.pos + Math.floor((largest.end - largest.pos) / 2);
    const half = { start: middle, pos: middle, end: largest.end };
    largest.end = middle;
    return half;
  };

  const worker = async (): Promise<void> => {
    for (let piece = nextPiece(); piece; piece = nextPiece()) {
      active.add(piece);
      await fetchPiece(piece);
      finished.splice(0, finished.length, ...merge([...finished, [piece.start, piece.end]]));
      active.delete(piece);
      await save();
    }
  };

  let lastTick = Date.now();
  const watch = setInterval(() => {
    const now = Date.now();
    const elapsed = (now - lastTick) / 1000;
    // Only connections open for the whole interval can be compared fairly.
    const measured = [...connections].filter((c) => c.openedAt <= lastTick && !c.dropped);
    const average = measured.reduce((sum, c) => sum + c.bytes, 0) / (measured.length || 1);
    const slow = measured
      .filter((c) => c.bytes < average * SLOW_SHARE && (c.piece.end - c.piece.pos) * elapsed > c.bytes * 2)
      .sort((a, b) => a.bytes - b.bytes)
      .slice(0, 2);
    for (const c of slow) {
      c.dropped = true;
      c.control.abort();
    }
    // A stall does count as a failure, so that a dead server still ends in an error.
    for (const c of connections) if (now - c.lastDataAt >= stallMs) c.control.abort();
    for (const c of connections) c.bytes = 0;
    lastTick = now;
    void save().catch(() => {});
  }, tickMs);

  const workers: Promise<void>[] = [];
  const spawn = () => {
    const running = worker().catch((err: unknown) => {
      stop.abort(err);
      throw err;
    });
    running.catch(() => {});
    workers.push(running);
    return running;
  };

  try {
    // The first connection alone finds the final address and confirms Range support.
    const first = spawn();
    await Promise.race([ready, first]);
    for (let i = 1; i < opts.connections && !signal.aborted; i++) spawn();
    await Promise.allSettled(workers);
    // The first failure is the cause; the other workers only stopped because of it.
    signal.throwIfAborted();
  } catch (err) {
    stop.abort(err);
    await Promise.allSettled(workers);
    throw signal.reason ?? err;
  } finally {
    clearInterval(watch);
    // A failed save must not hide the download's own error.
    await save().catch(() => {});
    await handle.close();
  }
}

export async function removeState(part: string): Promise<void> {
  await rm(statePath(part), { force: true });
  await rm(`${statePath(part)}.tmp`, { force: true });
}

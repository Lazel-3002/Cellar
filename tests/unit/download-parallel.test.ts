import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ChecksumError, downloadFile, type DownloadOptions } from '../../src/main/lib/download';

const KB = 1024;
const payload = randomBytes(512 * KB);
const sha = createHash('sha256').update(payload).digest('hex');
const tuning = { chunkSize: 64 * KB, minSplit: 8 * KB, tickMs: 100, stallMs: 2000, retryMs: 10 };

interface Seen {
  path: string;
  start: number;
  end: number;
  auth?: string;
}

let server: Server;
let storage: Server;
let base = '';
let storageBase = '';
let seen: Seen[] = [];
let ignoreRange = false;
/** Decides how a request for [start, end) is answered; returns true when it has dealt with it. */
let hook: ((res: ServerResponse, start: number, end: number) => boolean) | null = null;
let dir = '';
let dest = '';

const headers = (start: number, end: number) => ({ 'Content-Length': end - start, 'Content-Range': `bytes ${start}-${end - 1}/${payload.length}` });

function serve(req: IncomingMessage, res: ServerResponse): void {
  const m = req.headers.range?.match(/bytes=(\d+)-(\d*)/);
  const start = m && !ignoreRange ? Number(m[1]) : 0;
  const end = m?.[2] && !ignoreRange ? Number(m[2]) + 1 : payload.length;
  seen.push({ path: req.url!, start, end, auth: req.headers.authorization });
  if (hook?.(res, start, end)) return;
  if (!m || ignoreRange) res.writeHead(200, { 'Content-Length': payload.length });
  else res.writeHead(206, headers(start, end));
  res.end(payload.subarray(start, end));
}

/** Sends one kilobyte every `every` ms, like a bad route to the CDN. */
function trickle(res: ServerResponse, start: number, end: number, every: number): void {
  res.writeHead(206, headers(start, end));
  let at = start;
  const timer = setInterval(() => {
    res.write(payload.subarray(at, Math.min(at + KB, end)));
    at += KB;
    if (at >= end) res.end();
  }, every);
  res.on('close', () => clearInterval(timer));
}

const listen = async (s: Server) => {
  await new Promise<void>((resolve) => s.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
};

beforeAll(async () => {
  storage = createServer(serve);
  server = createServer((req, res) => {
    if (req.url === '/redirect') {
      seen.push({ path: '/redirect', start: -1, end: -1, auth: req.headers.authorization });
      res.writeHead(302, { Location: `${storageBase}/signed` }).end();
    } else serve(req, res);
  });
  base = await listen(server);
  storageBase = await listen(storage);
});

afterAll(async () => {
  for (const s of [server, storage]) {
    s.closeAllConnections();
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }
});

beforeEach(async () => {
  seen = [];
  ignoreRange = false;
  hook = null;
  dir = await mkdtemp(join(tmpdir(), 'cellar-pdl-'));
  dest = join(dir, 'model.gguf');
});

afterEach(() => rm(dir, { recursive: true, force: true }));

const download = (extra: Partial<DownloadOptions> = {}) =>
  downloadFile({ url: `${base}/file`, dest, expectedSha256: sha, expectedSize: payload.length, connections: 4, tuning, ...extra });

const expectComplete = async () => {
  expect((await readFile(dest)).equals(payload)).toBe(true);
  expect(await readdir(dir)).toEqual(['model.gguf']);
};

describe('downloading over several connections', () => {
  it('fetches the file in pieces, checks it and leaves nothing behind', async () => {
    const progress: number[] = [];
    let verified = 0;
    const result = await download({ onProgress: (r) => progress.push(r), onVerify: () => verified++ });
    expect(result.sha256).toBe(sha);
    expect(seen.length).toBeGreaterThanOrEqual(8);
    expect(verified).toBe(1);
    expect(progress).toEqual([...progress].sort((a, b) => a - b));
    expect(progress.at(-1)).toBe(payload.length);
    await expectComplete();
  });

  it('keeps what a single-stream part file already holds', async () => {
    await writeFile(`${dest}.part`, payload.subarray(0, 100_000));
    const progress: number[] = [];
    await download({ onProgress: (r) => progress.push(r) });
    expect(progress[0]).toBe(100_000);
    expect(Math.min(...seen.map((s) => s.start))).toBe(100_000);
    await expectComplete();
  });

  it('fetches only the holes recorded in the state file', async () => {
    const holed = Buffer.alloc(payload.length);
    const done: [number, number][] = [[0, 64 * KB], [128 * KB, 400 * KB]];
    for (const [s, e] of done) payload.copy(holed, s, s, e);
    await writeFile(`${dest}.part`, holed);
    await writeFile(`${dest}.part.json`, JSON.stringify({ size: payload.length, done }));
    await download();
    for (const s of seen) for (const [from, to] of done) expect(s.end <= from || s.start >= to).toBe(true);
    await expectComplete();
  });

  it('starts over when the state file is unreadable', async () => {
    await writeFile(`${dest}.part`, Buffer.alloc(payload.length));
    await writeFile(`${dest}.part.json`, '{"size":');
    await download();
    await expectComplete();
  });

  it('can be stopped and resumed without fetching finished bytes again', async () => {
    const abort = new AbortController();
    hook = (res, start, end) => (trickle(res, start, end, 5), true);
    let received = 0;
    await expect(
      download({
        signal: abort.signal,
        onProgress: (r) => {
          received = r;
          if (r >= 20 * KB) abort.abort();
        },
      }),
    ).rejects.toThrow();
    const state = JSON.parse(await readFile(`${dest}.part.json`, 'utf8')) as { done: [number, number][] };
    const saved = state.done.reduce((sum, [s, e]) => sum + e - s, 0);
    expect(saved).toBeGreaterThanOrEqual(20 * KB);
    expect(saved).toBeGreaterThanOrEqual(received - 4 * KB);

    hook = null;
    const progress: number[] = [];
    await download({ onProgress: (r) => progress.push(r) });
    expect(progress[0]).toBe(saved);
    await expectComplete();
  });

  it('reopens a connection that is far slower than the others', async () => {
    let slowed = false;
    hook = (res, start, end) => {
      if (start !== 64 * KB || slowed) {
        // Fast, but spread out far enough that the speed check has something to compare with.
        res.writeHead(206, headers(start, end));
        let at = start;
        const timer = setInterval(() => {
          res.write(payload.subarray(at, Math.min(at + 4 * KB, end)));
          at += 4 * KB;
          if (at >= end) res.end();
        }, 20);
        res.on('close', () => clearInterval(timer));
      } else {
        slowed = true;
        trickle(res, start, end, 90);
      }
      return true;
    };
    const began = Date.now();
    // No splitting here, so that only the speed check can rescue the trickling piece.
    await download({ tuning: { ...tuning, minSplit: payload.length } });
    // The trickling request alone would need almost six seconds.
    expect(Date.now() - began).toBeLessThan(4000);
    expect(seen.filter((s) => s.start > 64 * KB && s.start < 128 * KB)).toHaveLength(1);
    await expectComplete();
  });

  it('takes over part of the last unfinished piece once nothing else is left', async () => {
    hook = (res, start, end) => (start === 0 && end === 64 * KB ? (trickle(res, start, end, 20), true) : false);
    // A speed check this far off never runs, so only sharing the piece can help.
    await download({ tuning: { ...tuning, tickMs: 60_000 } });
    expect(seen.some((s) => s.start > 0 && s.start < 64 * KB)).toBe(true);
    await expectComplete();
  });

  it('retries a request that fails', async () => {
    let failures = 0;
    hook = (res, start) => {
      if (start !== 128 * KB || failures >= 2) return false;
      failures++;
      res.writeHead(503).end();
      return true;
    };
    await download();
    expect(failures).toBe(2);
    await expectComplete();
  });

  it('gives up on a piece that keeps failing and keeps the rest for later', async () => {
    hook = (res, start) => (start === 128 * KB ? (res.writeHead(503).end(), true) : false);
    await expect(download()).rejects.toThrow('503');
    expect((await readdir(dir)).sort()).toEqual(['model.gguf.part', 'model.gguf.part.json']);
    hook = null;
    await download();
    await expectComplete();
  });

  it('sends credentials to the first server only, and asks it just once', async () => {
    await download({ url: `${base}/redirect`, headers: { Authorization: 'Bearer test' } });
    expect(seen.filter((s) => s.path === '/redirect')).toHaveLength(1);
    expect(seen.filter((s) => s.path === '/redirect')[0].auth).toBe('Bearer test');
    expect(seen.filter((s) => s.path === '/signed').every((s) => s.auth === undefined)).toBe(true);
    await expectComplete();
  });

  it('falls back to one stream when the server ignores Range', async () => {
    ignoreRange = true;
    await download();
    await expectComplete();
  });

  it('keeps a file written in pieces when a later reply ignores Range', async () => {
    await writeFile(`${dest}.part`, payload);
    await writeFile(`${dest}.part.json`, JSON.stringify({ size: payload.length, done: [[0, 128 * KB]] }));
    ignoreRange = true;
    await expect(download()).rejects.toThrow('partial downloads');
    expect((await readdir(dir)).sort()).toEqual(['model.gguf.part', 'model.gguf.part.json']);
  });

  it('removes everything on a checksum mismatch', async () => {
    await expect(download({ expectedSha256: '0'.repeat(64) })).rejects.toBeInstanceOf(ChecksumError);
    expect(await readdir(dir)).toEqual([]);
  });
});

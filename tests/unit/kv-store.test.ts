import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { kvFileName, KvStore } from '../../src/main/providers/llamacpp/kv-store';

const DAY = 86_400_000;
const NOW = 1_800_000_000_000;
let dir: string;
let store: KvStore;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'cellar-kv-'));
  store = new KvStore(dir);
});

afterEach(() => rm(dir, { recursive: true, force: true }));

/** What llama-server does on save (writes the file), followed by Cellar noting it. */
async function save(key: string, bytes: number, when: number, modelId = 'model-a', fingerprint = 'f'.repeat(40), tokens = 8000) {
  await writeFile(join(dir, kvFileName(key, modelId, fingerprint)), Buffer.alloc(bytes));
  return store.recordSaved({ key, modelId, fingerprint, tokens, now: when });
}

describe('kv store', () => {
  it('names a file by conversation, model and fingerprint, and finds it again only for the same three', async () => {
    const a = kvFileName('conv-1', 'model-a', 'a'.repeat(40));
    expect(a).toMatch(/^conv-1__[0-9a-f]{10}__a{12}\.bin$/);
    expect(a).not.toBe(kvFileName('conv-1', 'model-b', 'a'.repeat(40)));
    expect(a).not.toBe(kvFileName('conv-1', 'model-a', 'b'.repeat(40)));
    expect(kvFileName('../evil/..', 'm', 'a'.repeat(40))).not.toMatch(/[\\/]/);

    await save('conv-1', 100, NOW, 'model-a', 'a'.repeat(40));
    expect(await store.find('conv-1', 'model-a', 'a'.repeat(40))).toMatchObject({ key: 'conv-1', bytes: 100, tokens: 8000, pinned: false });
    expect(await store.find('conv-1', 'model-a', 'b'.repeat(40))).toBeNull();
    expect(await store.find('conv-2', 'model-a', 'a'.repeat(40))).toBeNull();
  });

  it('ignores a cache file whose save never completed (no notes beside it)', async () => {
    await writeFile(join(dir, kvFileName('conv-1', 'm', 'a'.repeat(40))), Buffer.alloc(10));
    expect(await store.find('conv-1', 'm', 'a'.repeat(40))).toBeNull();
    expect(await store.list()).toEqual([]);
  });

  it('keeps a pin when the same conversation is saved again, and lists the newest use first', async () => {
    await save('old', 10, NOW - 5 * DAY);
    await save('pinned', 10, NOW - 4 * DAY);
    expect(await store.setPinned('pinned', true)).toBe(1);
    await save('pinned', 20, NOW - 3 * DAY);
    const list = await store.list();
    expect(list.map((f) => f.key)).toEqual(['pinned', 'old']);
    expect(list[0]).toMatchObject({ pinned: true, bytes: 20 });
  });

  it('records a restore: the days rule counts from it, and how long it took is kept', async () => {
    const file = (await save('conv', 10, NOW - 6 * DAY))!;
    await store.recordRestored(file, 850, NOW);
    expect(await store.find('conv', 'model-a', 'f'.repeat(40))).toMatchObject({ lastUsedAt: NOW, restoredMs: 850, savedAt: NOW - 6 * DAY });
  });

  it('deletes by conversation and everything', async () => {
    await save('a', 100, NOW);
    await save('a', 50, NOW, 'model-b');
    await save('b', 10, NOW);
    expect(await store.removeConversations(['a'])).toBe(150);
    expect((await store.list()).map((f) => f.key)).toEqual(['b']);
    expect(await store.removeAll()).toBe(10);
    expect(await store.list()).toEqual([]);
    expect(await store.totalBytes()).toBe(0);
  });
});

describe('kv cleanup', () => {
  it('deletes what has not been used for more than the days, and keeps pinned ones', async () => {
    await save('stale', 100, NOW - 8 * DAY);
    await save('fresh', 100, NOW - 6 * DAY);
    await save('stale-pinned', 100, NOW - 30 * DAY);
    await store.setPinned('stale-pinned', true);
    const result = await store.cleanup({ maxAgeDays: 7, maxBytes: 0, now: NOW });
    expect(result).toEqual({ removed: 1, freedBytes: 100 });
    expect((await store.list()).map((f) => f.key).sort()).toEqual(['fresh', 'stale-pinned']);
  });

  it('keeps everything when the days are 0', async () => {
    await save('ancient', 100, NOW - 900 * DAY);
    expect(await store.cleanup({ maxAgeDays: 0, maxBytes: 0, now: NOW })).toEqual({ removed: 0, freedBytes: 0 });
  });

  it('drops the least recently used until the folder fits the size limit, never a pinned one', async () => {
    await save('oldest', 400, NOW - 3 * DAY);
    await save('pinned-old', 400, NOW - 4 * DAY);
    await store.setPinned('pinned-old', true);
    await save('middle', 400, NOW - 2 * DAY);
    await save('newest', 400, NOW - 1 * DAY);
    const result = await store.cleanup({ maxAgeDays: 0, maxBytes: 1000, now: NOW });
    expect(result.removed).toBe(2);
    expect((await store.list()).map((f) => f.key).sort()).toEqual(['newest', 'pinned-old']);
  });

  it('removes leftovers: old cache files with no notes, notes with no cache file, but not a save in progress', async () => {
    const orphan = join(dir, 'x__1__2.bin');
    await writeFile(orphan, Buffer.alloc(30));
    const now = Date.now();
    const long = (now - 3_600_000) / 1000;
    await utimes(orphan, long, long);
    const inProgress = join(dir, 'y__1__2.bin');
    await writeFile(inProgress, Buffer.alloc(5));
    const ready = join(dir, 'z__1__2.json');
    await writeFile(ready, JSON.stringify({ key: 'z', modelId: 'm', fingerprint: 'f', tokens: 1, savedAt: 1, lastUsedAt: 1, pinned: false }));
    const result = await store.cleanup({ maxAgeDays: 0, maxBytes: 0, now });
    expect(result.removed).toBe(1);
    expect(await stat(orphan).catch(() => null)).toBeNull();
    expect(await stat(ready).catch(() => null)).toBeNull();
    // Written a moment ago: inside the grace period, so it may be a save that is still going.
    expect(await stat(inProgress).catch(() => null)).not.toBeNull();
  });

  it('copes with a missing folder and a damaged notes file', async () => {
    const missing = new KvStore(join(dir, 'not-there'));
    expect(await missing.list()).toEqual([]);
    expect(await missing.cleanup({ maxAgeDays: 7, maxBytes: 1, now: NOW })).toEqual({ removed: 0, freedBytes: 0 });
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'bad__1__2.bin'), Buffer.alloc(3));
    await writeFile(join(dir, 'bad__1__2.json'), '{not json');
    expect(await store.list()).toEqual([]);
    expect(await readFile(join(dir, 'bad__1__2.json'), 'utf8')).toBe('{not json');
  });
});

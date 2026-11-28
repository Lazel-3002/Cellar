import { EventEmitter } from 'node:events';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_INFERENCE_PARAMS, DEFAULT_LOAD_CONFIG, type ModelEntry } from '../../src/shared/types/models';
import type { ChatRequest } from '../../src/main/providers/types';
import { kvFileName, KvStore } from '../../src/main/providers/llamacpp/kv-store';
import { buildServerArgs } from '../../src/main/providers/llamacpp/args';

const h = vi.hoisted(() => ({
  store: null as unknown as import('../../src/main/providers/llamacpp/kv-store').KvStore,
  cfg: { kvCacheSave: true, jitLoad: true, idleUnloadMinutes: 0, maxLoadedModels: 1, kvCacheDays: 7, kvCacheMaxGB: 5 } as Record<string, unknown>,
}));

vi.mock('../../src/main/services/settings', () => ({ settings: { get: () => h.cfg } }));
vi.mock('../../src/main/providers/llamacpp/kv', () => ({ kvStore: () => h.store, runKvCleanup: async () => undefined, removeKvForConversations: () => undefined }));

const { LlamaCppProvider } = await import('../../src/main/providers/llamacpp/engine');

/** A llama-server that only answers what the engine asks of it, and records the order of the calls. */
let server: Server;
let port = 0;
let dir: string;
const calls: string[] = [];
let usage = { prompt: 6000, completion: 100 };
let restoreStatus = 200;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'cellar-kv-engine-'));
  h.store = new KvStore(dir);
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      const body = chunks.length ? (JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>) : {};
      const url = new URL(req.url ?? '/', 'http://x');
      if (url.pathname === '/v1/chat/completions') {
        calls.push('chat');
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'hello' } }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: usage.prompt, completion_tokens: usage.completion } })}\n\n`);
        res.end('data: [DONE]\n\n');
      } else if (url.pathname === '/slots/0' && url.searchParams.get('action') === 'save') {
        calls.push(`save ${String(body.filename).split('__')[0]}`);
        await writeFile(join(dir, String(body.filename)), Buffer.alloc(2048));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id_slot: 0, filename: body.filename, n_saved: usage.prompt + usage.completion, n_written: 2048 }));
      } else if (url.pathname === '/slots/0' && url.searchParams.get('action') === 'restore') {
        calls.push(`restore ${String(body.filename).split('__')[0]}`);
        res.writeHead(restoreStatus, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(restoreStatus === 200 ? { id_slot: 0, filename: body.filename, n_restored: 6100, n_read: 2048 } : { error: { message: 'bad state' } }));
      } else {
        res.writeHead(404).end();
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
  await rm(dir, { recursive: true, force: true });
});

const FP = 'a'.repeat(40);
const entry = { ref: { providerId: 'llamacpp', modelId: 'm' }, reasoningStyle: 'none', capabilities: {} } as unknown as ModelEntry;

function fakeChild() {
  const child = new EventEmitter() as EventEmitter & { kill: () => void; pid?: number };
  child.kill = () => void child.emit('exit', 0);
  return child;
}

function loaded() {
  const provider = new LlamaCppProvider();
  const inst = {
    modelId: 'm',
    child: fakeChild(),
    port,
    apiKey: 'key',
    config: DEFAULT_LOAD_CONFIG,
    logs: [],
    info: {},
    state: 'ready' as const,
    ready: Promise.resolve(),
    startedAt: Date.now(),
    lastUsed: Date.now(),
    activeRequests: 0,
    exited: false,
    embedding: false,
    kv: { fingerprint: FP },
    kvSeed: null,
    slot: { owner: null as string | null, dirty: false, tokens: 0 },
  };
  (provider as unknown as { instances: Map<string, unknown> }).instances.set('m', inst);
  return { provider, inst };
}

async function ask(provider: InstanceType<typeof LlamaCppProvider>, cacheKey?: string) {
  const statuses: string[] = [];
  const request: ChatRequest = {
    entry,
    messages: [{ role: 'user', content: 'hi' }],
    params: DEFAULT_INFERENCE_PARAMS,
    thinking: 'off',
    load: { ...DEFAULT_LOAD_CONFIG, gpuLayers: 0 },
    signal: new AbortController().signal,
    onStatus: (m) => statuses.push(m),
    cacheKey,
  };
  const types: string[] = [];
  for await (const event of provider.chat(request)) types.push(event.type);
  return { types, statuses };
}

beforeEach(async () => {
  calls.length = 0;
  usage = { prompt: 6000, completion: 100 };
  restoreStatus = 200;
  h.cfg.kvCacheSave = true;
  await h.store.removeAll();
});

describe('saved conversation context in the llama.cpp engine', () => {
  it('starts llama-server with the folder its saved contexts go in', () => {
    const args = buildServerArgs({ modelPath: 'm.gguf', port: 1, alias: 'm', slotSavePath: 'C:\\kv' }, DEFAULT_LOAD_CONFIG);
    expect(args).toContain('--slot-save-path');
    expect(args[args.indexOf('--slot-save-path') + 1]).toBe('C:\\kv');
    expect(buildServerArgs({ modelPath: 'm.gguf', port: 1, alias: 'm', embedding: true, slotSavePath: 'C:\\kv' }, DEFAULT_LOAD_CONFIG)).not.toContain('--slot-save-path');
  });

  it('saves nothing while the same conversation keeps going (no write after every reply)', async () => {
    const { provider } = loaded();
    await ask(provider, 'conv-a');
    await ask(provider, 'conv-a');
    expect(calls).toEqual(['chat', 'chat']);
    await provider.dispose();
  });

  it('saves the conversation just before something else takes the slot, then loads it back when it returns', async () => {
    const { provider } = loaded();
    await ask(provider, 'conv-a');
    await ask(provider); // a title, a summary…: no key
    expect(calls).toEqual(['chat', 'save conv-a', 'chat']);
    const { statuses } = await ask(provider, 'conv-a');
    expect(calls.slice(3)).toEqual(['restore conv-a', 'chat']);
    expect(statuses).toContain('Restoring saved context…');
    const saved = await h.store.find('conv-a', 'm', FP);
    expect(saved).toMatchObject({ tokens: 6100, bytes: 2048 });
    expect(saved?.restoredMs).toBeTypeOf('number');
    await provider.dispose();
  });

  it('keeps each conversation apart when two take turns', async () => {
    const { provider } = loaded();
    await ask(provider, 'conv-a');
    await ask(provider, 'conv-b');
    await ask(provider, 'conv-a');
    expect(calls).toEqual(['chat', 'save conv-a', 'chat', 'save conv-b', 'restore conv-a', 'chat']);
    await provider.dispose();
  });

  it('saves before the model unloads, and a reloaded model restores it on the next message', async () => {
    const { provider } = loaded();
    await ask(provider, 'conv-a');
    await provider.unload(entry);
    expect(calls).toEqual(['chat', 'save conv-a']);
    // The model loads again (a new server), whose slot is empty.
    const next = loaded();
    await ask(next.provider, 'conv-a');
    expect(calls.slice(2)).toEqual(['restore conv-a', 'chat']);
    await provider.dispose();
    await next.provider.dispose();
  });

  it('saves when the app quits', async () => {
    const { provider } = loaded();
    await ask(provider, 'conv-a');
    await provider.dispose();
    expect(calls).toEqual(['chat', 'save conv-a']);
  });

  it('does not save conversations that are short enough to read again quickly', async () => {
    usage = { prompt: 300, completion: 50 };
    const { provider } = loaded();
    await ask(provider, 'conv-a');
    await provider.unload(entry);
    expect(calls).toEqual(['chat']);
    expect(await h.store.list()).toEqual([]);
    await provider.dispose();
  });

  it('does nothing when saving is off or a request has no key, and never restores for a request without one', async () => {
    h.cfg.kvCacheSave = false;
    const off = loaded();
    await ask(off.provider, 'conv-a');
    await off.provider.unload(entry);
    expect(calls).toEqual(['chat']);
    await off.provider.dispose();

    h.cfg.kvCacheSave = true;
    calls.length = 0;
    const keyless = loaded();
    await ask(keyless.provider);
    await keyless.provider.unload(entry);
    expect(calls).toEqual(['chat']);
    await keyless.provider.dispose();
  });

  it('deletes a saved file the server refuses and carries on with the request', async () => {
    const { provider } = loaded();
    await ask(provider, 'conv-a');
    await ask(provider);
    restoreStatus = 500;
    const { types } = await ask(provider, 'conv-a');
    expect(types).toContain('text');
    expect(await h.store.find('conv-a', 'm', FP)).toBeNull();
    await provider.dispose();
  });

  it('ignores a saved file made for different settings', async () => {
    const { provider, inst } = loaded();
    await ask(provider, 'conv-a');
    await ask(provider);
    expect(await h.store.find('conv-a', 'm', FP)).not.toBeNull();
    inst.kv = { fingerprint: 'b'.repeat(40) }; // the model was reloaded with another context size
    calls.length = 0;
    await ask(provider, 'conv-a');
    expect(calls).toEqual(['chat']);
    expect(kvFileName('conv-a', 'm', FP)).not.toBe(kvFileName('conv-a', 'm', 'b'.repeat(40)));
    await provider.dispose();
  });

  it('/kv save writes the conversation now when a model holds it', async () => {
    const { provider } = loaded();
    await provider.saveContext('conv-a');
    expect(calls).toEqual([]);
    await ask(provider, 'conv-a');
    await provider.saveContext('conv-a');
    expect(calls).toEqual(['chat', 'save conv-a']);
    await provider.dispose();
  });
});

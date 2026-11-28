import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, request as httpRequest, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { ModelEntry } from '../../src/shared/types/models';

process.env.CELLAR_HOME = join(tmpdir(), `cellar-api-home-${process.pid}`);

const { initPaths } = await import('../../src/main/system/paths');
const { closeDatabase, openDatabase } = await import('../../src/main/db/client');
const { settings } = await import('../../src/main/services/settings');
const { providers } = await import('../../src/main/providers/registry');
const { apiServer, apiModelName, buildCatalog, ollamaMessagesToOpenAI, ollamaSampling, resolveModel } = await import('../../src/main/api/local-server');

function entry(overrides: Partial<ModelEntry> = {}): ModelEntry {
  return {
    ref: { providerId: 'llamacpp', modelId: 'm1' },
    providerKind: 'llamacpp',
    providerName: 'llama.cpp',
    displayName: 'Qwen3-8B',
    architecture: 'qwen3',
    paramsLabel: '8B',
    quant: 'Q4_K_M',
    sizeBytes: 5_000_000_000,
    contextLength: 32768,
    capabilities: { vision: false, tools: true, reasoning: true, embedding: false },
    reasoningStyle: 'toggle',
    loaded: false,
    ...overrides,
  };
}

describe('model names', () => {
  const items = buildCatalog([
    entry(),
    entry({ ref: { providerId: 'llamacpp', modelId: 'm2' }, quant: 'Q8_0' }),
    entry({ ref: { providerId: 'llamacpp', modelId: 'm3' }, displayName: 'Gemma 3 4B', quant: undefined }),
    entry({ ref: { providerId: 'llamacpp', modelId: 'm4' }, displayName: 'unsloth/Qwen3-8B', quant: 'Q4_K_M' }),
  ]);

  it('names a model family:tag in lower case', () => {
    expect(apiModelName(entry())).toBe('qwen3-8b:q4_k_m');
    expect(items[2].name).toBe('gemma-3-4b:latest');
  });

  it('finds a model by exact name, any case, ":latest" left off, or the tag left off when unique', () => {
    expect(resolveModel(items, 'qwen3-8b:q8_0')?.entry.ref.modelId).toBe('m2');
    expect(resolveModel(items, 'QWEN3-8B:Q4_K_M')?.entry.ref.modelId).toBe('m1');
    expect(resolveModel(items, 'gemma-3-4b')?.entry.ref.modelId).toBe('m3');
    expect(resolveModel(items, 'm4')?.entry.ref.modelId).toBe('m4');
    expect(resolveModel(items, 'qwen3-8b')).toBeUndefined();
    expect(resolveModel(items, 'nope')).toBeUndefined();
  });

  it('falls back to the one loaded model when none is named', () => {
    expect(resolveModel(items, undefined)).toBeUndefined();
    const loaded = buildCatalog([entry({ loaded: true }), entry({ ref: { providerId: 'llamacpp', modelId: 'm2' }, quant: 'Q8_0' })]);
    expect(resolveModel(loaded, '')?.entry.ref.modelId).toBe('m1');
  });
});

describe('Ollama request translation', () => {
  it('turns tool call arguments into strings and pairs tool results with their calls', () => {
    const out = ollamaMessagesToOpenAI([
      { role: 'user', content: 'weather?' },
      { role: 'assistant', content: '', tool_calls: [{ function: { name: 'get_weather', arguments: { city: 'Izmir' } } }] },
      { role: 'tool', tool_name: 'get_weather', content: '21C' },
    ]) as Array<Record<string, unknown>>;
    const calls = out[1].tool_calls as Array<{ id: string; function: { arguments: string } }>;
    expect(calls[0].function.arguments).toBe('{"city":"Izmir"}');
    expect(out[2]).toMatchObject({ role: 'tool', tool_call_id: calls[0].id, content: '21C' });
  });

  it('sends images as data URLs', () => {
    const [msg] = ollamaMessagesToOpenAI([{ role: 'user', content: 'what is this', images: ['/9j/AAAA'] }]) as Array<{ content: Array<Record<string, unknown>> }>;
    expect(msg.content[0]).toEqual({ type: 'image_url', image_url: { url: 'data:image/jpeg;base64,/9j/AAAA' } });
    expect(msg.content[1]).toEqual({ type: 'text', text: 'what is this' });
  });

  it('maps options onto llama-server sampling fields', () => {
    expect(ollamaSampling({ options: { temperature: 0.2, top_k: 20, num_predict: 64, stop: '###', num_ctx: 8192 }, format: 'json' })).toEqual({
      temperature: 0.2,
      top_k: 20,
      max_tokens: 64,
      stop: ['###'],
      response_format: { type: 'json_object' },
    });
    expect(ollamaSampling({ options: { num_predict: -1 } })).toEqual({});
  });
});

describe('the server', () => {
  let upstream: Server;
  let root: string;
  const sent: Array<Record<string, unknown>> = [];
  let OLLAMA = 0;
  let LMSTUDIO = 0;
  const url = (port: number, path: string) => `http://127.0.0.1:${port}${path}`;
  const post = (path: string, body: unknown, port = OLLAMA, headers: Record<string, string> = {}) =>
    fetch(url(port, path), { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
  const lines = async (res: Response) =>
    (await res.text())
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l) as Record<string, any>);

  beforeAll(async () => {
    // Asks the OS for free ports, which also keeps clear of the ranges Windows reserves.
    const freePort = () =>
      new Promise<number>((resolve) => {
        const probe = createServer();
        probe.listen(0, '127.0.0.1', () => {
          const { port } = probe.address() as AddressInfo;
          probe.close(() => resolve(port));
        });
      });
    OLLAMA = await freePort();
    LMSTUDIO = await freePort();
    root = await mkdtemp(join(tmpdir(), 'cellar-api-'));
    initPaths(root, root);
    openDatabase(join(root, 'cellar.db'));

    // Stands in for llama-server: streams a thinking token, text, a tool call and usage.
    upstream = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<string, unknown>;
        sent.push({ path: req.url, auth: req.headers.authorization, ...body });
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        const send = (o: unknown) => res.write(`data: ${JSON.stringify(o)}\n\n`);
        send({ choices: [{ delta: { reasoning_content: 'hmm' } }] });
        send({ choices: [{ delta: { content: 'Hel' } }] });
        send({ choices: [{ delta: { content: 'lo' } }] });
        if (Array.isArray(body.tools)) send({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'get_weather', arguments: '{"city":"Iz' } }] } }] });
        if (Array.isArray(body.tools)) send({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'mir"}' } }] } }] });
        send({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 7, completion_tokens: 3 } });
        res.end('data: [DONE]\n\n');
      });
    });
    await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', () => r()));
    const port = (upstream.address() as AddressInfo).port;

    vi.spyOn(providers.llamacpp, 'listModels').mockResolvedValue([
      entry({ loaded: true }),
      entry({ ref: { providerId: 'llamacpp', modelId: 'emb' }, displayName: 'nomic-embed', quant: 'F16', capabilities: { vision: false, tools: false, reasoning: false, embedding: true }, reasoningStyle: 'none' }),
    ]);
    vi.spyOn(providers.llamacpp, 'lease').mockImplementation(async () => ({ baseUrl: `http://127.0.0.1:${port}`, apiKey: 'secret', modelId: 'm1', release: () => undefined }));
    vi.spyOn(providers.llamacpp, 'embed').mockResolvedValue([[0.1, 0.2]]);

    settings.update({ apiServer: true, apiServerOllamaPort: OLLAMA, apiServerLmStudioPort: LMSTUDIO });
    await apiServer.sync();
  });

  afterAll(async () => {
    settings.update({ apiServer: false });
    await apiServer.sync();
    await new Promise<void>((r) => upstream.close(() => r()));
    closeDatabase();
    await rm(root, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('listens on both ports and says so', () => {
    expect(apiServer.status()).toEqual({
      enabled: true,
      listeners: [
        { port: OLLAMA, state: 'listening', message: undefined },
        { port: LMSTUDIO, state: 'listening', message: undefined },
      ],
    });
  });

  it('answers the way Ollama does when apps probe for it', async () => {
    expect(await (await fetch(url(OLLAMA, '/'))).text()).toBe('Ollama is running');
    expect(((await (await fetch(url(OLLAMA, '/api/version'))).json()) as { version: string }).version).toMatch(/^\d+\.\d+\.\d+$/);
    const tags = (await (await fetch(url(OLLAMA, '/api/tags'))).json()) as { models: Array<{ name: string; details: Record<string, unknown> }> };
    expect(tags.models.map((m) => m.name)).toEqual(['qwen3-8b:q4_k_m', 'nomic-embed:f16']);
    expect(tags.models[0].details).toMatchObject({ format: 'gguf', family: 'qwen3', parameter_size: '8B', quantization_level: 'Q4_K_M' });
    const ps = (await (await fetch(url(OLLAMA, '/api/ps'))).json()) as { models: Array<{ name: string }> };
    expect(ps.models.map((m) => m.name)).toEqual(['qwen3-8b:q4_k_m']);
    const show = (await (await post('/api/show', { model: 'qwen3-8b' })).json()) as { capabilities: string[]; model_info: Record<string, unknown> };
    expect(show.capabilities).toEqual(['completion', 'tools', 'thinking']);
    expect(show.model_info['qwen3.context_length']).toBe(32768);
  });

  it('answers the way LM Studio does', async () => {
    const v0 = (await (await fetch(url(LMSTUDIO, '/api/v0/models'))).json()) as { data: Array<{ id: string; state: string; type: string }> };
    expect(v0.data.map((m) => [m.id, m.state, m.type])).toEqual([
      ['qwen3-8b:q4_k_m', 'loaded', 'llm'],
      ['nomic-embed:f16', 'not-loaded', 'embeddings'],
    ]);
    const v1 = (await (await fetch(url(LMSTUDIO, '/v1/models'))).json()) as { data: Array<{ id: string }> };
    expect(v1.data).toHaveLength(2);
    expect(((await (await fetch(url(LMSTUDIO, '/v1/models/qwen3-8b%3Aq4_k_m'))).json()) as { id: string }).id).toBe('qwen3-8b:q4_k_m');
    expect((await fetch(url(LMSTUDIO, '/v1/models/nope'))).status).toBe(404);
  });

  it('streams /api/chat as newline-delimited JSON, with thinking, text, tool calls and timings', async () => {
    const res = await post('/api/chat', {
      model: 'qwen3-8b',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [{ type: 'function', function: { name: 'get_weather', parameters: { type: 'object' } } }],
      think: true,
      options: { temperature: 0.1 },
    });
    expect(res.headers.get('content-type')).toBe('application/x-ndjson');
    const out = await lines(res);
    expect(out.filter((l) => l.message.thinking).map((l) => l.message.thinking)).toEqual(['hmm']);
    expect(out.map((l) => l.message.content).join('')).toBe('Hello');
    const toolLine = out.find((l) => l.message.tool_calls);
    expect(toolLine?.message.tool_calls[0].function).toMatchObject({ name: 'get_weather', arguments: { city: 'Izmir' } });
    const last = out[out.length - 1];
    expect(last).toMatchObject({ done: true, done_reason: 'stop', prompt_eval_count: 7, eval_count: 3 });
    expect(out.slice(0, -1).every((l) => l.done === false)).toBe(true);

    const request = sent[sent.length - 1];
    expect(request).toMatchObject({ path: '/v1/chat/completions', auth: 'Bearer secret', model: 'm1', temperature: 0.1, stream: true });
    expect(request.chat_template_kwargs).toEqual({ enable_thinking: true });
  });

  it('answers /api/chat and /api/generate in one piece when stream is false', async () => {
    const chat = (await (await post('/api/chat', { model: 'qwen3-8b', stream: false, messages: [{ role: 'user', content: 'hi' }] })).json()) as Record<string, any>;
    expect(chat).toMatchObject({ model: 'qwen3-8b:q4_k_m', done: true, message: { role: 'assistant', content: 'Hello', thinking: 'hmm' } });
    const gen = (await (await post('/api/generate', { model: 'qwen3-8b', stream: false, system: 'be brief', prompt: 'hi' })).json()) as Record<string, any>;
    expect(gen).toMatchObject({ response: 'Hello', done: true });
    expect(sent[sent.length - 1].messages).toEqual([
      { role: 'system', content: 'be brief' },
      { role: 'user', content: 'hi' },
    ]);
  });

  it('passes OpenAI requests through to llama-server under the loaded model name', async () => {
    const res = await post('/v1/chat/completions', { model: 'qwen3-8b:q4_k_m', stream: true, messages: [{ role: 'user', content: 'hi' }] }, LMSTUDIO);
    expect(res.headers.get('content-type')).toBe('text/event-stream');
    const text = await res.text();
    expect(text).toContain('"content":"Hel"');
    expect(text.trim().endsWith('data: [DONE]')).toBe(true);
    expect(sent[sent.length - 1]).toMatchObject({ model: 'm1', auth: 'Bearer secret' });
  });

  it('embeds with an embedding model and refuses to chat with one', async () => {
    const ollama = (await (await post('/api/embed', { model: 'nomic-embed', input: 'x' })).json()) as { embeddings: number[][] };
    expect(ollama.embeddings).toEqual([[0.1, 0.2]]);
    const openai = (await (await post('/v1/embeddings', { model: 'nomic-embed', input: ['x'] })).json()) as { data: Array<{ embedding: number[] }> };
    expect(openai.data[0].embedding).toEqual([0.1, 0.2]);
    expect((await post('/api/chat', { model: 'nomic-embed', messages: [] })).status).toBe(400);
    expect((await post('/v1/embeddings', { model: 'qwen3-8b', input: 'x' })).status).toBe(400);
  });

  it('reports a missing model the way Ollama does', async () => {
    const res = await post('/api/chat', { model: 'ghost', messages: [] });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "model 'ghost' not found" });
    expect((await post('/api/pull', { model: 'x' })).status).toBe(501);
  });

  it('refuses web pages and rebinding hosts, but lets desktop apps and other programs in', async () => {
    expect((await fetch(url(OLLAMA, '/api/tags'), { headers: { Origin: 'https://evil.example' } })).status).toBe(403);
    // fetch will not let a caller choose the Host header, so this one goes through node:http.
    const rebound = await new Promise<number>((resolve, reject) => {
      const req = httpRequest({ host: '127.0.0.1', port: OLLAMA, path: '/api/tags', headers: { Host: 'evil.example' } }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on('error', reject);
      req.end();
    });
    expect(rebound).toBe(403);
    const desktop = await fetch(url(OLLAMA, '/api/tags'), { headers: { Origin: 'tauri://localhost' } });
    expect(desktop.status).toBe(200);
    expect(desktop.headers.get('access-control-allow-origin')).toBe('tauri://localhost');
    const local = await fetch(url(OLLAMA, '/api/tags'), { method: 'OPTIONS', headers: { Origin: 'http://localhost:5173', 'Access-Control-Request-Method': 'POST' } });
    expect(local.status).toBe(204);
  });

  it('closes its ports when turned off', async () => {
    settings.update({ apiServer: false });
    await apiServer.sync();
    await expect(fetch(url(OLLAMA, '/'))).rejects.toThrow();
    expect(apiServer.status()).toEqual({ enabled: false, listeners: [] });
    settings.update({ apiServer: true });
    await apiServer.sync();
    expect((await fetch(url(OLLAMA, '/'))).status).toBe(200);
  });
});

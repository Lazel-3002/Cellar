/**
 * The local API server: lets other apps on this computer use the models Cellar has, by looking like
 * Ollama (port 11434) and LM Studio (port 1234) to anything that scans for them. Off by default.
 *
 * Only the built-in llama.cpp models are offered. Models that come from a running Ollama or LM Studio
 * are already visible to those apps, and offering them here would loop back into themselves.
 * Requests load a model on demand exactly as chat does, so the "models loaded at once" limit, the idle
 * unload timer and the Image GPU gate all still apply.
 */
import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ThinkingLevel } from '@shared/types/chat';
import type { ApiServerStatus } from '@shared/types/settings';
import type { ModelEntry } from '@shared/types/models';
import { bus } from '../lib/events';
import { logger } from '../lib/log';
import { errorMessage, isAbortError } from '../lib/util';
import { streamChatCompletion, thinkingBody } from '../providers/openai-compat';
import { providers } from '../providers/registry';
import { settings } from '../services/settings';

const log = logger('api-server');

const MAX_BODY_BYTES = 128 * 1024 * 1024;
/** Reported to clients that gate features on the Ollama version. */
const OLLAMA_VERSION = '0.12.6';

type Json = Record<string, unknown>;

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

// ---- model names ---------------------------------------------------------------------------------

interface Item {
  name: string;
  entry: ModelEntry;
}

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9._/-]+/g, '-').replace(/^-+|-+$/g, '');

/** "qwen3.6-35b-a3b:q4_k_m": the name apps show and send back, stable for as long as the file is. */
export function apiModelName(entry: Pick<ModelEntry, 'displayName' | 'quant'>): string {
  return `${slug(entry.displayName) || 'model'}:${slug(entry.quant ?? '') || 'latest'}`;
}

export function buildCatalog(entries: ModelEntry[]): Item[] {
  const seen = new Set<string>();
  return entries.map((entry) => {
    const base = apiModelName(entry);
    let name = base;
    for (let i = 2; seen.has(name); i++) name = `${base}-${i}`;
    seen.add(name);
    return { name, entry };
  });
}

async function catalog(): Promise<Item[]> {
  return buildCatalog(await providers.llamacpp.listModels());
}

/** Finds the model a request named: exact name, any case, ":latest" left off, the tag left off when that is unambiguous. */
export function resolveModel(items: Item[], requested: unknown): Item | undefined {
  const want = typeof requested === 'string' ? requested.trim() : '';
  if (!want) {
    const loaded = items.filter((i) => i.entry.loaded && !i.entry.capabilities.embedding);
    return loaded.length === 1 ? loaded[0] : undefined;
  }
  const lower = want.toLowerCase();
  const bare = (s: string) => s.replace(/:latest$/, '');
  const exact = items.find((i) => i.name === want) ?? items.find((i) => i.name.toLowerCase() === lower) ?? items.find((i) => i.entry.ref.modelId === want);
  if (exact) return exact;
  const sameBare = items.filter((i) => bare(i.name.toLowerCase()) === bare(lower));
  if (sameBare.length === 1) return sameBare[0];
  const sameFamily = items.filter((i) => i.name.toLowerCase().split(':')[0] === bare(lower));
  return sameFamily.length === 1 ? sameFamily[0] : undefined;
}

async function requireModel(requested: unknown): Promise<Item> {
  const items = await catalog();
  const item = resolveModel(items, requested);
  if (item) return item;
  const asked = typeof requested === 'string' && requested.trim() ? requested.trim() : '';
  throw new HttpError(404, asked ? `model '${asked}' not found` : 'no model named in the request, and not exactly one is loaded');
}

// ---- Ollama / LM Studio shapes ------------------------------------------------------------------

const digestOf = (entry: ModelEntry) => createHash('sha256').update(entry.ref.modelId).digest('hex');
const STARTED_AT = new Date().toISOString();

function ollamaDetails(entry: ModelEntry): Json {
  return {
    parent_model: '',
    format: 'gguf',
    family: entry.architecture ?? 'unknown',
    families: entry.architecture ? [entry.architecture] : null,
    parameter_size: entry.paramsLabel ?? '',
    quantization_level: entry.quant ?? '',
  };
}

function ollamaListing({ name, entry }: Item): Json {
  return { name, model: name, modified_at: STARTED_AT, size: entry.sizeBytes ?? 0, digest: digestOf(entry), details: ollamaDetails(entry) };
}

function capabilityList(entry: ModelEntry): string[] {
  if (entry.capabilities.embedding) return ['embedding'];
  return ['completion', ...(entry.capabilities.tools ? ['tools'] : []), ...(entry.capabilities.vision ? ['vision'] : []), ...(entry.capabilities.reasoning ? ['thinking'] : [])];
}

function ollamaShow({ entry }: Item): Json {
  const arch = entry.architecture ?? 'unknown';
  return {
    modelfile: '',
    parameters: '',
    template: '',
    license: '',
    details: ollamaDetails(entry),
    model_info: {
      'general.architecture': arch,
      ...(entry.contextLength ? { [`${arch}.context_length`]: entry.contextLength } : {}),
      'general.file_type': entry.quant ?? '',
    },
    capabilities: capabilityList(entry),
    modified_at: STARTED_AT,
  };
}

function lmStudioListing({ name, entry }: Item): Json {
  return {
    id: name,
    object: 'model',
    type: entry.capabilities.embedding ? 'embeddings' : entry.capabilities.vision ? 'vlm' : 'llm',
    publisher: entry.publisher ?? 'local',
    arch: entry.architecture ?? 'unknown',
    compatibility_type: 'gguf',
    quantization: entry.quant ?? '',
    state: entry.loaded ? 'loaded' : 'not-loaded',
    max_context_length: entry.contextLength ?? 4096,
    ...(entry.loaded && entry.loadedContextLength ? { loaded_context_length: entry.loadedContextLength } : {}),
    capabilities: entry.capabilities.tools ? ['tool_use'] : [],
  };
}

/** LM Studio's newer /api/v1/models shape, the one Cellar's own connection reads. */
function lmStudioV1Listing({ name, entry }: Item): Json {
  return {
    type: entry.capabilities.embedding ? 'embedding' : 'llm',
    publisher: entry.publisher ?? 'local',
    key: name,
    display_name: entry.displayName,
    architecture: entry.architecture ?? null,
    quantization: entry.quant ? { name: entry.quant, bits_per_weight: null } : null,
    size_bytes: entry.sizeBytes ?? 0,
    params_string: entry.paramsLabel ?? null,
    loaded_instances: entry.loaded ? [{ id: name, config: { context_length: entry.loadedContextLength ?? entry.contextLength ?? 4096 } }] : [],
    max_context_length: entry.contextLength ?? 4096,
    format: 'gguf',
    capabilities: { vision: entry.capabilities.vision, trained_for_tool_use: entry.capabilities.tools },
  };
}

const openAIListing = ({ name }: Item): Json => ({ id: name, object: 'model', created: Math.floor(Date.parse(STARTED_AT) / 1000), owned_by: 'cellar' });

// ---- request plumbing ---------------------------------------------------------------------------

const LOCAL_HOST = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;
/** Origins Ollama accepts by default: this computer's own pages and desktop-app webviews, never a website. */
const LOCAL_ORIGIN = /^(https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?|https?:\/\/[a-z0-9-]+\.localhost(:\d+)?|(app|file|tauri|vscode-webview|vscode-file):\/\/.*)$/i;

function corsHeaders(req: IncomingMessage): Record<string, string> {
  const origin = req.headers.origin;
  if (!origin) return {};
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': String(req.headers['access-control-request-headers'] ?? '*'),
    'Access-Control-Allow-Private-Network': 'true',
    'Access-Control-Max-Age': '600',
    Vary: 'Origin',
  };
}

async function readBody(req: IncomingMessage): Promise<Json> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    size += buf.length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, 'request body too large');
    chunks.push(buf);
  }
  if (!size) return {};
  try {
    const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Json;
  } catch {
    // falls through
  }
  throw new HttpError(400, 'invalid JSON body');
}

function sendJson(req: IncomingMessage, res: ServerResponse, status: number, body: unknown): void {
  if (res.headersSent) return;
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', ...corsHeaders(req) });
  res.end(JSON.stringify(body));
}

function sendText(req: IncomingMessage, res: ServerResponse, text: string): void {
  res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', ...corsHeaders(req) });
  res.end(text);
}

const isObject = (v: unknown): v is Json => !!v && typeof v === 'object' && !Array.isArray(v);
const asArray = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const asString = (v: unknown): string => (typeof v === 'string' ? v : '');
const asNumber = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);

// ---- Ollama request -> llama-server request ---------------------------------------------------------

function imageUrl(b64: string): string {
  if (b64.startsWith('data:')) return b64;
  const mime = b64.startsWith('/9j/') ? 'image/jpeg' : b64.startsWith('R0lGOD') ? 'image/gif' : b64.startsWith('UklGR') ? 'image/webp' : 'image/png';
  return `data:${mime};base64,${b64}`;
}

/** Ollama messages carry tool arguments as objects and tool results without ids; OpenAI wants strings and ids. */
export function ollamaMessagesToOpenAI(messages: unknown[]): unknown[] {
  let counter = 0;
  const pending: Array<{ id: string; name: string }> = [];
  const out: unknown[] = [];
  for (const raw of messages) {
    if (!isObject(raw)) continue;
    const role = asString(raw.role) || 'user';
    const content = asString(raw.content);
    const calls = asArray(raw.tool_calls).filter(isObject);
    if (role === 'assistant' && calls.length) {
      out.push({
        role,
        content,
        tool_calls: calls.map((call) => {
          const fn = isObject(call.function) ? call.function : {};
          const id = asString(call.id) || `call_${++counter}`;
          const name = asString(fn.name);
          pending.push({ id, name });
          const args = typeof fn.arguments === 'string' ? fn.arguments : JSON.stringify(fn.arguments ?? {});
          return { id, type: 'function', function: { name, arguments: args } };
        }),
        ...(asString(raw.thinking) ? { reasoning_content: asString(raw.thinking) } : {}),
      });
    } else if (role === 'tool') {
      const name = asString(raw.tool_name);
      const at = pending.findIndex((p) => !name || p.name === name);
      const match = at >= 0 ? pending.splice(at, 1)[0] : undefined;
      out.push({ role, tool_call_id: asString(raw.tool_call_id) || match?.id || `call_${++counter}`, content });
    } else {
      const images = asArray(raw.images).filter((i): i is string => typeof i === 'string');
      out.push(
        images.length && role === 'user'
          ? { role, content: [...images.map((i) => ({ type: 'image_url', image_url: { url: imageUrl(i) } })), { type: 'text', text: content }] }
          : { role, content },
      );
    }
  }
  return out;
}

/** Ollama's `options` (and a few top-level fields) as llama-server sampling fields. */
export function ollamaSampling(body: Json): Json {
  const o = isObject(body.options) ? body.options : {};
  const out: Json = {};
  const copy = (to: string, from: string = to) => {
    const v = asNumber(o[from]);
    if (v !== undefined) out[to] = v;
  };
  copy('temperature');
  copy('top_p');
  copy('top_k');
  copy('min_p');
  copy('seed');
  copy('repeat_penalty');
  copy('presence_penalty');
  copy('frequency_penalty');
  const limit = asNumber(o.num_predict);
  if (limit !== undefined && limit > 0) out.max_tokens = limit;
  const stop = typeof o.stop === 'string' ? [o.stop] : asArray(o.stop).filter((s): s is string => typeof s === 'string');
  if (stop.length) out.stop = stop;
  if (body.format === 'json') out.response_format = { type: 'json_object' };
  else if (isObject(body.format)) out.response_format = { type: 'json_schema', json_schema: { name: 'response', strict: true, schema: body.format } };
  return out;
}

function thinkLevel(think: unknown): ThinkingLevel | undefined {
  if (think === true) return 'on';
  if (think === false) return 'off';
  return think === 'low' || think === 'medium' || think === 'high' ? think : undefined;
}

// ---- running a chat and writing it out ----------------------------------------------------------------

interface ChatResult {
  text: string;
  thinking: string;
  toolCalls: Array<{ id: string; name: string; arguments: Json }>;
  doneReason: string;
  promptTokens: number;
  completionTokens: number;
  promptTps?: number;
  completionTps?: number;
}

function parseArguments(text: string): Json {
  try {
    const parsed: unknown = JSON.parse(text || '{}');
    return isObject(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function ollamaToolCalls(result: ChatResult): Json[] {
  return result.toolCalls.map((c, index) => ({ id: c.id, function: { index, name: c.name, arguments: c.arguments } }));
}

function ollamaTimings(result: ChatResult, startedAt: number): Json {
  const total = Math.max(1, Date.now() - startedAt) * 1e6;
  const evalNs = result.completionTps && result.completionTokens ? (result.completionTokens / result.completionTps) * 1e9 : total;
  const promptNs = result.promptTps && result.promptTokens ? (result.promptTokens / result.promptTps) * 1e9 : 0;
  return {
    done: true,
    done_reason: result.doneReason,
    total_duration: Math.round(total),
    load_duration: 0,
    prompt_eval_count: result.promptTokens,
    prompt_eval_duration: Math.round(promptNs),
    eval_count: result.completionTokens,
    eval_duration: Math.round(evalNs),
  };
}

/**
 * Runs one chat on llama-server and reports each piece as it arrives. Resolves with the whole turn so the
 * caller can also answer a non-streaming request from the same code.
 */
async function runChat(
  item: Item,
  body: Json,
  signal: AbortSignal,
  onPiece?: (piece: { text?: string; thinking?: string }) => void,
): Promise<ChatResult> {
  const { entry } = item;
  if (entry.capabilities.embedding) throw new HttpError(400, `${item.name} is an embedding model and cannot generate text`);
  const lease = await providers.llamacpp.lease(entry, signal);
  try {
    const level = thinkLevel(body.think);
    const tools = asArray(body.tools).filter(isObject);
    const request: Json = {
      model: lease.modelId,
      messages: ollamaMessagesToOpenAI(asArray(body.messages)),
      cache_prompt: true,
      ...ollamaSampling(body),
      ...(level && entry.reasoningStyle !== 'none' ? thinkingBody(entry.reasoningStyle, level, 'llamacpp', lease.effortValues) : {}),
      ...(tools.length ? { tools, tool_choice: 'auto', parallel_tool_calls: true } : {}),
    };
    const result: ChatResult = { text: '', thinking: '', toolCalls: [], doneReason: 'stop', promptTokens: 0, completionTokens: 0 };
    const calls = new Map<string, { name: string; args: string }>();
    for await (const event of streamChatCompletion({ baseUrl: lease.baseUrl, apiKey: lease.apiKey, body: request, signal, reasoningStyle: entry.reasoningStyle })) {
      if (event.type === 'text') {
        result.text += event.delta;
        onPiece?.({ text: event.delta });
      } else if (event.type === 'reasoning') {
        result.thinking += event.delta;
        onPiece?.({ thinking: event.delta });
      } else if (event.type === 'tool_call') {
        const call = calls.get(event.id) ?? { name: '', args: '' };
        if (event.name) call.name = event.name;
        call.args += event.argumentsDelta;
        calls.set(event.id, call);
      } else if (event.type === 'usage') {
        result.promptTokens = event.promptTokens ?? result.promptTokens;
        result.completionTokens = event.completionTokens ?? result.completionTokens;
      } else if (event.type === 'stats') {
        result.promptTokens = event.stats.promptTokens ?? result.promptTokens;
        result.completionTokens = event.stats.completionTokens ?? result.completionTokens;
        result.promptTps = event.stats.promptTokensPerSecond ?? result.promptTps;
        result.completionTps = event.stats.tokensPerSecond ?? result.completionTps;
      } else if (event.type === 'error') {
        throw new Error(event.message);
      } else if (event.type === 'done') {
        result.doneReason = event.stopReason === 'length' ? 'length' : 'stop';
      }
    }
    result.toolCalls = [...calls].filter(([, c]) => c.name).map(([id, c]) => ({ id, name: c.name, arguments: parseArguments(c.args) }));
    return result;
  } finally {
    lease.release();
  }
}

/** /api/chat and /api/generate: newline-delimited JSON when streaming, one object otherwise. */
async function ollamaGenerate(req: IncomingMessage, res: ServerResponse, signal: AbortSignal, body: Json, kind: 'chat' | 'generate'): Promise<void> {
  const item = await requireModel(body.model ?? body.name);
  const stream = body.stream !== false;
  const startedAt = Date.now();
  const created = () => new Date().toISOString();

  let messages = asArray(body.messages);
  if (kind === 'generate') {
    const system = asString(body.system);
    const images = asArray(body.images);
    messages = [
      ...(system ? [{ role: 'system', content: system }] : []),
      { role: 'user', content: asString(body.prompt), ...(images.length ? { images } : {}) },
    ];
  }
  const request: Json = { ...body, messages };

  const shape = (piece: { text?: string; thinking?: string; toolCalls?: Json[] }, done?: Json): Json =>
    kind === 'chat'
      ? {
          model: item.name,
          created_at: created(),
          message: {
            role: 'assistant',
            content: piece.text ?? '',
            ...(piece.thinking ? { thinking: piece.thinking } : {}),
            ...(piece.toolCalls ? { tool_calls: piece.toolCalls } : {}),
          },
          done: false,
          ...done,
        }
      : { model: item.name, created_at: created(), response: piece.text ?? '', ...(piece.thinking ? { thinking: piece.thinking } : {}), done: false, ...done };

  if (!stream) {
    const result = await runChat(item, request, signal);
    const final = ollamaTimings(result, startedAt);
    const out =
      kind === 'chat'
        ? {
            model: item.name,
            created_at: created(),
            message: { role: 'assistant', content: result.text, ...(result.thinking ? { thinking: result.thinking } : {}), ...(result.toolCalls.length ? { tool_calls: ollamaToolCalls(result) } : {}) },
            ...final,
          }
        : { model: item.name, created_at: created(), response: result.text, ...(result.thinking ? { thinking: result.thinking } : {}), ...final };
    sendJson(req, res, 200, out);
    return;
  }

  let opened = false;
  const open = () => {
    if (opened) return;
    opened = true;
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-cache', ...corsHeaders(req) });
  };
  const write = (line: Json) => res.write(`${JSON.stringify(line)}\n`);
  try {
    const result = await runChat(item, request, signal, (piece) => {
      open();
      write(shape(piece));
    });
    open();
    if (kind === 'chat' && result.toolCalls.length) write(shape({ toolCalls: ollamaToolCalls(result) }));
    write(shape({}, ollamaTimings(result, startedAt)));
  } catch (err) {
    if (!opened) throw err;
    if (!isAbortError(err)) write({ error: errorMessage(err) });
  }
  res.end();
}

// ---- OpenAI-style routes ------------------------------------------------------------------------------

/** Chat and text completions go straight to llama-server; only the model name is swapped for the loaded one. */
async function proxyToLlama(req: IncomingMessage, res: ServerResponse, signal: AbortSignal, path: string, body: Json): Promise<void> {
  const item = await requireModel(body.model);
  if (item.entry.capabilities.embedding) throw new HttpError(400, `${item.name} is an embedding model and cannot generate text`);
  const lease = await providers.llamacpp.lease(item.entry, signal);
  try {
    const upstream = await fetch(`${lease.baseUrl}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${lease.apiKey}` },
      body: JSON.stringify({ ...body, model: lease.modelId }),
      signal,
    });
    res.writeHead(upstream.status, {
      'Content-Type': upstream.headers.get('content-type') ?? 'application/json',
      'Cache-Control': 'no-cache',
      ...corsHeaders(req),
    });
    if (!upstream.body) {
      res.end();
      return;
    }
    await pipeline(Readable.fromWeb(upstream.body as never), res);
  } catch (err) {
    if (!res.headersSent) throw err;
    if (!signal.aborted && !isAbortError(err)) log.warn('stream to client ended early', errorMessage(err));
    res.end();
  } finally {
    lease.release();
  }
}

async function embed(item: Item, input: string[], signal: AbortSignal): Promise<number[][]> {
  if (!item.entry.capabilities.embedding) throw new HttpError(400, `${item.name} is not an embedding model`);
  return providers.llamacpp.embed(item.entry, input, signal);
}

const inputList = (v: unknown): string[] => (typeof v === 'string' ? [v] : asArray(v).filter((s): s is string => typeof s === 'string'));

// ---- routing -----------------------------------------------------------------------------------------

/** Paths LM Studio serves under /api/v0 that mean the same as the OpenAI ones. */
const ALIASES: Record<string, string> = {
  '/api/v0/chat/completions': '/v1/chat/completions',
  '/api/v0/completions': '/v1/completions',
  '/api/v0/embeddings': '/v1/embeddings',
};

async function route(req: IncomingMessage, res: ServerResponse, signal: AbortSignal): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://localhost');
  let path = url.pathname.replace(/\/+$/, '') || '/';
  path = ALIASES[path] ?? path;
  const method = req.method ?? 'GET';

  if (method === 'OPTIONS') {
    res.writeHead(204, corsHeaders(req));
    res.end();
    return;
  }
  if (path === '/' && (method === 'GET' || method === 'HEAD')) return sendText(req, res, 'Ollama is running');
  if (path === '/api/version') return sendJson(req, res, 200, { version: OLLAMA_VERSION });

  if (method === 'GET' || method === 'HEAD') {
    if (path === '/api/tags') return sendJson(req, res, 200, { models: (await catalog()).map(ollamaListing) });
    if (path === '/api/ps') {
      const loaded = (await catalog()).filter((i) => i.entry.loaded);
      return sendJson(req, res, 200, {
        models: loaded.map((i) => ({ ...ollamaListing(i), expires_at: '2999-01-01T00:00:00Z', size_vram: i.entry.sizeBytes ?? 0, context_length: i.entry.loadedContextLength })),
      });
    }
    if (path === '/v1/models') return sendJson(req, res, 200, { object: 'list', data: (await catalog()).map(openAIListing) });
    if (path === '/api/v0/models') return sendJson(req, res, 200, { object: 'list', data: (await catalog()).map(lmStudioListing) });
    if (path === '/api/v1/models') return sendJson(req, res, 200, { models: (await catalog()).map(lmStudioV1Listing) });
    const single = /^\/(v1|api\/v0)\/models\/(.+)$/.exec(path);
    if (single) {
      const item = resolveModel(await catalog(), decodeURIComponent(single[2]));
      if (!item) throw new HttpError(404, `model '${decodeURIComponent(single[2])}' not found`);
      return sendJson(req, res, 200, single[1] === 'v1' ? openAIListing(item) : lmStudioListing(item));
    }
  }

  if (method === 'POST' || method === 'DELETE') {
    const body = await readBody(req);
    switch (path) {
      case '/api/chat':
        return ollamaGenerate(req, res, signal, body, 'chat');
      case '/api/generate':
        return ollamaGenerate(req, res, signal, body, 'generate');
      case '/api/show':
        return sendJson(req, res, 200, ollamaShow(await requireModel(body.model ?? body.name)));
      case '/api/embed': {
        const item = await requireModel(body.model);
        const embeddings = await embed(item, inputList(body.input), signal);
        return sendJson(req, res, 200, { model: item.name, embeddings, total_duration: 0, load_duration: 0, prompt_eval_count: 0 });
      }
      case '/api/embeddings': {
        const item = await requireModel(body.model);
        const [embedding] = await embed(item, inputList(body.prompt), signal);
        return sendJson(req, res, 200, { embedding: embedding ?? [] });
      }
      case '/v1/chat/completions':
      case '/v1/completions':
        return proxyToLlama(req, res, signal, path, body);
      case '/v1/embeddings': {
        const item = await requireModel(body.model);
        const vectors = await embed(item, inputList(body.input), signal);
        return sendJson(req, res, 200, {
          object: 'list',
          model: item.name,
          data: vectors.map((embedding, index) => ({ object: 'embedding', index, embedding })),
          usage: { prompt_tokens: 0, total_tokens: 0 },
        });
      }
      case '/api/pull':
      case '/api/create':
      case '/api/copy':
      case '/api/delete':
      case '/api/push':
        throw new HttpError(501, 'Cellar manages its own models. Add or remove them in Cellar.');
    }
  }
  throw new HttpError(404, 'not found');
}

function handle(req: IncomingMessage, res: ServerResponse): void {
  const host = req.headers.host ?? '';
  const origin = req.headers.origin;
  // A web page can reach 127.0.0.1 too; a rebinding page arrives with its own host name, a cross-site one with its own origin.
  if (!LOCAL_HOST.test(host) || (origin && !LOCAL_ORIGIN.test(origin))) {
    res.writeHead(403, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'forbidden' }));
    return;
  }
  const abort = new AbortController();
  res.on('close', () => {
    if (!res.writableEnded) abort.abort();
  });
  route(req, res, abort.signal).catch((err) => {
    if (isAbortError(err) && abort.signal.aborted) return;
    const status = err instanceof HttpError ? err.status : 500;
    if (status === 500) log.warn(`${req.method} ${req.url} failed`, errorMessage(err));
    if (res.headersSent) {
      res.end();
      return;
    }
    sendJson(req, res, status, { error: errorMessage(err) });
  });
}

// ---- lifecycle -------------------------------------------------------------------------------------

interface Listener {
  port: number;
  server: Server | null;
  state: 'listening' | 'error';
  message?: string;
}

class ApiServer {
  private listeners = new Map<number, Listener>();
  private syncing: Promise<void> = Promise.resolve();

  init(): void {
    void this.sync();
    bus.on('settings:changed', () => void this.sync());
  }

  /** Makes the open ports match the settings. Safe to call often; a port that was busy is tried again. */
  sync(): Promise<void> {
    this.syncing = this.syncing.then(() => this.apply()).catch((err) => log.warn('sync failed', errorMessage(err)));
    return this.syncing;
  }

  private async apply(): Promise<void> {
    const s = settings.get();
    const wanted = new Set(s.apiServer ? [s.apiServerOllamaPort, s.apiServerLmStudioPort].filter((p) => p > 0) : []);
    for (const [port, l] of [...this.listeners]) {
      if (wanted.has(port) && l.state === 'listening') continue;
      this.listeners.delete(port);
      await new Promise<void>((resolve) => {
        if (!l.server) return resolve();
        l.server.close(() => resolve());
        l.server.closeAllConnections();
      });
    }
    for (const port of wanted) {
      if (this.listeners.has(port)) continue;
      this.listeners.set(port, await this.listen(port));
    }
  }

  private listen(port: number): Promise<Listener> {
    return new Promise((resolve) => {
      const server = createServer(handle);
      server.on('error', (err: NodeJS.ErrnoException) => {
        const message =
          err.code === 'EADDRINUSE'
            ? `Port ${port} is already used by another app (a running Ollama or LM Studio?).`
            : err.code === 'EACCES'
              ? `Windows does not allow port ${port} (it is reserved, often by Hyper-V or WSL). Pick another.`
              : errorMessage(err);
        log.warn('could not listen', port, message);
        resolve({ port, server: null, state: 'error', message });
      });
      server.listen(port, '127.0.0.1', () => {
        log.info('listening on', port);
        resolve({ port, server, state: 'listening' });
      });
    });
  }

  status(): ApiServerStatus {
    return {
      enabled: settings.get().apiServer,
      listeners: [...this.listeners.values()].map(({ port, state, message }) => ({ port, state, message })),
    };
  }

  dispose(): void {
    for (const l of this.listeners.values()) {
      l.server?.close();
      l.server?.closeAllConnections();
    }
    this.listeners.clear();
  }
}

export const apiServer = new ApiServer();

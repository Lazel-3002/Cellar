import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { StreamEvent, ThinkingLevel } from '../../src/shared/types/chat';
import { DEFAULT_INFERENCE_PARAMS } from '../../src/shared/types/models';
import { ChecksumError, downloadFile } from '../../src/main/lib/download';
import { guessCapabilitiesFromName, streamChatCompletion, thinkingBody } from '../../src/main/providers/openai-compat';
import { OpenAIServerProvider } from '../../src/main/providers/openai-server';
import { templateEffortValues, thinkingOptions } from '../../src/shared/reasoning';

const payload = Buffer.alloc(256 * 1024);
for (let i = 0; i < payload.length; i++) payload[i] = i % 251;
const sha = createHash('sha256').update(payload).digest('hex');

let server: Server;
let base = '';
let lastRange: string | undefined;
let lastQwen4Request: Record<string, unknown> | undefined;

beforeAll(async () => {
  server = createServer((req, res) => {
    if (req.url === '/file') {
      lastRange = req.headers.range;
      const m = req.headers.range?.match(/bytes=(\d+)-/);
      const start = m ? Number(m[1]) : 0;
      res.writeHead(m ? 206 : 200, { 'Content-Length': payload.length - start, 'Accept-Ranges': 'bytes' });
      res.end(payload.subarray(start));
      return;
    }
    if (req.url === '/v1/chat/completions') {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        const parsed = JSON.parse(body) as { stream: boolean; model: string };
        if (parsed.model === 'broken') {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'model not loaded' } }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        const chunks = [
          { choices: [{ delta: { reasoning_content: 'thinking…' } }] },
          { choices: [{ delta: { content: 'Hel' } }] },
          { choices: [{ delta: { content: 'lo' }, finish_reason: 'stop' }] },
          { choices: [], usage: { prompt_tokens: 12, completion_tokens: 3 }, timings: { prompt_n: 12, predicted_n: 3, predicted_per_second: 42.5 } },
        ];
        for (const c of chunks) res.write(`data: ${JSON.stringify(c)}\n\n`);
        res.end('data: [DONE]\n\n');
      });
      return;
    }
    // Two connections under one server: a PolyStrata one (it names itself on /health) and an ordinary one.
    const listed = req.url?.match(/^\/(poly|plain)\/(health|v1\/models)$/);
    if (listed) {
      const [, kind, path] = listed;
      const json = path === 'health'
        ? { status: 'ok', ...(kind === 'poly' ? { service: 'strata' } : {}) }
        : { data: [{ id: 'qwen3.6-35b-a3b-ud-q4_k_m', max_model_len: 65536, architecture: { input_modalities: ['text'] } }] };
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(json));
      return;
    }
    // A PolyStrata with Qwen 4 loaded and a second model it could switch to; /props describes the loaded one.
    if (req.url === '/qwen4/health') return void res.writeHead(200).end(JSON.stringify({ status: 'ok', service: 'strata' }));
    if (req.url === '/qwen4/v1/models') return void res.writeHead(200).end(JSON.stringify({ data: [{ id: 'qwen4-35b-a3b' }, { id: 'qwen3.6-35b-a3b' }] }));
    if (req.url === '/qwen4/props') {
      const chat_template = "{%- if reasoning_effort not in ('xhigh', 'high', 'low', 'off') -%}{{- raise_exception('Unexpected reasoning effort ' ~ reasoning_effort) }}";
      return void res.writeHead(200).end(JSON.stringify({ model_alias: 'qwen4-35b-a3b', chat_template }));
    }
    if (req.url === '/qwen4/v1/chat/completions') {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        lastQwen4Request = JSON.parse(body);
        res.writeHead(200, { 'Content-Type': 'text/event-stream' }).end('data: [DONE]\n\n');
      });
      return;
    }
    // A Basalt with Qwen 4: each row in /v1/models says which levels the model takes and what it reads.
    if (req.url === '/basalt/health') return void res.writeHead(200).end(JSON.stringify({ status: 'ok', service: 'basalt' }));
    if (req.url === '/basalt/v1/models') {
      const row = (id: string, supported_efforts: string[], input_modalities: string[]) => ({ id, owned_by: 'basalt', context_length: 32768, architecture: { input_modalities }, reasoning: { supported_efforts } });
      return void res.writeHead(200).end(JSON.stringify({ data: [row('Qwen4-35B-A3B Uncensored', ['max', 'high', 'low', 'none'], ['text', 'image']), row('On-Off 9B', ['high', 'none'], ['text']), row('Plain 7B', ['none'], ['text'])] }));
    }
    if (req.url === '/basalt/v1/chat/completions') {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        lastQwen4Request = JSON.parse(body);
        res.writeHead(200, { 'Content-Type': 'text/event-stream' }).end('data: [DONE]\n\n');
      });
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

describe('downloadFile', () => {
  it('resumes from a partial file with a Range request and verifies the checksum', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'cellar-dl-'));
    try {
      const dest = join(dir, 'model.gguf');
      // Simulate an interrupted download.
      await writeFile(`${dest}.part`, payload.subarray(0, 100_000));
      const progress: number[] = [];
      const result = await downloadFile({ url: `${base}/file`, dest, expectedSha256: sha, expectedSize: payload.length, onProgress: (r) => progress.push(r) });
      expect(lastRange).toBe('bytes=100000-');
      expect(result.sha256).toBe(sha);
      expect((await readFile(dest)).equals(payload)).toBe(true);
      expect(progress[0]).toBe(100_000);
      expect(progress[progress.length - 1]).toBe(payload.length);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('removes the partial file on a checksum mismatch', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'cellar-dl-'));
    try {
      const dest = join(dir, 'model.gguf');
      await expect(downloadFile({ url: `${base}/file`, dest, expectedSha256: '0'.repeat(64) })).rejects.toBeInstanceOf(ChecksumError);
      await expect(readFile(`${dest}.part`)).rejects.toThrow();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('streamChatCompletion', () => {
  it('normalizes reasoning, text, usage and llama.cpp timings', async () => {
    const events: StreamEvent[] = [];
    for await (const e of streamChatCompletion({ baseUrl: `${base}/v1`, body: { model: 'm', messages: [] }, signal: new AbortController().signal, reasoningStyle: 'toggle' })) {
      events.push(e);
    }
    expect(events.filter((e) => e.type === 'reasoning')).toEqual([{ type: 'reasoning', delta: 'thinking…' }]);
    expect(events.filter((e) => e.type === 'text').map((e) => (e as { delta: string }).delta).join('')).toBe('Hello');
    expect(events.find((e) => e.type === 'stats')).toEqual({ type: 'stats', stats: { promptTokens: 12, completionTokens: 3, tokensPerSecond: 42.5 } });
    expect(events[events.length - 1]).toEqual({ type: 'done', stopReason: 'stop' });
  });

  it('surfaces provider error messages', async () => {
    const run = async () => {
      for await (const _ of streamChatCompletion({ baseUrl: base, body: { model: 'broken', messages: [] }, signal: new AbortController().signal, reasoningStyle: 'none' })) {
        // drain
      }
    };
    await expect(run()).rejects.toThrow('model not loaded');
  });
});

describe('thinking levels for Strata', () => {
  it('treats Qwen3.8-Flash-Next as an effort model and sends reasoning_effort', () => {
    const guess = guessCapabilitiesFromName('qwen3.8-flash-next-coder-iq1_m');
    expect(guess.reasoningStyle).toBe('effort-off');
    expect(guess.capabilities.reasoning).toBe(true);
    expect(thinkingBody(guess.reasoningStyle, 'low', 'generic')).toEqual({ reasoning_effort: 'low' });
    expect(thinkingBody(guess.reasoningStyle, 'high', 'generic')).toEqual({ reasoning_effort: 'high' });
    expect(thinkingBody(guess.reasoningStyle, 'on', 'generic')).toEqual({ reasoning_effort: 'medium' });
    expect(thinkingBody(guess.reasoningStyle, 'off', 'generic')).toEqual({ chat_template_kwargs: { enable_thinking: false } });
  });

  it('keeps on/off for other Qwen3 models', () => {
    expect(guessCapabilitiesFromName('qwen3.6-35b-a3b').reasoningStyle).toBe('toggle');
  });
});

describe('templates whose top effort is xhigh', () => {
  it('asks for xhigh instead of high, and medium below it', () => {
    const template = "{%- if e not in ('xhigh', 'medium', 'low') %}{{- raise_exception('Unexpected reasoning effort ' ~ e) }}";
    const accepted = templateEffortValues(template);
    expect(accepted).toEqual(['xhigh', 'medium', 'low']);
    expect(templateEffortValues("{{ 'Reasoning: ' ~ reasoning_effort }}")).toBeUndefined();
    const effort = (level: 'off' | 'low' | 'medium' | 'high' | 'on') => thinkingBody('effort', level, 'llamacpp', accepted).reasoning_effort;
    expect(['off', 'low', 'medium', 'on', 'high'].map((l) => effort(l as 'on'))).toEqual(['medium', 'medium', 'medium', 'medium', 'xhigh']);
  });
});

describe('a Basalt connection', () => {
  const provider = () => new OpenAIServerProvider(() => ({ id: 'c', kind: 'openai', name: 'Server', baseUrl: `${base}/basalt`, enabled: true }) as never, 'openai');

  it('takes thinking levels, pictures and context from what Basalt reports, not from the name', async () => {
    const [qwen4, onOff, plain] = await provider().listModels();
    expect(thinkingOptions(qwen4).map((o) => o.label)).toEqual(['Off', 'Low', 'High', 'XHigh']);
    expect(qwen4.capabilities).toMatchObject({ reasoning: true, vision: true, tools: true });
    expect(qwen4.loadedContextLength).toBe(32768);
    expect(thinkingOptions(onOff).map((o) => o.label)).toEqual(['Off', 'On']);
    expect(plain.reasoningStyle).toBe('none');
    expect(plain.capabilities.vision).toBe(false);
  });

  it('sends the picked level with each message', async () => {
    const server = provider();
    const [qwen4] = await server.listModels();
    const send = async (thinking: ThinkingLevel) => {
      const request = { entry: qwen4, messages: [{ role: 'user', content: 'Hi' }], params: DEFAULT_INFERENCE_PARAMS, thinking, signal: new AbortController().signal };
      for await (const _ of server.chat(request as never)) void _;
      return lastQwen4Request;
    };
    expect((await send('xhigh'))?.reasoning_effort).toBe('xhigh');
    expect((await send('low'))?.reasoning_effort).toBe('low');
    expect((await send('off'))?.chat_template_kwargs).toEqual({ enable_thinking: false });
  });
});

describe('a PolyStrata connection', () => {
  const entry = async (path: string) => {
    const provider = new OpenAIServerProvider(() => ({ id: 'c', kind: 'openai', name: 'Server', baseUrl: `${base}/${path}`, enabled: true }) as never, 'openai');
    return (await provider.listModels())[0];
  };

  it('offers off, low, medium and high, and reads the context and picture support the server reports', async () => {
    const model = await entry('poly');
    expect(model.reasoningStyle).toBe('effort-off');
    expect(model.contextLength).toBe(65536);
    // The window agents and chats are sized to, ahead of Cellar's default context length.
    expect(model.loadedContextLength).toBe(65536);
    expect(model.capabilities.vision).toBe(false);
    expect(thinkingBody(model.reasoningStyle, 'off', 'generic')).toEqual({ chat_template_kwargs: { enable_thinking: false } });
    expect(thinkingBody(model.reasoningStyle, 'high', 'generic')).toEqual({ reasoning_effort: 'high' });
  });

  it('adds xhigh for a loaded model whose template has it above high, and sends it', async () => {
    const provider = new OpenAIServerProvider(() => ({ id: 'c', kind: 'openai', name: 'Server', baseUrl: `${base}/qwen4`, enabled: true }) as never, 'openai');
    const [qwen4, other] = await provider.listModels();
    expect(thinkingOptions(qwen4).map((o) => o.label)).toEqual(['Off', 'Low', 'High', 'XHigh']);
    expect(thinkingOptions(other).map((o) => o.label)).toEqual(['Off', 'Low', 'Medium', 'High']);
    const send = async (thinking: ThinkingLevel) => {
      const request = { entry: qwen4, messages: [{ role: 'user', content: 'Hi' }], params: DEFAULT_INFERENCE_PARAMS, thinking, signal: new AbortController().signal };
      for await (const _ of provider.chat(request as never)) void _;
      return lastQwen4Request?.reasoning_effort;
    };
    expect(await send('xhigh')).toBe('xhigh');
    expect(await send('medium')).toBe('high');
  });

  it('leaves other servers to the guess from the name', async () => {
    const model = await entry('plain');
    expect(model.reasoningStyle).toBe('toggle');
    expect(model.loadedContextLength).toBeUndefined();
  });
});

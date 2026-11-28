/**
 * The decision model's own llama-server, beside the chat model's: it starts on the first decision,
 * answers `POST /v1/systemone` on 127.0.0.1, and stops after five idle minutes (or when Image needs
 * the graphics card, or Cellar quits).
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:net';
import { DECISION_MIN_BUILD, type DecisionAnswer, type DecisionQuestion } from '@shared/decision';
import { logger } from '../lib/log';
import { errorMessage, fetchWithTimeout, sleep } from '../lib/util';
import { localModels } from '../models/local-index';
import { runtimes } from '../runtimes/llamacpp-runtimes';
import { gpuGate } from '../system/gpu-gate';
import { HelperError } from './helper';

const log = logger('decision');

const IDLE_MS = 5 * 60_000;
const START_TIMEOUT_MS = 3 * 60_000;
const ASK_TIMEOUT_MS = 60_000;
/**
 * Sized for an 8 GB card: Kev-4B Q4_K_M takes about 4.4 GB like this, and 6.5 GB with twice the
 * context and a 4096 batch. Each question and its options must fit the micro-batch
 * (`CHARS_PER_QUESTION` keeps them there).
 */
const CONTEXT = 8192;
const BATCH = 2048;
const MICRO_BATCH = 1024;

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

interface Running {
  key: string;
  child: ChildProcess;
  port: number;
  apiKey: string;
  ready: Promise<void>;
  errors: string[];
}

class DecisionServer {
  private running: Running | null = null;
  private idle: NodeJS.Timeout | null = null;

  /** Answers to `questions` about `state`. Failures are sentences the user (and the chat model) can act on. */
  async ask(o: { modelId: string; gpu: boolean; state: unknown; questions: Record<string, DecisionQuestion>; signal: AbortSignal }): Promise<Record<string, DecisionAnswer>> {
    const server = await this.ensure(o.modelId, o.gpu, o.signal);
    this.touch();
    const signal = AbortSignal.any([o.signal, AbortSignal.timeout(ASK_TIMEOUT_MS)]);
    let res: Response;
    try {
      res = await fetch(`http://127.0.0.1:${server.port}/v1/systemone`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${server.apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ state: o.state, questions: o.questions }),
        signal,
      });
    } catch (err) {
      if (o.signal.aborted) throw o.signal.reason ?? err;
      throw new HelperError(`The decision model did not answer: ${errorMessage(err)}`);
    }
    if (!res.ok) {
      const body = (await res.text().catch(() => '')).slice(0, 400);
      throw new HelperError(`The decision model refused the request (${res.status}). ${body}`.trim());
    }
    const reply = (await res.json().catch(() => null)) as { answers?: Record<string, DecisionAnswer> } | null;
    if (!reply?.answers) throw new HelperError('The decision model sent no answers.');
    this.touch();
    return reply.answers;
  }

  stop(): void {
    if (this.idle) clearTimeout(this.idle);
    this.idle = null;
    const server = this.running;
    this.running = null;
    if (server && server.child.exitCode === null) server.child.kill();
  }

  private touch(): void {
    if (this.idle) clearTimeout(this.idle);
    this.idle = setTimeout(() => this.stop(), IDLE_MS);
    this.idle.unref?.();
  }

  private async ensure(modelId: string, gpu: boolean, signal: AbortSignal): Promise<Running> {
    const model = localModels.get(modelId);
    if (!model?.gguf?.decisionType) throw new HelperError('The chosen decision model is not in your library any more. Pick one in Settings → Capabilities → Computer use.');
    const runtime = await runtimes.active();
    if (!runtime) throw new HelperError('No llama.cpp runtime is installed. Install one in Settings → Engines & runtimes.');
    if (runtime.build !== undefined && runtime.build < DECISION_MIN_BUILD) {
      throw new HelperError(`Decision models need llama.cpp b${DECISION_MIN_BUILD} or newer; the active one is b${runtime.build}. Update it in Settings → Engines & runtimes.`);
    }
    if (gpu) await gpuGate.whenFree(undefined, signal);
    const key = [runtime.serverPath, model.path, gpu].join('\u0000');
    if (this.running?.key === key && this.running.child.exitCode === null) {
      await this.running.ready;
      return this.running;
    }
    this.stop();
    const port = await freePort();
    const apiKey = randomBytes(24).toString('hex');
    const args = ['-m', model.path, '--host', '127.0.0.1', '--port', String(port), '-c', String(CONTEXT), '-b', String(BATCH), '-ub', String(MICRO_BATCH), '-np', '1'];
    if (model.mmprojPath) args.push('--mmproj', model.mmprojPath);
    if (!gpu) args.push('-ngl', '0', '--device', 'none');
    log.info('starting the decision model', runtime.serverPath, args.join(' '));
    const child = spawn(runtime.serverPath, args, { cwd: runtime.dir, env: { ...process.env, LLAMA_API_KEY: apiKey }, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const errors: string[] = [];
    const keep = (chunk: Buffer) => {
      errors.push(...chunk.toString('utf8').split(/\r?\n/).filter((l) => l.trim()));
      if (errors.length > 60) errors.splice(0, errors.length - 60);
    };
    child.stdout?.on('data', keep);
    child.stderr?.on('data', keep);
    child.on('error', (err) => errors.push(err.message));
    const server: Running = { key, child, port, apiKey, errors, ready: Promise.resolve() };
    this.running = server;
    server.ready = this.waitUntilReady(server);
    // The Stop button must not wait for a model to finish loading.
    const onAbort = () => this.stop();
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      await server.ready;
    } catch (err) {
      if (this.running === server) this.stop();
      if (signal.aborted) throw signal.reason ?? err;
      const detail = server.errors.filter((l) => /error|fail|unable/i.test(l)).slice(-3).join(' ');
      throw new HelperError(`The decision model did not start. ${detail || errorMessage(err)}`);
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
    return server;
  }

  private async waitUntilReady(server: Running): Promise<void> {
    const deadline = Date.now() + START_TIMEOUT_MS;
    while (Date.now() < deadline) {
      if (this.running !== server || server.child.exitCode !== null) throw new Error('llama-server stopped while loading it.');
      try {
        const res = await fetchWithTimeout(`http://127.0.0.1:${server.port}/health`, { headers: { Authorization: `Bearer ${server.apiKey}` }, timeoutMs: 1500 });
        if (res.ok) return;
      } catch {
        // not listening yet
      }
      await sleep(300);
    }
    throw new Error('It did not finish loading in time.');
  }
}

export const decisionServer = new DecisionServer();

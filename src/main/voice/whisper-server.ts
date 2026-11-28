/**
 * A warm whisper.cpp server for Voice anywhere. whisper-cli loads the model from disk for every call
 * (each live-preview tick and the final pass), which is most of the wait on a short clip; the server
 * that ships in the same release keeps it loaded on 127.0.0.1 while Voice anywhere is on, and stops
 * after ten idle minutes. Anything going wrong falls back to whisper-cli, so dictation never depends
 * on it.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createServer } from 'node:net';
import { dirname, join } from 'node:path';
import { logger } from '../lib/log';
import { errorMessage, fetchWithTimeout, sleep } from '../lib/util';

const log = logger('voice');

const IDLE_MS = 10 * 60_000;
/** After a failure, use whisper-cli for a while instead of retrying on every call. */
const RETRY_AFTER_MS = 5 * 60_000;
const START_TIMEOUT_MS = 60_000;

export interface ServerTranscription {
  /** whisper-cli of the installed build; the server sits next to it. */
  cliPath: string;
  modelPath: string;
  wav: Uint8Array;
  /** 'auto' or a language code. */
  language: string;
  /** whisper's initial prompt (the dictionary). */
  prompt: string;
  /** Greedy decoding for the live preview; beam search for the final pass, as whisper-cli does. */
  partial: boolean;
  threads: number;
}

function serverPath(cliPath: string): string | null {
  for (const name of ['whisper-server.exe', 'whisper-server']) {
    const path = join(dirname(cliPath), name);
    if (existsSync(path)) return path;
  }
  return null;
}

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

class WhisperServer {
  private child: ChildProcess | null = null;
  private port = 0;
  /** What the running server was started with; a different model, language or prompt restarts it. */
  private key = '';
  private starting: Promise<boolean> | null = null;
  private idle: NodeJS.Timeout | null = null;
  private failedAt = 0;

  /** The text, or null when the server is not available (the caller uses whisper-cli instead). */
  async transcribe(input: ServerTranscription): Promise<string | null> {
    const binary = serverPath(input.cliPath);
    if (!binary || Date.now() - this.failedAt < RETRY_AFTER_MS) return null;
    // Language and prompt also go at startup: per-request fields differ between whisper.cpp releases.
    const args = ['-m', input.modelPath, '--host', '127.0.0.1', '-t', String(input.threads), '-nt', '-l', input.language || 'auto', '-bs', '5', '-bo', '5'];
    if (input.prompt) args.push('--prompt', input.prompt);
    if (!(await this.ensure(binary, args))) return null;
    this.touch();
    const form = new FormData();
    form.append('file', new Blob([Buffer.from(input.wav)], { type: 'audio/wav' }), 'audio.wav');
    form.append('response_format', 'json');
    form.append('temperature', '0.0');
    form.append('language', input.language || 'auto');
    if (input.prompt) form.append('prompt', input.prompt);
    form.append('beam_size', input.partial ? '1' : '5');
    form.append('best_of', input.partial ? '1' : '5');
    try {
      const res = await fetchWithTimeout(`http://127.0.0.1:${this.port}/inference`, { method: 'POST', body: form, timeoutMs: input.partial ? 15_000 : 120_000 });
      if (!res.ok) throw new Error(`whisper-server answered ${res.status}`);
      const body = (await res.json()) as { text?: unknown; error?: unknown };
      if (typeof body.text !== 'string') throw new Error(typeof body.error === 'string' ? body.error : 'no text in the reply');
      return body.text;
    } catch (err) {
      // A preview that timed out is not the server's fault; anything else is.
      if (input.partial) return null;
      this.fail(err);
      return null;
    }
  }

  stop(): void {
    if (this.idle) clearTimeout(this.idle);
    this.idle = null;
    const child = this.child;
    this.child = null;
    this.key = '';
    if (child && child.exitCode === null) child.kill();
  }

  private fail(err: unknown): void {
    log.warn('whisper-server failed; using whisper-cli for a while', errorMessage(err));
    this.failedAt = Date.now();
    this.stop();
  }

  private touch(): void {
    if (this.idle) clearTimeout(this.idle);
    this.idle = setTimeout(() => this.stop(), IDLE_MS);
    this.idle.unref?.();
  }

  private ensure(binary: string, args: string[]): Promise<boolean> {
    const key = [binary, ...args].join('\u0000');
    if (this.child && this.key === key) return this.starting ?? Promise.resolve(true);
    this.stop();
    this.key = key;
    const starting = this.start(binary, args, key).finally(() => {
      if (this.starting === starting) this.starting = null;
    });
    this.starting = starting;
    return starting;
  }

  private async start(binary: string, args: string[], key: string): Promise<boolean> {
    try {
      this.port = await freePort();
      const child = spawn(binary, [...args, '--port', String(this.port)], { cwd: dirname(binary), windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
      this.child = child;
      const errors: string[] = [];
      child.stderr?.on('data', (chunk: Buffer) => {
        errors.push(String(chunk));
        if (errors.length > 40) errors.shift();
      });
      child.on('exit', (code) => {
        if (this.child === child) {
          this.child = null;
          this.key = '';
          if (code) log.warn(`whisper-server exited (code ${code})`, errors.join('').trim().split('\n').slice(-3).join(' '));
        }
      });
      // The model loads before the server listens, so any answer means it is ready.
      const deadline = Date.now() + START_TIMEOUT_MS;
      while (Date.now() < deadline) {
        if (this.child !== child || this.key !== key) return false;
        try {
          await fetchWithTimeout(`http://127.0.0.1:${this.port}/`, { timeoutMs: 1000 });
          log.info('whisper-server ready', args[1]);
          return true;
        } catch {
          await sleep(150);
        }
      }
      throw new Error('it did not start listening in time');
    } catch (err) {
      this.fail(err);
      return false;
    }
  }
}

export const whisperServer = new WhisperServer();

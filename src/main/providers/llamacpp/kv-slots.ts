/**
 * llama-server's slot endpoints: `POST /slots/{id}?action=save|restore|erase`. They exist when the server was
 * started with `--slot-save-path`; the file name is relative to that folder. A slot is one conversation's context.
 */
import { createHash } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { fetchWithTimeout } from '../../lib/util';

export interface SlotTarget {
  port: number;
  apiKey: string;
}

export interface SlotSaveResult {
  /** Tokens written. */
  tokens?: number;
  /** Bytes written. */
  bytes?: number;
}

export interface SlotRestoreResult {
  tokens?: number;
  bytes?: number;
}

async function slotCall(target: SlotTarget, action: 'save' | 'restore' | 'erase', body: unknown, timeoutMs: number, slot = 0): Promise<Record<string, unknown>> {
  const res = await fetchWithTimeout(`http://127.0.0.1:${target.port}/slots/${slot}?action=${action}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${target.apiKey}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    timeoutMs,
  });
  const text = await res.text().catch(() => '');
  let json: Record<string, unknown> = {};
  try {
    json = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    // not JSON
  }
  if (!res.ok) {
    const error = json.error as { message?: string } | string | undefined;
    const message = typeof error === 'string' ? error : error?.message ?? text.slice(0, 200);
    throw new Error(`llama.cpp ${action} failed (${res.status}${message ? `: ${message}` : ''})`);
  }
  return json;
}

const num = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : undefined);

export async function saveSlot(target: SlotTarget, filename: string, timeoutMs = 120_000): Promise<SlotSaveResult> {
  const json = await slotCall(target, 'save', { filename }, timeoutMs);
  return { tokens: num(json.n_saved), bytes: num(json.n_written) };
}

export async function restoreSlot(target: SlotTarget, filename: string, timeoutMs = 120_000): Promise<SlotRestoreResult> {
  const json = await slotCall(target, 'restore', { filename }, timeoutMs);
  return { tokens: num(json.n_restored), bytes: num(json.n_read) };
}

export async function eraseSlot(target: SlotTarget): Promise<void> {
  await slotCall(target, 'erase', undefined, 15_000);
}

/**
 * Everything that must be the same for a saved cache to be usable again: the model file, the context size, how the
 * cache is stored, adapters, the vision projector and the llama.cpp build (the file format can change between builds).
 */
export async function kvFingerprint(input: {
  modelPath: string;
  mmprojPath?: string;
  contextLength?: number;
  build?: number;
  config: {
    cacheTypeK: string;
    cacheTypeV: string;
    flashAttention: string;
    kvOffload: boolean;
    ropeScaling: string;
    parallel: number | null;
    useMmproj: boolean;
    draftModelPath?: string | null;
    mtp?: boolean;
    loras?: Array<{ path: string; scale: number }>;
  };
}): Promise<string> {
  const file = async (path?: string) => {
    if (!path) return '';
    const info = await stat(path).catch(() => null);
    return info ? `${path}|${info.size}|${Math.round(info.mtimeMs)}` : path;
  };
  const c = input.config;
  const parts = [
    await file(input.modelPath),
    c.useMmproj ? await file(input.mmprojPath) : '',
    input.contextLength ?? '',
    input.build ?? '',
    c.cacheTypeK,
    c.cacheTypeV,
    c.flashAttention,
    c.kvOffload,
    c.ropeScaling,
    c.parallel ?? '',
    await file(c.draftModelPath ?? undefined),
    c.mtp ?? '',
    JSON.stringify((c.loras ?? []).map((l) => [l.path, l.scale])),
  ];
  return createHash('sha1').update(parts.join('\u0001')).digest('hex');
}

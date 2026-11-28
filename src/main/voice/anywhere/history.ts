/** What Voice anywhere dictated, rewrote and answered, kept on this computer (Settings → Voice lists it). */
import type { VoiceHistoryItem } from '@shared/types/voice';
import { all, run } from '../../db/client';
import { bus } from '../../lib/events';
import { newId } from '../../lib/util';

const KEEP = 500;

interface Row {
  id: string;
  mode: VoiceHistoryItem['mode'];
  app: string;
  title: string;
  raw: string;
  text: string;
  conversation_id: string | null;
  duration_ms: number;
  created_at: number;
}

const fromRow = (r: Row): VoiceHistoryItem => ({
  id: r.id,
  mode: r.mode,
  app: r.app,
  title: r.title,
  raw: r.raw,
  text: r.text,
  conversationId: r.conversation_id ?? undefined,
  durationMs: r.duration_ms,
  createdAt: r.created_at,
});

export function addVoiceHistory(item: Omit<VoiceHistoryItem, 'id' | 'createdAt'>): void {
  run(
    'INSERT INTO voice_history (id, mode, app, title, raw, text, conversation_id, duration_ms, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    newId(),
    item.mode,
    item.app.slice(0, 200),
    item.title.slice(0, 500),
    item.raw.slice(0, 20_000),
    item.text.slice(0, 50_000),
    item.conversationId ?? null,
    Math.round(item.durationMs),
    Date.now(),
  );
  run(`DELETE FROM voice_history WHERE id NOT IN (SELECT id FROM voice_history ORDER BY created_at DESC LIMIT ${KEEP})`);
  bus.emit('voiceAnywhere:changed', {});
}

export function listVoiceHistory(limit = 50): VoiceHistoryItem[] {
  return all<Row>('SELECT * FROM voice_history ORDER BY created_at DESC LIMIT ?', Math.max(1, Math.min(KEEP, Math.round(limit)))).map(fromRow);
}

export function deleteVoiceHistory(id: string): void {
  run('DELETE FROM voice_history WHERE id = ?', id);
  bus.emit('voiceAnywhere:changed', {});
}

export function clearVoiceHistory(): void {
  run('DELETE FROM voice_history');
  bus.emit('voiceAnywhere:changed', {});
}

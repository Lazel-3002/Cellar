/** IPC for Voice anywhere: the bar (its transcript, size and buttons) and Settings (status, history, Try it). */
import { z } from 'zod';
import { lightCleanup } from '@shared/voice-anywhere';
import { handle } from '../../ipc/register';
import { settings } from '../../services/settings';
import { cleanWithModel } from './cleanup';
import { clearVoiceHistory, deleteVoiceHistory, listVoiceHistory } from './history';
import { voiceAnywhere, voicePill } from './service';

export function registerVoiceAnywhereHandlers(): void {
  handle('voiceAnywhere:state', () => voiceAnywhere.current());
  handle('voiceAnywhere:status', () => voiceAnywhere.status());
  handle('voiceAnywhere:transcript', (session, text) => voiceAnywhere.transcript(z.number().int().parse(session), z.string().max(200_000).parse(text)));
  handle('voiceAnywhere:recorderError', (session, message) => voiceAnywhere.recorderFailed(z.number().int().parse(session), z.string().max(2000).parse(message)));
  handle('voiceAnywhere:pillSize', (width, height) => voicePill.setSize(z.number().finite().parse(width), z.number().finite().parse(height)));
  handle('voiceAnywhere:action', (action) => voiceAnywhere.action(z.enum(['insert', 'copy', 'open', 'close', 'stop']).parse(action)));
  handle('voiceAnywhere:approve', (action) => voiceAnywhere.approve(z.enum(['allow', 'allow-all', 'deny']).parse(action)));
  handle('voiceAnywhere:history', (limit) => listVoiceHistory(limit === undefined ? 50 : z.number().int().min(1).max(500).parse(limit)));
  handle('voiceAnywhere:deleteHistory', (id) => deleteVoiceHistory(z.string().min(1).max(100).parse(id)));
  handle('voiceAnywhere:clearHistory', () => clearVoiceHistory());
  // Settings → Voice → Try it: what dictation would insert, without inserting it anywhere.
  handle('voiceAnywhere:cleanup', async (raw) => {
    const text = z.string().max(20_000).parse(raw).trim();
    const app = settings.get();
    const started = Date.now();
    if (app.voiceCleanup === 'off') return { text, ms: 0 };
    if (app.voiceCleanup === 'rules') return { text: lightCleanup(text, 'neutral', app.voiceLanguage), ms: Date.now() - started };
    const result = await cleanWithModel(text, { style: 'neutral', language: app.voiceLanguage, dictionary: app.voiceDictionary });
    return { ...result, ms: Date.now() - started };
  });
}

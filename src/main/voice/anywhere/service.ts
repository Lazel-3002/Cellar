/** Voice anywhere wired to the real app: its own helper process, the bar, the models, chats and history. */
import { join } from 'node:path';
import { clipboard } from 'electron';
import { openConversation } from '../../app/background';
import { chat } from '../../chat/orchestrator';
import { computer } from '../../computer/controller';
import { ComputerHelper } from '../../computer/helper';
import { bus } from '../../lib/events';
import { settings } from '../../services/settings';
import { paths } from '../../system/paths';
import { voice } from '../whisper';
import { whisperServer } from '../whisper-server';
import { startAsk } from './ask';
import { cleanupModel, cleanWithModel } from './cleanup';
import { VoiceAnywhere } from './controller';
import { rewriteSelection } from './edit';
import { addVoiceHistory } from './history';
import { VoicePill } from './pill';

// A helper process of its own: when a computer-use step times out and its helper is restarted, the
// keyboard hook here keeps listening.
const helper = new ComputerHelper(
  () => join(paths().cellarHome, 'computer'),
  () => [process.pid],
);

export const voicePill = new VoicePill();

export const voiceAnywhere = new VoiceAnywhere({
  helper,
  pill: voicePill,
  settings: () => settings.get(),
  emit: (state) => bus.emit('voiceAnywhere:state', state),
  changed: () => bus.emit('voiceAnywhere:changed', {}),
  computerBusy: () => computer.current().phase !== 'idle',
  cleanup: (raw, o) => cleanWithModel(raw, o),
  rewrite: (o) => rewriteSelection(o),
  ask: (o) => startAsk(helper, o),
  history: (item) => addVoiceHistory(item),
  openConversation: (conversationId) => openConversation(conversationId, 'chat'),
  copy: (text) => clipboard.writeText(text),
  approve: (messageId, toolCallId, action) => chat.approve(messageId, toolCallId, { action }),
  stopMessage: (messageId) => chat.stop(messageId),
  stopWhisper: () => whisperServer.stop(),
  whisperReady: async () => (await voice.status()).ready,
  cleanupModel: async () => {
    const picked = await cleanupModel(settings.get());
    return picked ? { ref: picked.entry.ref, name: picked.entry.displayName, automatic: picked.automatic } : null;
  },
  acceptInjected: !!process.env.CELLAR_VOICE_ACCEPT_INJECTED,
  platform: process.platform,
});

export function installVoiceAnywhere(): void {
  voiceAnywhere.install();
  bus.on('settings:changed', () => void voiceAnywhere.sync());
  bus.on('chat:stream', (event) => voiceAnywhere.onChatStream(event));
  bus.on('computer:state', (state) => voiceAnywhere.onComputerState(state));
}

/**
 * Ask and Computer: a spoken request becomes a normal chat with the chat model (`voiceChatModel`) and
 * Chat's tools (web search, reminders, connectors — as Settings allow); Computer turns computer use on
 * for that chat. It goes in with what the person was looking at: the window's text, what is under the
 * mouse ("point and ask": a link brings its title and address), and a screenshot for models that can
 * see. The bar follows the reply through `chat:stream`.
 */
import { rectContains } from '@shared/computer';
import type { ScreenRect } from '@shared/types/computer';
import { appLabel } from '@shared/voice-anywhere';
import { attachmentFromBytes } from '../../chat/attachments';
import { chat } from '../../chat/orchestrator';
import type { ComputerHelper, FocusedInfo } from '../../computer/helper';
import { settings } from '../../services/settings';
import { voiceChatModel } from './model';

const SCREEN_TEXT_CHARS = 6000;

type AskHelper = Pick<ComputerHelper, 'read' | 'cursor' | 'pointInfo' | 'displays' | 'observe'>;

function overlap(a: ScreenRect, b: ScreenRect): number {
  const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
  const h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
  return Math.max(0, w) * Math.max(0, h);
}

/**
 * What the mouse is on, in words: a link's title and address (a video's thumbnail, a search result), or
 * a named control and its value. It counts over any window but Cellar's own; another app is named.
 */
async function pointedAt(helper: AskHelper, target: FocusedInfo): Promise<{ label?: string; point?: { x: number; y: number } }> {
  try {
    const point = await helper.cursor();
    const inTarget = rectContains(target.rect, point.x, point.y);
    const info = await helper.pointInfo(point.x, point.y);
    const e = info.element;
    if (info.cellar || !e || e.password) return { point: inTarget ? point : undefined };
    const name = e.name.trim();
    const what = e.link
      ? `the link “${e.link.slice(0, 160)}”${e.url ? ` (${e.url})` : ''}`
      : name
        ? `the ${e.role} “${name.slice(0, 160)}”${e.value && e.value !== name ? ` showing “${e.value.slice(0, 160)}”` : ''}`
        : undefined;
    const elsewhere = info.hwnd !== target.hwnd && info.process ? ` in ${appLabel(info.process)}${info.title ? ` — “${info.title}”` : ''}` : '';
    return { point: inTarget ? point : undefined, label: what ? `${what}${elsewhere}` : undefined };
  } catch {
    return {};
  }
}

async function screenshot(helper: AskHelper, target: FocusedInfo, pointer?: { x: number; y: number }): Promise<{ mime: string; bytes: Buffer } | null> {
  const displays = await helper.displays();
  const display = [...displays].sort((a, b) => overlap(b.bounds, target.rect) - overlap(a.bounds, target.rect))[0];
  if (!display || overlap(display.bounds, target.rect) === 0) return null;
  const shot = await helper.observe({ display: display.index, maxWidth: 1280, maxHeight: 800, marks: false, elements: false, image: true, region: target.rect, pointer, quality: 80 });
  return shot.image && shot.mime ? { mime: shot.mime, bytes: Buffer.from(shot.image, 'base64') } : null;
}

export interface AskInput {
  request: string;
  target: FocusedInfo;
  /** Computer: do it on the desktop (computer use is on for this chat). */
  mode: 'ask' | 'computer';
}

export async function startAsk(helper: AskHelper, input: AskInput): Promise<{ conversationId: string; messageId: string }> {
  const entry = await voiceChatModel();
  if (input.mode === 'computer' && !entry.capabilities.tools) {
    throw new Error(`${entry.displayName} cannot use tools, so it cannot use the computer. Chat with one that can (Qwen3.5-9B, for example) and try again.`);
  }
  const { target } = input;
  const label = appLabel(target.process);
  const attachmentIds: string[] = [];
  let pointer: string | undefined;
  // Cellar's own window: the conversation is right there; nothing to describe.
  if (!target.cellar && target.hwnd) {
    const pointed = await pointedAt(helper, target);
    pointer = pointed.label;
    const read = await helper.read(target.hwnd, SCREEN_TEXT_CHARS, false).catch(() => null);
    if (read?.text.trim()) {
      const body = `${label}${target.title ? ` — ${target.title}` : ''}\n\n${read.text.trim()}`;
      attachmentIds.push((await attachmentFromBytes(`${label} screen.txt`, 'text/plain', Buffer.from(body, 'utf8'))).id);
    }
    if (entry.capabilities.vision) {
      const shot = await screenshot(helper, target, pointed.point).catch(() => null);
      if (shot) attachmentIds.push((await attachmentFromBytes(`${label} screen.${shot.mime === 'image/png' ? 'png' : 'jpg'}`, shot.mime, shot.bytes)).id);
    }
  }
  // Every request goes into one "Voice anywhere" chat instead of a new chat each time; what is still
  // running there (an earlier request, something typed in Cellar) gives way to the new request.
  const saved = settings.get().voiceConversationId;
  const conversationId = saved && chat.conversationExists(saved) ? saved : undefined;
  if (conversationId && chat.isRunning(conversationId)) chat.stopConversation(conversationId);
  const result = await chat.send({
    conversationId,
    content: input.request,
    attachmentIds,
    model: entry.ref,
    // A spoken request wants a quick answer; the chat can go on with thinking in Cellar.
    thinking: 'off',
    title: conversationId ? undefined : 'Voice anywhere',
    voice: { app: label, title: target.title, pointer, mode: input.mode },
  });
  if (result.conversationId !== saved) settings.update({ voiceConversationId: result.conversationId });
  return { conversationId: result.conversationId, messageId: result.assistantMessageId };
}

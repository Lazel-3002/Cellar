/**
 * Saving a conversation to a file: the branch the user is looking at (not the abandoned edits and regenerations),
 * as readable Markdown or as JSON.
 */
import { writeFile } from 'node:fs/promises';
import { dialog, BrowserWindow } from 'electron';
import { branchPath } from '@shared/message-tree';
import type { ChatExportFormat, Message } from '@shared/types/chat';
import { chat } from './orchestrator';

const ROLE_LABEL = { user: 'You', assistant: 'Assistant', system: 'System' } as const;

const fileSafe = (title: string) => title.replace(/[<>:"/\\|?*\u0000-\u001f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80) || 'chat';

/** A fence long enough that the text inside cannot close it early. */
function fence(text: string, info = ''): string {
  const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map((m) => m[0].length));
  const ticks = '`'.repeat(longest + 1);
  return `${ticks}${info}\n${text}\n${ticks}`;
}

function messageMarkdown(m: Message): string {
  const out: string[] = [];
  const who = m.role === 'assistant' && m.model?.displayName ? `${ROLE_LABEL.assistant} (${m.model.displayName})` : ROLE_LABEL[m.role];
  out.push(`## ${who}`);
  if (m.attachments.length) out.push(`*Attachments: ${m.attachments.map((a) => a.name).join(', ')}*`);
  if (m.parts?.length) {
    // Cowork and Code turns: text, thinking and tool steps in the order they happened.
    for (const part of m.parts) {
      if (part.type === 'text' && part.text.trim()) out.push(part.text.trim());
      else if (part.type === 'reasoning' && part.text.trim()) out.push(`<details>\n<summary>Thinking</summary>\n\n${part.text.trim()}\n\n</details>`);
      else if (part.type === 'tool') {
        const result = part.error ?? part.result;
        out.push(`**Tool: ${part.connector ? `${part.connector.name} · ${part.connector.tool}` : part.name}**\n\n${fence(part.argsText || '{}', 'json')}${result ? `\n\n${fence(result.length > 4000 ? `${result.slice(0, 4000)}\n… (shortened)` : result)}` : ''}`);
      } else if (part.type === 'compaction' && part.summary.trim()) out.push(`> Earlier work was summarized:\n>\n${part.summary.trim().split('\n').map((l) => `> ${l}`).join('\n')}`);
    }
  } else {
    if (m.reasoning?.trim()) out.push(`<details>\n<summary>Thinking</summary>\n\n${m.reasoning.trim()}\n\n</details>`);
    if (m.content.trim()) out.push(m.content.trim());
  }
  if (m.error) out.push(`*Error: ${m.error}*`);
  return out.join('\n\n');
}

export function conversationMarkdown(title: string, messages: Message[], exportedAt = new Date()): string {
  const head = [`# ${title || 'Chat'}`, `*Exported from Cellar on ${exportedAt.toISOString().slice(0, 10)}*`];
  return `${[...head, ...messages.map(messageMarkdown)].join('\n\n')}\n`;
}

export function conversationJson(title: string, messages: Message[], extra: { id: string; kind: string; createdAt: number; updatedAt: number }): string {
  return JSON.stringify(
    {
      title,
      ...extra,
      messages: messages.map((m) => ({
        role: m.role,
        content: m.content,
        reasoning: m.reasoning || undefined,
        model: m.model?.displayName,
        attachments: m.attachments.length ? m.attachments.map((a) => a.name) : undefined,
        parts: m.parts,
        error: m.error,
        createdAt: m.createdAt,
      })),
    },
    null,
    2,
  );
}

/** Asks where to save, then writes the chat there; resolves to the file's path, or null when the user cancelled. */
export async function exportConversation(id: string, format: ChatExportFormat): Promise<string | null> {
  const { conversation, messages } = chat.getConversation(id);
  const path = branchPath(messages, conversation.currentLeafId);
  if (!path.length) throw new Error('This chat has no messages to export.');
  const ext = format === 'json' ? 'json' : 'md';
  const win = BrowserWindow.getFocusedWindow();
  const options = { defaultPath: `${fileSafe(conversation.title)}.${ext}`, filters: [{ name: format === 'json' ? 'JSON' : 'Markdown', extensions: [ext] }] };
  const result = win ? await dialog.showSaveDialog(win, options) : await dialog.showSaveDialog(options);
  if (result.canceled || !result.filePath) return null;
  const text = format === 'json' ? conversationJson(conversation.title, path, { id: conversation.id, kind: conversation.kind, createdAt: conversation.createdAt, updatedAt: conversation.updatedAt }) : conversationMarkdown(conversation.title, path);
  await writeFile(result.filePath, text, 'utf8');
  return result.filePath;
}

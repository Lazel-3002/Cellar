import { SCREEN_MARKER } from '@shared/computer';
import type { AgentPart, CompactionPart, ToolPart } from '@shared/types/agent';
import type { Message } from '@shared/types/chat';
import { attachmentImage, withAttachments } from '../chat/attachments';
import { estimateTokens } from '../chat/context-window';
import type { ProviderMessage } from '../providers/types';
import { renderTextToolCall, renderToolResponse } from './text-protocol';
import { clip } from './tools/types';

export type ToolProtocol = 'native' | 'text';

export interface HistoryOptions {
  protocol: ToolProtocol;
  vision: boolean;
  /** Shorten tool results outside the most recent rounds. */
  trimOldResults: boolean;
  /** Tool results longer than this are clipped everywhere (last resort when context is tight). */
  hardResultLimit?: number;
  /** Computer use: most looks at the screen kept whole (fewer for a small context window). */
  freshScreens?: number;
  /**
   * Set for templates with `preserve_thinking`: replies from this index of the branch on keep their
   * thinking, so the next request starts with the same text and the server reuses its cache. Left out,
   * only the latest reply keeps it.
   */
  thinkingFrom?: number;
}

interface Round {
  index: number;
  text: string;
  reasoning: string;
  calls: ToolPart[];
}

export function groupRounds(parts: AgentPart[], fromRound = 0): Round[] {
  const rounds = new Map<number, Round>();
  for (const part of parts) {
    // Compaction notes and memory notices are for the user; neither goes back to the model.
    if (part.type === 'compaction' || part.type === 'memory' || part.round < fromRound) continue;
    let round = rounds.get(part.round);
    if (!round) {
      round = { index: part.round, text: '', reasoning: '', calls: [] };
      rounds.set(part.round, round);
    }
    if (part.type === 'text') round.text += part.text;
    else if (part.type === 'reasoning') round.reasoning += part.text;
    else round.calls.push(part);
  }
  return [...rounds.values()].sort((a, b) => a.index - b.index);
}

/** What the model is told a call produced, including calls that never ran. */
export function resultForModel(call: ToolPart): string {
  if (call.result !== undefined) return call.result;
  if (call.status === 'denied') return 'The user denied this action.';
  if (call.error) return `Error: ${call.error}`;
  return 'This call did not run because the task was stopped.';
}

const RECENT_ROUNDS_IN_FULL = 2;
/** Computer use: at most this many of the latest looks at the screen keep their screenshot and element list. */
const FRESH_SCREENS = 3;

/**
 * The computer-use steps whose look at the screen is still current. Older ones are cut to what the
 * step did: a screen from ten steps ago only misleads, and each screenshot costs ~900 tokens.
 * Cutting happens in batches (the window grows 1, 2, 3 and starts again at 1) rather than one look
 * per step: a local server reuses its cache for everything before the first changed message, so
 * two steps out of three only process the new screenshot instead of re-reading the previous ones.
 */
export function freshScreens(branch: Message[], max = FRESH_SCREENS): Set<string> {
  const ids: string[] = [];
  for (const m of branch) for (const p of m.parts ?? []) if (p.type === 'tool' && p.category === 'computer' && (p.resultImages?.length || p.result?.includes(SCREEN_MARKER))) ids.push(p.id);
  if (!ids.length) return new Set();
  const window = Math.max(1, Math.round(max));
  return new Set(ids.slice(-(((ids.length - 1) % window) + 1)));
}

const staleScreen = (call: ToolPart, fresh: Set<string>) => call.category === 'computer' && !fresh.has(call.id);

/**
 * Most APIs only take images in a user message, so a tool's screenshot arrives as one. The caption
 * says whose it is: without that, small models answer it as something the user sent them.
 */
const imageCaption = (tool: string, count: number) => `Image${count > 1 ? 's' : ''} returned by ${tool} (part of that tool result, not sent by the user):`;

/** Images a tool call's result carried,as base64 (only when the model can see images). */
async function callImages(call: ToolPart, vision: boolean, fresh: Set<string>): Promise<NonNullable<ProviderMessage['images']>> {
  if (!vision || !call.resultImages?.length || staleScreen(call, fresh)) return [];
  const loaded = await Promise.all(call.resultImages.map((id) => attachmentImage(id)));
  return loaded.filter((img): img is NonNullable<typeof img> => !!img).map((img) => ({ mime: img.mime, base64: img.bytes.toString('base64') }));
}

async function roundsToMessages(rounds: Round[], options: HistoryOptions, keepReasoning: boolean, recentFull: boolean, fresh: Set<string>): Promise<ProviderMessage[]> {
  const out: ProviderMessage[] = [];
  for (const [i, round] of rounds.entries()) {
    const recent = recentFull && i >= rounds.length - RECENT_ROUNDS_IN_FULL;
    // Replies without native calls send their thinking only to templates that keep it.
    const preserved = options.thinkingFrom !== undefined && keepReasoning && round.reasoning ? { reasoning: round.reasoning } : {};
    const result = (call: ToolPart) => {
      let text = resultForModel(call);
      if (staleScreen(call, fresh) && text.includes(SCREEN_MARKER)) text = `${text.slice(0, text.indexOf(SCREEN_MARKER))}
(An older look at the screen, no longer shown.)`;
      if (options.trimOldResults && !recent) text = clip(text, 700, 'older output shortened');
      if (options.hardResultLimit) text = clip(text, options.hardResultLimit);
      return text;
    };
    if (options.protocol === 'native') {
      if (round.calls.length) {
        out.push({
          role: 'assistant',
          content: round.text.trim(),
          toolCalls: round.calls.map((c) => ({ id: c.id, name: c.name, arguments: JSON.stringify(c.args ?? {}) })),
          reasoning: keepReasoning && round.reasoning ? round.reasoning : undefined,
        });
        for (const call of round.calls) {
          out.push({ role: 'tool', toolCallId: call.id, toolName: call.name, content: result(call) });
          const images = await callImages(call, options.vision, fresh);
          if (images.length) out.push({ role: 'user', content: imageCaption(call.name, images.length), images });
        }
      } else if (round.text.trim()) {
        out.push({ role: 'assistant', content: round.text.trim(), ...preserved });
      }
    } else {
      const content = [round.text.trim(), ...round.calls.map((c) => renderTextToolCall(c.name, c.args ?? {}))].filter(Boolean).join('\n\n');
      if (content) out.push({ role: 'assistant', content, ...preserved });
      if (round.calls.length) out.push({ role: 'user', content: round.calls.map((c) => renderToolResponse(c.name, result(c))).join('\n\n') });
      for (const call of round.calls) {
        const images = await callImages(call, options.vision, fresh);
        if (images.length) out.push({ role: 'user', content: imageCaption(call.name, images.length), images });
      }
    }
  }
  return out;
}

export function latestCompaction(branch: Message[]): { messageIndex: number; part: CompactionPart } | null {
  for (let i = branch.length - 1; i >= 0; i--) {
    const parts = branch[i].parts ?? [];
    for (let j = parts.length - 1; j >= 0; j--) {
      const part = parts[j];
      if (part.type === 'compaction') return { messageIndex: i, part };
    }
  }
  return null;
}

/**
 * Where the history resumes after the latest compaction: the user request the compacted turn was
 * answering, or for /compact (which covers the whole turn) the request after it.
 */
export function compactionResume(branch: Message[]): { messageIndex: number; part: CompactionPart; keepFrom: number } | null {
  const compaction = latestCompaction(branch);
  if (!compaction) return null;
  return { ...compaction, keepFrom: compaction.part.wholeTurn ? compaction.messageIndex + 1 : compaction.messageIndex - 1 };
}

/** What stands in for the compacted work: the model's summary and the list of files it touched. */
export const compactedText = (part: CompactionPart) => [part.summary, part.files].filter(Boolean).join('\n\n');

/** The first round of message `index` that a request still carries after `compaction`. */
function firstRoundSent(compaction: { messageIndex: number; part: CompactionPart } | null, index: number): number {
  return compaction && index === compaction.messageIndex ? (compaction.part.tailFrom ?? compaction.part.round) : 0;
}

export const withContextSummary = (summary: string, content: string) =>
  `<context_summary>\nEarlier work on this task, summarized to save space:\n${summary}\n</context_summary>\n\n${content}`;

/**
 * The summary as a message of its own, for when the history does not resume at a user message that can
 * carry it (a reminder note follows a /compact): without this the model would get neither.
 */
export function orphanSummary(branch: Message[], compaction: { part: CompactionPart; keepFrom: number }): ProviderMessage | null {
  const resume = branch[compaction.keepFrom];
  return resume && resume.role !== 'user' ? { role: 'user', content: withContextSummary(compactedText(compaction.part), '(Continue from this summary.)') } : null;
}

/**
 * Where kept thinking starts on this branch (templates with `preserve_thinking`): at the beginning,
 * unless old thinking was cleared to make room, then at the message recorded the last time it was.
 */
export function thinkingStart(branch: Message[]): number {
  const id = branch.findLast((m) => m.stats?.thinkingFrom)?.stats?.thinkingFrom;
  return id ? Math.max(0, branch.findIndex((m) => m.id === id)) : 0;
}

/**
 * Provider messages for a task conversation (without the system prompt). Everything before the
 * latest compaction is replaced by its summary, which is placed in front of the user request
 * where the history resumes.
 */
export async function buildTaskHistory(branch: Message[], options: HistoryOptions): Promise<ProviderMessage[]> {
  const compaction = compactionResume(branch);
  const out: ProviderMessage[] = [];
  const lastAssistant = branch.map((m) => m.role).lastIndexOf('assistant');
  const fresh = freshScreens(branch, options.freshScreens);
  const orphan = compaction && orphanSummary(branch, compaction);
  if (orphan) out.push(orphan);
  for (let i = 0; i < branch.length; i++) {
    const m = branch[i];
    if (compaction && i < compaction.keepFrom) continue;
    const summaryHost = compaction && m.role === 'user' && i === compaction.keepFrom;
    if (m.role === 'user') {
      const body = await withAttachments(m.content, m.attachments, options.vision);
      if (summaryHost) body.content = withContextSummary(compactedText(compaction.part), body.content);
      out.push({ role: 'user', ...body });
    } else if (m.role === 'assistant') {
      const kept = options.thinkingFrom !== undefined && i >= options.thinkingFrom;
      if (m.parts?.length) {
        out.push(...(await roundsToMessages(groupRounds(m.parts, firstRoundSent(compaction, i)), options, kept || i === lastAssistant, i === lastAssistant, fresh)));
      } else if (m.content.trim() && m.status !== 'error') {
        out.push({ role: 'assistant', content: m.content, ...(kept && m.reasoning ? { reasoning: m.reasoning } : {}) });
      }
    }
  }
  return out;
}

/** `countThinking`: for templates that keep thinking, where it takes up room like any other text. */
export function historyTokens(messages: ProviderMessage[], countThinking = false): number {
  return messages.reduce((sum, m) => {
    const calls = m.toolCalls?.reduce((s, c) => s + estimateTokens(c.arguments) + 8, 0) ?? 0;
    const thinking = countThinking && m.reasoning ? estimateTokens(m.reasoning) : 0;
    return sum + estimateTokens(m.content) + 6 + calls + thinking + (m.images?.length ?? 0) * 768;
  }, 0);
}

/**
 * The first of the current reply's latest rounds to keep word for word through a compaction made
 * before round `beforeRound`; `beforeRound` itself when none is kept. Rounds are taken newest first
 * while they fit in `budget` estimated tokens; the newest alone may take up to `newestBudget`. Unless
 * earlier replies are being summarized too, the oldest round is left for the summary.
 */
export async function tailStart(
  branch: Message[],
  beforeRound: number,
  options: Pick<HistoryOptions, 'protocol' | 'vision' | 'freshScreens'>,
  limits: { budget: number; newestBudget: number; countThinking: boolean },
): Promise<number> {
  const index = branch.length - 1;
  const compaction = compactionResume(branch);
  const rounds = groupRounds(branch[index]?.parts ?? [], firstRoundSent(compaction, index)).filter((r) => r.index < beforeRound);
  // The current reply answers the message before it: anything older is a finished turn.
  const olderTurns = index - 1 > (compaction?.keepFrom ?? 0);
  if (!olderTurns) rounds.shift();
  const fresh = freshScreens(branch, options.freshScreens);
  let start = beforeRound;
  let used = 0;
  for (const round of rounds.reverse()) {
    const messages = await roundsToMessages([round], { ...options, trimOldResults: false }, true, false, fresh);
    used += historyTokens(messages, limits.countThinking);
    const limit = start === beforeRound ? Math.max(limits.budget, limits.newestBudget) : limits.budget;
    if (used > limit) break;
    start = round.index;
  }
  return start;
}

const CHANGING_TOOLS = new Set(['write_file', 'edit_file', 'multi_edit', 'delete_file', 'move_file', 'create_docx', 'create_xlsx', 'create_pptx', 'create_pdf']);
const READING_TOOLS = new Set(['read_file', 'view_image']);

/**
 * The files read and changed up to round `beforeRound` of the last message, from the tool calls that
 * succeeded: a summary can forget or garble a path, this list cannot. It covers the whole branch, so
 * a later compaction loses nothing an earlier one listed. At most `max` of each, the latest ones.
 */
export function fileActivity(branch: Message[], beforeRound: number, max: number): string {
  // Sets keep insertion order: touching a path again moves it to the end.
  const read = new Set<string>();
  const changed = new Set<string>();
  const touch = (set: Set<string>, path: string) => {
    set.delete(path);
    set.add(path);
  };
  for (const [i, m] of branch.entries()) {
    for (const part of m.parts ?? []) {
      if (part.type !== 'tool' || part.status !== 'done') continue;
      if (i === branch.length - 1 && part.round >= beforeRound) continue;
      const arg = (name: string) => {
        const value = part.args?.[name];
        return typeof value === 'string' ? value.trim().replace(/\\/g, '/').replace(/^\.\//, '') : '';
      };
      if (part.name === 'move_file') {
        if (arg('from') && arg('to')) touch(changed, `${arg('to')} (moved from ${arg('from')})`);
      } else if (CHANGING_TOOLS.has(part.name)) {
        if (arg('path')) touch(changed, part.name === 'delete_file' ? `${arg('path')} (deleted)` : arg('path'));
      } else if (READING_TOOLS.has(part.name) && arg('path')) touch(read, arg('path'));
    }
  }
  const list = (title: string, paths: string[]) => {
    if (!paths.length) return '';
    const left = paths.length - max;
    return `${title}:\n${paths.slice(-max).map((p) => `- ${p}`).join('\n')}${left > 0 ? `\n- (and ${left} earlier)` : ''}`;
  };
  const readOnly = [...read].filter((p) => !changed.has(p));
  return [list('Files changed so far', [...changed]), list('Files read but not changed', readOnly)].filter(Boolean).join('\n\n');
}

/** Plain-text rendering of the work being compacted, for the summarization request. */
export function transcriptForSummary(branch: Message[], currentMessageId: string, beforeRound: number, maxChars: number): string {
  const lines: string[] = [];
  const compaction = compactionResume(branch);
  if (compaction) lines.push(`[Summary of even earlier work]\n${compaction.part.summary}`);
  for (let i = compaction ? compaction.keepFrom : 0; i < branch.length; i++) {
    const m = branch[i];
    if (!m) continue;
    if (m.role === 'user') {
      lines.push(`User: ${m.content}`);
      continue;
    }
    if (m.role !== 'assistant') continue;
    const isCurrent = m.id === currentMessageId;
    for (const round of groupRounds(m.parts ?? [], firstRoundSent(compaction, i))) {
      if (isCurrent && round.index >= beforeRound) break;
      if (round.text.trim()) lines.push(`Assistant: ${round.text.trim()}`);
      for (const call of round.calls) lines.push(`Tool ${call.name}(${clip(JSON.stringify(call.args ?? {}), 300)}) → ${clip(resultForModel(call), 500)}`);
    }
    if (!m.parts?.length && m.content.trim()) lines.push(`Assistant: ${m.content.trim()}`);
  }
  return clip(lines.join('\n\n'), maxChars, 'middle of the history omitted');
}

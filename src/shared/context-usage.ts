import type { CompactionPart } from './types/agent';
import type { GenerationStats, Message } from './types/chat';

/** About 3.6 characters per token, the same estimate the main process uses. */
const estimate = (text: string) => Math.ceil(text.length / 3.6);

/** How far Cellar's estimates ran below what the server counted for the same request (1 when unknown). */
export function statsScale(stats: GenerationStats | undefined): number {
  const estimated = stats?.context ? stats.context.system + stats.context.tools + stats.context.history : 0;
  if (!stats?.promptTokens || estimated < 256) return 1;
  return Math.min(4, Math.max(1, stats.promptTokens / estimated));
}

/**
 * What the conversation held after a measured reply: that request's prompt plus what the reply added
 * to later requests. Earlier rounds of an agent turn are already inside the last prompt, and thinking
 * is only sent again by templates that keep it. Undefined when the server did not count the reply.
 */
export function measuredTokens(stats: GenerationStats | undefined): number | undefined {
  const completion = stats?.lastCompletionTokens ?? stats?.completionTokens;
  if (!stats?.promptTokens || !completion) return undefined;
  return stats.promptTokens + Math.max(0, completion - (stats.keepsThinking ? 0 : (stats.reasoningTokens ?? 0)));
}

/** How much of a completion was thinking, split by how long each kind of text is. */
export function thinkingShare(completionTokens: number, reasoningChars: number, otherChars: number): number {
  return reasoningChars ? Math.round((completionTokens * reasoningChars) / (reasoningChars + otherChars)) : 0;
}

/** Estimate for messages no reply has measured yet: their text and attachments (failed replies are never sent). */
export function pendingTokens(messages: Message[]): number {
  return messages.reduce((sum, m) => {
    if (m.role === 'assistant' && m.status === 'error') return sum;
    const attached = (m.attachments ?? []).reduce((total, a) => total + (a.tokens ?? (a.kind === 'image' ? 768 : 0)), 0);
    return sum + estimate(m.content) + 6 + attached;
  }, 0);
}

/**
 * `statsScale` of the latest reply on this path that recorded what its request held. With
 * `countsThinking`, only replies whose estimate included thinking count: an estimate that left it out
 * ran low for that reason alone and would inflate one that counts it.
 */
export function latestScale(path: Message[], modelId?: string, countsThinking?: boolean): number {
  const last = path.findLast(
    (m) => !!m.stats?.context && !!m.stats.promptTokens && (!modelId || m.model?.modelId === modelId) && (!countsThinking || !!m.stats.context.countsThinking),
  );
  return statsScale(last?.stats);
}

/** The summary (and a few tokens of wrapper) that stands in for everything it replaced. */
export function summaryTokens(summary: string): number {
  return estimate(summary) + 40;
}

function lastCompaction(path: Message[]): { index: number; part: CompactionPart } | null {
  for (let i = path.length - 1; i >= 0; i--) {
    const part = path[i].parts?.findLast((p): p is CompactionPart => p.type === 'compaction');
    if (part) return { index: i, part };
  }
  return null;
}

/**
 * The context size right after a compaction (/compact, or one in the middle of a turn that was then
 * stopped), when no request has measured it since: the last measurement is from before the summary and
 * would still show the old, full window. `index` is the message the summary is stored on; later
 * messages are not included in `tokens`.
 */
export function contextAfterCompaction(path: Message[]): { tokens: number; index: number } | null {
  const compaction = lastCompaction(path);
  if (!compaction || compaction.part.tokensAfter === undefined) return null;
  const { index, part } = compaction;
  const measuredAfter = path.some((m, i) => {
    if (m.role !== 'assistant' || !m.stats?.promptTokens) return false;
    if (i > index) return true;
    // The same turn: only a request sent from the compaction's round on has seen the summary.
    return i === index && !part.wholeTurn && (m.stats.measuredRound ?? part.round) >= part.round;
  });
  return measuredAfter ? null : { tokens: compaction.part.tokensAfter, index };
}

/**
 * Tokens the conversation holds now, for the indicator in the header: the last reply's measured size
 * (or the size a compaction left behind) plus an estimate for what was said since.
 */
export function contextUsedTokens(path: Message[]): number | undefined {
  const compacted = contextAfterCompaction(path);
  const from = compacted ? compacted.index : path.findLastIndex((m) => m.role === 'assistant' && measuredTokens(m.stats) !== undefined);
  const base = compacted ? compacted.tokens : from >= 0 ? measuredTokens(path[from].stats) : undefined;
  if (!base) return undefined;
  const scale = compacted ? latestScale(path) : statsScale(path[from].stats);
  return Math.round(base + pendingTokens(path.slice(from + 1)) * scale);
}

/** "132K" style counts for the compaction note and toast. */
export function formatTokens(n: number): string {
  return n >= 10_000 ? `${Math.round(n / 1000)}K` : n >= 1000 ? `${(n / 1000).toFixed(1)}K` : String(Math.round(n));
}

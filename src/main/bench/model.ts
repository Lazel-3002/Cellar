/**
 * One request to the model under test, the way Cellar itself sends one (the model's preset: load settings
 * and sampling), with everything a grader or the Speed suite needs: the text, the reasoning, tool calls
 * and timings.
 */
import type { ThinkingLevel } from '@shared/types/chat';
import type { ModelEntry } from '@shared/types/models';
import { getPreset } from '../models/presets';
import { providers } from '../providers/registry';
import type { ProviderMessage, ToolSchema } from '../providers/types';

export interface AskOptions {
  thinking: ThinkingLevel;
  maxTokens?: number;
  tools?: ToolSchema[];
  signal: AbortSignal;
  /** Stop the reply after this long (default 15 minutes); what was written so far is kept. */
  timeoutMs?: number;
}

export interface Answer {
  text: string;
  reasoning: string;
  toolCalls: Array<{ name: string; arguments: string }>;
  ms: number;
  ttftMs?: number;
  completionTokens?: number;
  tokensPerSecond?: number;
  promptTokensPerSecond?: number;
  stopReason?: string;
  /** The time limit ended the reply. */
  timedOut?: boolean;
}

export const TIME_LIMIT_MS = 15 * 60_000;
const TIME_LIMIT = 'time-limit';

/** Some servers leave <think>…</think> in the text instead of the reasoning channel. */
export function splitThinking(text: string): { text: string; reasoning: string } {
  let reasoning = '';
  const cleaned = text.replace(/<think>([\s\S]*?)(<\/think>|$)/g, (_, inner: string) => {
    reasoning += inner;
    return '';
  });
  return { text: cleaned.trim(), reasoning: reasoning.trim() };
}

export async function ask(entry: ModelEntry, messages: ProviderMessage[], options: AskOptions): Promise<Answer> {
  const preset = getPreset(entry.ref, entry.contextLength);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(TIME_LIMIT), options.timeoutMs ?? TIME_LIMIT_MS);
  const onAbort = () => controller.abort(options.signal.reason);
  options.signal.addEventListener('abort', onAbort, { once: true });
  const started = Date.now();
  let first: number | undefined;
  let text = '';
  let reasoning = '';
  const calls = new Map<string, { name: string; arguments: string }>();
  const out: Partial<Answer> = {};
  try {
    for await (const event of providers.get(entry.ref.providerId).chat({
      entry,
      messages,
      params: { ...preset.inference, maxTokens: options.maxTokens ?? preset.inference.maxTokens },
      thinking: options.thinking,
      load: preset.load,
      signal: controller.signal,
      onStatus: () => undefined,
      tools: options.tools,
    })) {
      if ((event.type === 'text' || event.type === 'reasoning' || event.type === 'tool_call') && first === undefined) first = Date.now();
      if (event.type === 'text') text += event.delta;
      else if (event.type === 'reasoning') reasoning += event.delta;
      else if (event.type === 'tool_call') {
        const call = calls.get(event.id) ?? { name: '', arguments: '' };
        if (event.name) call.name = event.name;
        call.arguments += event.argumentsDelta;
        calls.set(event.id, call);
      } else if (event.type === 'usage') {
        if (event.completionTokens) out.completionTokens = event.completionTokens;
      } else if (event.type === 'stats') {
        const s = event.stats;
        if (s.completionTokens) out.completionTokens = s.completionTokens;
        if (s.tokensPerSecond) out.tokensPerSecond = s.tokensPerSecond;
        if (s.promptTokensPerSecond) out.promptTokensPerSecond = s.promptTokensPerSecond;
      } else if (event.type === 'error') throw new Error(event.message);
      else if (event.type === 'done') out.stopReason = event.stopReason;
    }
  } catch (err) {
    // Out of time: keep what was written, and let the grader say so.
    if (controller.signal.reason === TIME_LIMIT) out.timedOut = true;
    else if (controller.signal.aborted) throw controller.signal.reason instanceof Error ? controller.signal.reason : new Error('Stopped.');
    else throw err;
  } finally {
    clearTimeout(timer);
    options.signal.removeEventListener('abort', onAbort);
  }
  const split = splitThinking(text);
  return {
    text: split.text,
    reasoning: [reasoning.trim(), split.reasoning].filter(Boolean).join('\n'),
    toolCalls: [...calls.values()],
    ms: Date.now() - started,
    ttftMs: first !== undefined ? first - started : undefined,
    ...out,
  };
}

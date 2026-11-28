/**
 * Edit: the selected text rewritten by a spoken instruction ("make it more polite", "translate it to
 * English", "turn it into a list"), with the chat model as it is loaded (`voiceChatModel`). A question
 * about the text ("what does this mean?") gets an answer instead, and nothing is replaced.
 */
import { parseEditReply, type AppStyle } from '@shared/voice-anywhere';
import { getPreset } from '../../models/presets';
import { providers } from '../../providers/registry';
import { voiceChatModel } from './model';

const TIMEOUT_MS = 120_000;

export function editPrompt(app: string, style: AppStyle, instructions = ''): string {
  const own = instructions.trim();
  return [
    `You edit text for the user. They selected some text in ${app} and told you, by voice, what to do with it.`,
    'Return only the new text that replaces the selection: no quotes around it, no explanation, no preface.',
    'Keep the language of the selection unless they ask for another one, and keep its formatting (line breaks, lists) unless the instruction changes it.',
    style === 'code' || style === 'terminal' ? 'It is code or a command: keep names and symbols exact and change only what the instruction asks.' : '',
    'If the instruction is a question about the text rather than a change to it ("what does this mean?", "is this correct?"), change nothing: reply with ANSWER: followed by a short answer.',
    own ? `Their own instructions for Voice anywhere (follow them where they apply):\n${own}` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

export interface RewriteInput {
  instruction: string;
  selection: string;
  /** The app's friendly name. */
  app: string;
  style: AppStyle;
  /** The person's own instructions for Voice anywhere. */
  instructions?: string;
  onStatus?: (status: string) => void;
}

export async function rewriteSelection(input: RewriteInput): Promise<{ kind: 'replace' | 'answer'; text: string }> {
  const entry = await voiceChatModel();
  const preset = getPreset(entry.ref, entry.contextLength);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('Rewriting took too long.')), TIMEOUT_MS);
  let text = '';
  try {
    for await (const event of providers.get(entry.ref.providerId).chat({
      entry,
      messages: [
        { role: 'system', content: editPrompt(input.app, input.style, input.instructions) },
        { role: 'user', content: `Instruction: ${input.instruction}\n\nSelected text:\n"""\n${input.selection}\n"""` },
      ],
      params: { ...preset.inference, maxTokens: Math.min(4096, Math.ceil(input.selection.length / 2) + 400) },
      thinking: 'off',
      load: preset.load,
      signal: controller.signal,
      onStatus: (status) => {
        if (status) input.onStatus?.(status);
      },
    })) {
      if (event.type === 'text') text += event.delta;
      else if (event.type === 'error') throw new Error(event.message);
    }
  } finally {
    clearTimeout(timer);
  }
  const reply = parseEditReply(text, input.selection);
  const out = reply.text.replace(/^"""\s*|\s*"""$/g, '').trim();
  if (!out) throw new Error('The model returned nothing.');
  return { kind: reply.kind, text: out };
}

/**
 * "Improve prompt": a chat model rewrites a short idea into the kind of prompt Qwen Image 2.1 follows well.
 * It runs on the CPU (no GPU layers) so the graphics memory stays with the image model; a small model like
 * gemma-4-E2B does 20–30 tokens a second there, which is plenty for one paragraph.
 */
import type { ModelRef } from '@shared/types/models';
import { getPreset } from '../models/presets';
import { providers } from '../providers/registry';
import { settings } from '../services/settings';

const SYSTEM = `You rewrite a user's request into one prompt for an image model (Qwen Image 2.1). Reply with the prompt only: no preface, no quotes, no lists, no markdown.

For a new picture: name the subject first, then the setting, composition and camera or medium, lighting, colors and mood. Put any words that must appear in the picture in double quotes, exactly as the user wrote them. Stay faithful to the request; add concrete visual detail, not new ideas. About 40 to 90 words.

For an edit: the picture being edited is <image1>, and reference pictures are <image2>, <image3> and so on. Keep it short and direct: first say what must stay unchanged, then the change, one clause per change. If the user drew marks, refer to them by color and shape ("the object circled in red"). Do not describe the whole picture.

Write in English, even when the user writes in another language, but keep quoted text in its original language.`;

export async function improvePrompt(input: { prompt: string; edit: boolean; refs: number; marked: boolean; model?: ModelRef }): Promise<string> {
  const ref = input.model ?? settings.get().defaultModel;
  if (!ref) throw new Error('Pick a chat model for Improve prompt first.');
  const entry = await providers.findModel(ref);
  if (!entry) throw new Error('That chat model is not available right now.');
  const preset = getPreset(entry.ref, entry.contextLength);
  const context = input.edit
    ? `Edit of <image1>${input.refs ? ` with ${input.refs} reference picture${input.refs === 1 ? '' : 's'} (<image2>${input.refs > 1 ? `…<image${input.refs + 1}>` : ''})` : ''}${input.marked ? '. The user drew colored marks on <image1> to show where.' : '.'}`
    : input.refs
      ? `New picture using ${input.refs} reference picture${input.refs === 1 ? '' : 's'} (<image1>${input.refs > 1 ? `…<image${input.refs}>` : ''}).`
      : 'New picture.';
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('Improve prompt took too long.')), 120_000);
  let text = '';
  try {
    for await (const event of providers.get(entry.ref.providerId).chat({
      entry,
      messages: [
        { role: 'system', content: SYSTEM },
        { role: 'user', content: `${context}\nRequest: ${input.prompt.trim()}` },
      ],
      params: { ...preset.inference, maxTokens: 400, temperature: 0.6 },
      thinking: 'off',
      load: { ...preset.load, gpuLayers: 0 },
      signal: controller.signal,
      onStatus: () => undefined,
    })) {
      if (event.type === 'text') text += event.delta;
      else if (event.type === 'error') throw new Error(event.message);
    }
  } finally {
    clearTimeout(timer);
  }
  const cleaned = text
    .replace(/<think>[\s\S]*?<\/think>/g, '')
    .replace(/^\s*(here'?s?|prompt)[^:\n]*:\s*/i, '')
    .trim()
    .replace(/^["'`]+|["'`]+$/g, '')
    .trim();
  if (!cleaned) throw new Error('The model returned nothing.');
  return cleaned;
}

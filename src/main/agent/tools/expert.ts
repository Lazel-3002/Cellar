/**
 * `ask_expert(question, files?, code?)`: a local model that is stuck asks a bigger one (usually a cloud model added
 * under Connections) for help, and gets the answer back as text. Off by default; the user picks the model, sees what
 * would be sent before every call, and the number of calls per task is capped. The expert only advises: it gets no tools.
 *
 * The local model names files and line ranges and Cellar reads them, so it does not have to write the code out again
 * (slow, and it fills its own context). The expert is asked for small fixes, not rewritten files, for the same reason.
 */
import { readFile, stat } from 'node:fs/promises';
import { z } from 'zod';
import { getPreset } from '../../models/presets';
import { providers } from '../../providers/registry';
import type { ProviderMessage } from '../../providers/types';
import { clip, defineTool, ToolError, type ToolContext } from './types';

/** Longest text sent to the expert (question, code and files together), so one call cannot upload a repository. */
export const EXPERT_MAX_CHARS = 30_000;
const MAX_FILE_BYTES = 3 * 1024 * 1024;
const MAX_FILES = 8;
const EXPERT_TIMEOUT_MS = 180_000;
const EXPERT_MAX_TOKENS = 3000;

const SYSTEM_PROMPT =
  'You are a senior engineer being consulted by a smaller AI model that works on the user\'s computer and is stuck. ' +
  'You can only see what it sent below (files come with line numbers); you cannot run code or open anything else. ' +
  'Answer directly and briefly: name the most likely cause, then give the smallest fix that works. ' +
  'Refer to line numbers and show only the lines that change, as short before/after snippets or a minimal diff. ' +
  'Do not reprint whole files or unchanged code, and do not restate the question. If you are unsure, say what to check next.';

/** Files that hold secrets are never sent, whatever the model asks for. */
const SECRET_FILE = /(^|\/)(\.env(?!\.(example|sample|template)$)(\..+)?|\.npmrc|\.netrc|\.pypirc|id_(rsa|dsa|ecdsa|ed25519)|credentials(\.json)?|secrets?\.(json|ya?ml|toml|txt)|.*\.(pem|key|p12|pfx|keystore|jks|kdbx))$/i;

/** "src/parser.ts", or "src/parser.ts:120-180" / "src/parser.ts:120" (from line 120 on). */
export function parseFileRef(ref: string): { path: string; start?: number; end?: number } {
  const match = /^(.*?):(\d+)(?:-(\d+))?$/.exec(ref.trim());
  if (!match) return { path: ref.trim() };
  return { path: match[1], start: Number(match[2]), end: match[3] ? Number(match[3]) : undefined };
}

interface Section {
  label: string;
  text: string;
}

/** One file (or a range of it) as the expert gets it: every line numbered, so its answer can point at lines. */
async function readSection(ref: string, ctx: ToolContext, budget: number): Promise<Section> {
  const { path, start, end } = parseFileRef(ref);
  if (!path) throw new ToolError('A file reference is empty. Use "path" or "path:first-last".');
  const abs = await ctx.workspace.resolve(path);
  const rel = ctx.workspace.relative(abs);
  if (SECRET_FILE.test(rel)) throw new ToolError(`${rel} looks like it holds secrets, so it is never sent to another model.`);
  const info = await stat(abs).catch(() => null);
  if (!info?.isFile()) throw new ToolError(`${rel} does not exist.`);
  if (info.size > MAX_FILE_BYTES) throw new ToolError(`${rel} is too large to read for this. Name a smaller file.`);
  const buf = await readFile(abs);
  if (buf.subarray(0, 8000).includes(0)) throw new ToolError(`${rel} is a binary file. Only text files can be sent.`);
  const lines = buf.toString('utf8').replace(/^﻿/, '').split(/\r?\n/);
  const first = start ?? 1;
  const last = Math.min(end ?? lines.length, lines.length);
  if (first > lines.length) throw new ToolError(`${rel} has only ${lines.length} lines.`);
  if (last < first) throw new ToolError(`The range ${first}-${end} in ${rel} ends before it starts.`);
  const numbered = lines
    .slice(first - 1, last)
    .map((line, i) => `${first + i}| ${line}`)
    .join('\n');
  // A whole file that does not fit is the model's cue to choose: send the part that matters.
  if (start === undefined && end === undefined && numbered.length > budget) {
    throw new ToolError(`${rel} has ${lines.length} lines (${numbered.length.toLocaleString('en-US')} characters), too much to send whole. Pick the part that matters with a line range, for example "${rel}:${Math.max(1, first)}-${Math.min(lines.length, 120)}".`);
  }
  return { label: `File ${rel}, lines ${first}-${last}`, text: clip(numbered, budget, 'shortened before sending') };
}

/** What leaves the computer, exactly as the expert gets it, and a short account of its parts. */
export async function buildExpertPayload(args: { question: string; files?: string[]; code?: string }, ctx: ToolContext): Promise<{ text: string; parts: string[] }> {
  const blocks: string[] = [args.question.trim()];
  const parts = ['the question'];
  if (args.code?.trim()) {
    blocks.push(`\`\`\`\n${args.code.trim()}\n\`\`\``);
    parts.push('pasted text');
  }
  let used = blocks.join('\n\n').length;
  const files = (args.files ?? []).filter((f) => f.trim());
  if (files.length > MAX_FILES) throw new ToolError(`At most ${MAX_FILES} files per question. Send only the ones that matter.`);
  for (const ref of files) {
    const section = await readSection(ref, ctx, Math.max(2000, EXPERT_MAX_CHARS - used));
    const block = `${section.label}\n\`\`\`\n${section.text}\n\`\`\``;
    blocks.push(block);
    used += block.length + 2;
    parts.push(section.label.replace(/^File /, ''));
  }
  return { text: clip(blocks.join('\n\n'), EXPERT_MAX_CHARS, 'shortened before sending'), parts };
}

async function expertEntry(ctx: ToolContext) {
  const ref = ctx.settings.expertModel;
  if (!ref) throw new ToolError('No expert model is chosen. The user can pick one in Settings → General → Ask a bigger model.');
  const entry = await providers.findModel(ref);
  if (!entry) throw new ToolError('The expert model is not available right now (its connection may be offline or the key rejected). Carry on without it.');
  return entry;
}

export const askExpertTool = defineTool({
  name: 'ask_expert',
  description:
    'Ask a bigger, more capable model (chosen by the user, usually in the cloud) for help when you are stuck: a bug you cannot find after a real attempt, a design you cannot settle, an error you do not understand. ' +
    'It sees only what you send: the question (with what you already tried and what you saw), and the code. Do not write the code out yourself: name the files in files, as "path" or "path:first-last" with a line range ' +
    '(for example "src/parser.ts:120-180"), and Cellar reads them for you. Pick only the part that matters. Use code only for text that is not in a file, such as an error message or log lines. ' +
    'It answers with small fixes, not rewritten files. The user sees what is sent and may refuse. Do not use it for things you can find out yourself with the file, search or web tools, or for simple tasks.',
  category: 'plan',
  input: z.object({
    question: z.string().min(1).max(4000).describe('What you need help with, plus what you already tried and what you saw.'),
    files: z.array(z.string().min(1)).max(MAX_FILES).optional().describe('Files to send, each "path" or "path:first-last" (line numbers, 1-based). Cellar reads them; do not paste their content.'),
    code: z.string().max(60_000).optional().describe('Text that is not in a file: an error message, command output, log lines.'),
  }),
  async approval(args, ctx) {
    // The user turned the confirmation off in Settings: send without asking.
    if (!ctx.settings.expertAskEachTime) return null;
    const entry = await expertEntry(ctx).catch(() => null);
    const name = entry ? `${entry.displayName} · ${entry.providerName}` : (ctx.settings.expertModel?.modelId ?? 'the expert model');
    const payload = await buildExpertPayload(args, ctx);
    return { kind: 'expert', title: `Send this to ${name}?`, preview: payload.text };
  },
  async run(args, ctx) {
    if (ctx.incognito) throw new ToolError('Incognito chats never send anything to another model.');
    if (!ctx.settings.expertEnabled) throw new ToolError('Asking a bigger model is turned off in Settings.');
    const used = ctx.task.expertCalls ?? 0;
    const limit = ctx.settings.expertMaxCalls;
    if (used >= limit) throw new ToolError(`You have already asked the expert ${used} time${used === 1 ? '' : 's'} in this task (the limit is ${limit}). Work from the answers you have.`);
    const entry = await expertEntry(ctx);
    const payload = await buildExpertPayload(args, ctx);
    ctx.task.expertCalls = used + 1;

    const messages: ProviderMessage[] = [
      { role: 'system', content: SYSTEM_PROMPT },
      { role: 'user', content: payload.text },
    ];
    const preset = getPreset(entry.ref, entry.contextLength);
    const controller = new AbortController();
    const onAbort = () => controller.abort(ctx.signal.reason);
    if (ctx.signal.aborted) onAbort();
    ctx.signal.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => controller.abort(new Error('The expert took too long to answer.')), EXPERT_TIMEOUT_MS);
    let text = '';
    try {
      for await (const event of providers.get(entry.ref.providerId).chat({
        entry,
        messages,
        params: { ...preset.inference, maxTokens: EXPERT_MAX_TOKENS },
        thinking: 'off',
        load: preset.load,
        signal: controller.signal,
        onStatus: () => undefined,
      })) {
        if (event.type === 'text') text += event.delta;
        else if (event.type === 'error') throw new ToolError(`The expert could not answer: ${event.message}`);
      }
    } catch (err) {
      if (ctx.signal.aborted) throw err;
      if (err instanceof ToolError) throw err;
      throw new ToolError(`The expert could not answer: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      clearTimeout(timer);
      ctx.signal.removeEventListener('abort', onAbort);
    }
    if (!text.trim()) throw new ToolError('The expert returned an empty answer.');
    return `${entry.displayName} says (it was sent ${payload.parts.join(', ')}; ${payload.text.length.toLocaleString('en-US')} characters):\n\n${clip(text.trim(), ctx.maxResultChars, 'the answer was longer than fits')}\n\n(The expert only advises. Check its suggestion against the real code before relying on it, and apply it with edit_file or multi_edit rather than rewriting the file.)`;
  },
});

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TaskState } from '../../src/shared/types/agent';
import type { AppSettings } from '../../src/shared/types/settings';
import type { ChatRequest } from '../../src/main/providers/types';
import type { ToolContext } from '../../src/main/agent/tools';
import { Workspace } from '../../src/main/agent/workspace';

const sent: ChatRequest[] = [];
let reply: Array<{ type: string; [key: string]: unknown }> = [];
let found = true;

vi.mock('../../src/main/providers/registry', () => ({
  providers: {
    findModel: async (ref: { providerId: string; modelId: string }) => (found ? { ref, displayName: 'Big Model', providerName: 'Cloud', contextLength: 128_000 } : null),
    get: () => ({
      async *chat(request: ChatRequest) {
        sent.push(request);
        for (const event of reply) yield event;
      },
    }),
  },
}));
vi.mock('../../src/main/models/presets', () => ({ getPreset: () => ({ inference: { temperature: 0.2 }, load: {} }) }));

const { askExpertTool, buildExpertPayload, parseFileRef, EXPERT_MAX_CHARS } = await import('../../src/main/agent/tools/expert');

let root: string;
let workspace: Workspace;

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'cellar-expert-'));
  await mkdir(join(root, 'src'), { recursive: true });
  await writeFile(join(root, 'src', 'parser.ts'), Array.from({ length: 200 }, (_, i) => `line ${i + 1}`).join('\n'));
  await writeFile(join(root, 'src', 'big.ts'), Array.from({ length: 5000 }, (_, i) => `const value${i} = ${i};`).join('\n'));
  await writeFile(join(root, '.env'), 'API_KEY=secret');
  await writeFile(join(root, 'cert.pem'), 'secret');
  await writeFile(join(root, 'photo.bin'), Buffer.from([1, 0, 2, 0]));
  workspace = await Workspace.open(root);
});

afterAll(() => rm(root, { recursive: true, force: true }));

function context(settings: Partial<AppSettings> = {}, extra: Partial<ToolContext> = {}): ToolContext {
  const task = { folder: null, workDir: '', permissionMode: 'ask', status: 'running', todos: [], files: [], sources: [], allowCommands: false, allowedDomains: [], steps: 0, maxSteps: 40 } as TaskState;
  return {
    workspace,
    task,
    settings: { expertEnabled: true, expertModel: { providerId: 'cloud', modelId: 'big' }, expertAskEachTime: true, expertMaxCalls: 2, ...settings } as AppSettings,
    signal: new AbortController().signal,
    maxResultChars: 20_000,
    ...extra,
  } as ToolContext;
}

const args = (extra: Record<string, unknown> = {}) => askExpertTool.input.parse({ question: 'Why does it crash?', code: 'const x = a.b;', ...extra });

beforeEach(() => {
  sent.length = 0;
  found = true;
  reply = [{ type: 'text', delta: 'Check ' }, { type: 'text', delta: 'a for null.' }, { type: 'done', stopReason: 'stop' }];
});

describe('ask_expert', () => {
  it('shows exactly what would be sent, naming the model, and does not ask when the user turned asking off', async () => {
    const card = await askExpertTool.approval!(args(), context());
    expect(card).toMatchObject({ kind: 'expert', title: 'Send this to Big Model · Cloud?' });
    expect(card?.preview).toBe('Why does it crash?\n\n```\nconst x = a.b;\n```');
    expect(await askExpertTool.approval!(args(), context({ expertAskEachTime: false }))).toBeNull();
  });

  it('sends the question and code to the chosen model, with no tools, and returns its answer', async () => {
    const out = await askExpertTool.run(args(), context());
    expect(out).toContain('Big Model says (it was sent the question, pasted text; 42 characters):');
    expect(out).toContain('Check a for null.');
    expect(sent).toHaveLength(1);
    expect(sent[0].tools).toBeUndefined();
    expect(sent[0].entry.ref).toEqual({ providerId: 'cloud', modelId: 'big' });
    expect(sent[0].messages.map((m) => m.role)).toEqual(['system', 'user']);
    expect(sent[0].messages[1].content).toContain('const x = a.b;');
  });

  it('stops after the calls per task the user allows', async () => {
    const ctx = context();
    await askExpertTool.run(args(), ctx);
    await askExpertTool.run(args(), ctx);
    await expect(askExpertTool.run(args(), ctx)).rejects.toThrow(/already asked the expert 2 times in this task \(the limit is 2\)/);
    expect(sent).toHaveLength(2);
  });

  it('never sends from an incognito chat or when it is switched off', async () => {
    await expect(askExpertTool.run(args(), context({}, { incognito: true }))).rejects.toThrow(/Incognito/);
    await expect(askExpertTool.run(args(), context({ expertEnabled: false }))).rejects.toThrow(/turned off/);
    expect(sent).toHaveLength(0);
  });

  it('reports a missing model, an unreachable one and a provider error as ordinary tool errors', async () => {
    await expect(askExpertTool.run(args(), context({ expertModel: null }))).rejects.toThrow(/No expert model/);
    found = false;
    await expect(askExpertTool.run(args(), context())).rejects.toThrow(/not available right now/);
    found = true;
    reply = [{ type: 'error', message: '401 bad key' }];
    await expect(askExpertTool.run(args(), context())).rejects.toThrow(/could not answer: 401 bad key/);
    reply = [{ type: 'done', stopReason: 'stop' }];
    await expect(askExpertTool.run(args(), context())).rejects.toThrow(/empty answer/);
  });

  it('clips what it sends so one call cannot upload a repository', async () => {
    const { text } = await buildExpertPayload({ question: 'q', code: 'x'.repeat(100_000) }, context());
    expect(text.length).toBeLessThan(EXPERT_MAX_CHARS + 200);
    expect(text).toContain('shortened before sending');
  });
});

describe('ask_expert files', () => {
  it('reads "path:first-last" references', () => {
    expect(parseFileRef('src/a.ts')).toEqual({ path: 'src/a.ts' });
    expect(parseFileRef('src/a.ts:12-40')).toEqual({ path: 'src/a.ts', start: 12, end: 40 });
    expect(parseFileRef('src/a.ts:12')).toEqual({ path: 'src/a.ts', start: 12, end: undefined });
    expect(parseFileRef('C:\\work\\a.ts')).toEqual({ path: 'C:\\work\\a.ts' });
  });

  it('reads the named lines itself, numbered, so the model does not have to write the code out', async () => {
    const { text, parts } = await buildExpertPayload({ question: 'Why?', files: ['src/parser.ts:10-12'] }, context());
    expect(text).toBe('Why?\n\nFile src/parser.ts, lines 10-12\n```\n10| line 10\n11| line 11\n12| line 12\n```');
    expect(parts).toEqual(['the question', 'src/parser.ts, lines 10-12']);
  });

  it('shows the same text on the approval card as it sends, and the model never typed the code', async () => {
    const args = askExpertTool.input.parse({ question: 'Why?', files: ['src/parser.ts:1-2'] });
    const card = await askExpertTool.approval!(args, context());
    expect(card?.preview).toContain('1| line 1\n2| line 2');
    await askExpertTool.run(args, context());
    expect(sent[0].messages[1].content).toBe(card?.preview);
    expect(sent[0].messages[0].content).toMatch(/smallest fix/);
  });

  it('sends a whole small file, clips a range to the file, and combines files with pasted text', async () => {
    const { text } = await buildExpertPayload({ question: 'q', code: 'TypeError: x', files: ['src/parser.ts:198-500'] }, context());
    expect(text).toContain('TypeError: x');
    expect(text).toContain('lines 198-200');
    expect(text).toContain('200| line 200');
    const whole = await buildExpertPayload({ question: 'q', files: ['src/parser.ts'] }, context());
    expect(whole.text).toContain('lines 1-200');
  });

  it('asks the model to pick a range when a whole file is too big to send', async () => {
    await expect(buildExpertPayload({ question: 'q', files: ['src/big.ts'] }, context())).rejects.toThrow(/5000 lines.*line range, for example "src\/big\.ts:1-120"/);
    const ranged = await buildExpertPayload({ question: 'q', files: ['src/big.ts:100-110'] }, context());
    expect(ranged.text).toContain('100| const value99 = 99;');
  });

  it('never sends secrets, binaries, missing files or anything outside the working folder', async () => {
    const ctx = context();
    await expect(buildExpertPayload({ question: 'q', files: ['.env'] }, ctx)).rejects.toThrow(/secrets/);
    await expect(buildExpertPayload({ question: 'q', files: ['cert.pem'] }, ctx)).rejects.toThrow(/secrets/);
    await expect(buildExpertPayload({ question: 'q', files: ['photo.bin'] }, ctx)).rejects.toThrow(/binary/);
    await expect(buildExpertPayload({ question: 'q', files: ['nope.ts'] }, ctx)).rejects.toThrow(/does not exist/);
    await expect(buildExpertPayload({ question: 'q', files: ['src/parser.ts:500'] }, ctx)).rejects.toThrow(/only 200 lines/);
    await expect(buildExpertPayload({ question: 'q', files: ['src/parser.ts:20-10'] }, ctx)).rejects.toThrow(/ends before it starts/);
    await expect(buildExpertPayload({ question: 'q', files: ['../outside.txt'] }, ctx)).rejects.toThrow();
    await expect(buildExpertPayload({ question: 'q', files: Array.from({ length: 9 }, () => 'src/parser.ts:1-2') }, ctx)).rejects.toThrow(/At most 8 files/);
    expect(sent).toHaveLength(0);
  });
});

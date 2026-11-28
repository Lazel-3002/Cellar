/**
 * "Use memory" off means off: no model reads, saves, changes or deletes memory — not through the tool
 * list, the system prompt, a tool it names anyway, the background memory pass, /update-memory or the
 * Customize edit box — and the switch takes effect mid-run. Also: memory notices in the transcript.
 * Runs on a temporary profile and an in-memory database with a scripted fake model; nothing real is touched.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { AgentPart, MemoryPart, ToolPart } from '../../src/shared/types/agent';
import type { Message, StreamEvent } from '../../src/shared/types/chat';
import type { ModelEntry } from '../../src/shared/types/models';
import type { ProviderStatus } from '../../src/shared/types/providers';

process.env.CELLAR_HOME = join(tmpdir(), `cellar-memory-off-home-${process.pid}`);

const { initPaths } = await import('../../src/main/system/paths');
const { closeDatabase, openDatabase } = await import('../../src/main/db/client');
const { settings } = await import('../../src/main/services/settings');
const { providers } = await import('../../src/main/providers/registry');
const { chat } = await import('../../src/main/chat/orchestrator');
const memory = await import('../../src/main/customize/memory');
const memoryAuto = await import('../../src/main/customize/memory-auto');
const { editMemoryWithText } = await import('../../src/main/customize/memory-edit');
const { listMemoryTopics, upsertMemoryTopic, clearMemoryTopics } = await import('../../src/main/customize/memory-topics');
const { assistantContext, liveSections } = await import('../../src/main/customize/context');
const { extraTools } = await import('../../src/main/agent/tools');
const { rememberTool, forgetTool } = await import('../../src/main/agent/tools/extra');
const { buildTaskHistory, transcriptForSummary } = await import('../../src/main/agent/history');
type ChatRequest = import('../../src/main/providers/types').ChatRequest;
type Provider = import('../../src/main/providers/types').Provider;
type ToolContext = import('../../src/main/agent/tools').ToolContext;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

class FakeProvider implements Provider {
  readonly id = 'fake';
  readonly kind = 'openai' as const;
  readonly name = 'Fake';
  readonly canManageModels = false;
  readonly canDownload = false;
  requests: ChatRequest[] = [];
  script: (req: ChatRequest) => StreamEvent[] = () => [{ type: 'text', delta: 'ok' }];
  async status(): Promise<ProviderStatus> {
    return { id: this.id, kind: this.kind, name: this.name, baseUrl: '', state: 'online', canManageModels: false, canDownload: false };
  }
  async listModels(): Promise<ModelEntry[]> {
    return [];
  }
  async *chat(req: ChatRequest): AsyncGenerator<StreamEvent> {
    this.requests.push(req);
    for (const event of this.script(req)) {
      await sleep(1);
      yield event;
    }
    yield { type: 'done', stopReason: 'stop' };
  }
}

const fake = new FakeProvider();
const entry: ModelEntry = {
  ref: { providerId: 'fake', modelId: 'memory-test' },
  providerKind: 'openai',
  providerName: 'Fake',
  displayName: 'Fake Memory Model',
  contextLength: 32768,
  capabilities: { vision: false, tools: true, reasoning: false, embedding: false },
  reasoningStyle: 'none',
  loaded: true,
};
let userData: string;

async function waitFor<T>(fn: () => T | undefined | false, timeout = 15_000): Promise<T> {
  const start = Date.now();
  for (;;) {
    const value = fn();
    if (value) return value;
    if (Date.now() - start > timeout) throw new Error('Timed out waiting');
    await sleep(20);
  }
}

const message = (conversationId: string, messageId: string) => chat.getConversation(conversationId).messages.find((m) => m.id === messageId)!;
const finished = (conversationId: string, messageId: string) =>
  waitFor(() => {
    const m = message(conversationId, messageId);
    return m.status !== 'streaming' ? m : undefined;
  });
const toolParts = (parts: AgentPart[] | undefined) => (parts ?? []).filter((p): p is ToolPart => p.type === 'tool');
const memoryParts = (parts: AgentPart[] | undefined) => (parts ?? []).filter((p): p is MemoryPart => p.type === 'memory');
const toolTurns = (req: ChatRequest) => req.messages.filter((m) => m.role === 'tool').length;
const toolNames = (req: ChatRequest) => (req.tools ?? []).map((t) => t.name);
const systemOf = (req: ChatRequest) => String(req.messages[0].content);
const call = (id: string, name: string, args: unknown): StreamEvent => ({ type: 'tool_call', id, name, argumentsDelta: JSON.stringify(args) });

async function send(content: string) {
  return chat.send({ content, attachmentIds: [], model: entry.ref, thinking: 'off' });
}

/** A minimal tool context for calling a memory tool directly. */
function toolContext(overrides: Partial<ToolContext> = {}): ToolContext {
  return {
    settings: settings.get(),
    signal: new AbortController().signal,
    maxResultChars: 10_000,
    knownUrls: new Set(),
    recordFile: () => undefined,
    recordSource: () => undefined,
    setTodos: () => undefined,
    conversationId: 'conv-test',
    ...overrides,
  } as unknown as ToolContext;
}

beforeAll(async () => {
  userData = await mkdtemp(join(tmpdir(), 'cellar-memory-off-data-'));
  initPaths(userData, userData);
  closeDatabase();
  openDatabase(':memory:');
  settings.update({ autoTitle: false, followUps: false, coworkNotifications: false, defaultModel: entry.ref });
  (providers as unknown as { get: (id: string) => Provider }).get = () => fake;
  (providers as unknown as { findModel: () => Promise<ModelEntry> }).findModel = async () => entry;
});

afterAll(async () => {
  chat.stopAll();
  await rm(userData, { recursive: true, force: true }).catch(() => undefined);
  await rm(process.env.CELLAR_HOME!, { recursive: true, force: true }).catch(() => undefined);
});

beforeEach(() => {
  fake.requests = [];
  fake.script = () => [{ type: 'text', delta: 'ok' }];
  memory.clearMemories();
  clearMemoryTopics();
  // Web search keeps chats on the tool loop when memory is off, so the tool list can be checked.
  settings.update({ memoryEnabled: true, generateMemoryFromChats: false, chatWebSearch: true, searchPastChats: false, chatReferenceEnabled: false });
});

describe('memory off: what the model is offered and shown', () => {
  it('offers no memory tools anywhere extraTools is used, and incognito never gets them', async () => {
    const base = { skills: false, readOnly: false };
    const names = async (memoryEnabled: boolean, incognito = false) =>
      (await extraTools({ ...base, incognito, settings: { ...settings.get(), memoryEnabled } })).map((t) => t.name);
    expect(await names(true)).toEqual(expect.arrayContaining(['remember', 'forget']));
    expect(await names(false)).not.toEqual(expect.arrayContaining(['remember']));
    expect(await names(false)).not.toContain('forget');
    expect(await names(true, true)).not.toContain('remember');
  });

  it('keeps memory out of the system prompt, and drops it from a long run once memory is turned off', async () => {
    memory.addMemory('The user lives in Ankara.');
    const on = await assistantContext({ settings: { ...settings.get(), memoryEnabled: true }, incognito: false, tools: true, query: 'where do I live' });
    expect(on.memory).toContain('Ankara');
    expect(on.sections.join('\n')).toContain('Ankara');
    const off = await assistantContext({ settings: { ...settings.get(), memoryEnabled: false }, incognito: false, tools: true, query: 'where do I live' });
    expect(off.memory).toBeUndefined();
    expect(off.sections.join('\n')).not.toContain('Ankara');

    expect(liveSections(on, false).join('\n')).toContain('Ankara');
    settings.update({ memoryEnabled: false });
    expect(liveSections(on, false).join('\n')).not.toContain('Ankara');
    expect(liveSections(on, true).join('\n')).not.toContain('Ankara');
  });
});

describe('memory off: execution-time enforcement', () => {
  it('refuses remember and forget when called directly with memory off, even with a stale "on" snapshot', async () => {
    const kept = memory.addMemory('The user lives in Ankara.');
    const snapshot = settings.get(); // memory on
    settings.update({ memoryEnabled: false });
    const ctx = toolContext({ settings: snapshot });
    await expect(rememberTool.run({ content: 'The user likes tea.' }, ctx)).rejects.toThrow(/Memory is turned off/);
    await expect(forgetTool.run({ memory: 'Ankara' }, ctx)).rejects.toThrow(/Memory is turned off/);
    expect(memory.listMemories().map((m) => m.id)).toEqual([kept.id]);
  });

  it('a chat with memory off neither offers nor runs remember/forget when the model names them anyway', async () => {
    memory.addMemory('The user lives in Ankara.');
    upsertMemoryTopic({ category: 'you', title: 'Profile', content: 'Lives in Ankara, likes tea.' });
    settings.update({ memoryEnabled: false });
    fake.script = (req) =>
      toolTurns(req) === 0
        ? [call('a', 'remember', { content: 'The user likes coffee.' }), call('b', 'forget', { memory: 'Ankara' }), call('c', 'save_memory', { content: 'x' }), call('d', 'forget', { memory: 'Profile' })]
        : [{ type: 'text', delta: 'Done.' }];
    const { conversationId, assistantMessageId } = await send('Remember that I like coffee and forget where I live.');
    const done = await finished(conversationId, assistantMessageId);

    expect(done.status).toBe('complete');
    for (const req of fake.requests) {
      expect(toolNames(req)).not.toContain('remember');
      expect(toolNames(req)).not.toContain('forget');
      expect(systemOf(req)).not.toContain('Ankara');
      expect(systemOf(req)).not.toContain('<memory>');
    }
    const calls = toolParts(done.parts);
    expect(calls.map((c) => c.status)).toEqual(['error', 'error', 'error', 'error']);
    for (const c of calls) expect(c.error).toMatch(/Memory is turned off/);
    expect(memory.listMemories().map((m) => m.content)).toEqual(['The user lives in Ankara.']);
    expect(listMemoryTopics().map((t) => t.title)).toEqual(['Profile']);
    expect(memoryParts(done.parts)).toEqual([]);
  });

  it('turning memory off mid-run refuses the pending call and withdraws the tools and the memory block next round', async () => {
    memory.addMemory('The user lives in Ankara.');
    fake.script = (req) => {
      if (toolTurns(req) === 0) {
        // The user flips the switch while the model is still writing its tool call.
        settings.update({ memoryEnabled: false });
        return [call('a', 'remember', { content: 'The user likes coffee.' })];
      }
      return [{ type: 'text', delta: 'Okay.' }];
    };
    const { conversationId, assistantMessageId } = await send('Where do I live? Also remember I like coffee.');
    const done = await finished(conversationId, assistantMessageId);

    expect(fake.requests).toHaveLength(2);
    const [first, second] = fake.requests;
    expect(toolNames(first)).toContain('remember');
    expect(systemOf(first)).toContain('Ankara');
    expect(toolParts(done.parts)[0]).toMatchObject({ name: 'remember', status: 'error', error: expect.stringMatching(/Memory is turned off/) });
    expect(toolNames(second)).not.toContain('remember');
    expect(toolNames(second)).not.toContain('forget');
    expect(systemOf(second)).not.toContain('Ankara');
    expect(memory.listMemories().map((m) => m.content)).toEqual(['The user lives in Ankara.']);
  });

  it('the next turn after turning memory off goes without memory tools and memory context', async () => {
    memory.addMemory('The user lives in Ankara.');
    const first = await send('Hi');
    await finished(first.conversationId, first.assistantMessageId);
    expect(toolNames(fake.requests[0])).toContain('remember');
    expect(systemOf(fake.requests[0])).toContain('Ankara');

    settings.update({ memoryEnabled: false });
    fake.requests = [];
    const second = await chat.send({ conversationId: first.conversationId, content: 'Where do I live?', attachmentIds: [], model: entry.ref, thinking: 'off' });
    await finished(first.conversationId, second.assistantMessageId);
    expect(toolNames(fake.requests[0])).not.toContain('remember');
    expect(systemOf(fake.requests[0])).not.toContain('Ankara');
  });
});

describe('memory off: background and model-assisted writes', () => {
  async function finishedChat(content: string): Promise<string> {
    fake.script = () => [{ type: 'text', delta: 'Noted.' }];
    const { conversationId, assistantMessageId } = await send(content);
    await finished(conversationId, assistantMessageId);
    return conversationId;
  }
  const EXTRACTION = '{"upserts": [{"category": "you", "title": "Profile", "content": "Manages a warehouse in Ankara."}], "removals": []}';

  it('"Generate memory from chats" does nothing while "Use memory" is off, and the model is never asked', async () => {
    const conversationId = await finishedChat('I manage a warehouse in Ankara.');
    settings.update({ memoryEnabled: false, generateMemoryFromChats: true });
    fake.requests = [];
    fake.script = () => [{ type: 'text', delta: EXTRACTION }];
    expect(await memoryAuto.runAutoMemory(conversationId)).toEqual({ saved: [], removed: [], reason: 'turned-off' });
    expect(await memoryAuto.updateMemoryFromConversation(conversationId)).toEqual({ saved: [], removed: [], reason: 'turned-off' });
    expect(fake.requests).toHaveLength(0);
    expect(listMemoryTopics()).toEqual([]);
  });

  it('memory turned off while the extraction runs: nothing is written', async () => {
    const conversationId = await finishedChat('I manage a warehouse in Ankara.');
    settings.update({ generateMemoryFromChats: true });
    fake.script = () => {
      settings.update({ memoryEnabled: false });
      return [{ type: 'text', delta: EXTRACTION }];
    };
    expect(await memoryAuto.runAutoMemory(conversationId)).toMatchObject({ saved: [], reason: 'turned-off' });
    expect(listMemoryTopics()).toEqual([]);
  });

  it('the Customize edit box will not let a model change memory while it is off', async () => {
    upsertMemoryTopic({ category: 'you', title: 'Profile', content: 'Lives in Ankara.' });
    settings.update({ memoryEnabled: false });
    fake.requests = [];
    fake.script = () => [{ type: 'text', delta: '{"upsertTopics": [], "removeTopics": ["Profile"], "removeMemories": [], "reply": "Removed."}' }];
    await expect(editMemoryWithText('Forget my profile')).rejects.toThrow(/Memory is turned off/);
    expect(fake.requests).toHaveLength(0);
    expect(listMemoryTopics().map((t) => t.title)).toEqual(['Profile']);
  });
});

describe('memory notices', () => {
  it('shows created and deleted notices on the turn, persists them, and never sends them to the model', async () => {
    const old = memory.addMemory('The user lives in Ankara.');
    fake.script = (req) => {
      switch (toolTurns(req)) {
        case 0:
          return [call('a', 'remember', { content: 'The user likes coffee.' })];
        case 1:
          return [call('b', 'forget', { memory: 'Ankara' })];
        default:
          return [{ type: 'text', delta: 'Saved and forgotten.' }];
      }
    };
    const { conversationId, assistantMessageId } = await send('Remember I like coffee, and forget where I live.');
    const done = await finished(conversationId, assistantMessageId);
    expect(done.status).toBe('complete');

    const saved = memory.listMemories().find((m) => m.content === 'The user likes coffee.')!;
    expect(saved).toBeDefined();
    expect(memoryParts(done.parts).map((p) => [p.action, p.target, p.memoryId, p.label])).toEqual([
      ['created', 'note', saved.id, 'The user likes coffee.'],
      ['deleted', 'note', old.id, 'The user lives in Ankara.'],
    ]);
    // Persisted: a fresh read from the store (as when the chat is reopened) still has them.
    expect(memoryParts(chat.getConversation(conversationId).messages.find((m) => m.id === assistantMessageId)!.parts)).toHaveLength(2);
    // Not part of the reply text.
    expect(done.content).toBe('Saved and forgotten.');

    // Never in what the model is sent: rebuild the history for a next turn and the summary transcript.
    const NOTICE = 'NOTICE-LABEL-ONLY-IN-THE-UI';
    const branch: Message[] = chat.getConversation(conversationId).messages.map((m) =>
      m.id === assistantMessageId ? { ...m, parts: (m.parts ?? []).map((p) => (p.type === 'memory' ? { ...p, label: NOTICE } : p)) } : m,
    );
    const history = await buildTaskHistory(branch, { protocol: 'native', vision: false, trimOldResults: false });
    expect(JSON.stringify(history)).not.toContain(NOTICE);
    expect(transcriptForSummary(branch, 'none', Infinity, 50_000)).not.toContain(NOTICE);
    const text = await buildTaskHistory(branch, { protocol: 'text', vision: false, trimOldResults: false });
    expect(JSON.stringify(text)).not.toContain(NOTICE);
  });

  it('no notice when remember finds the fact already saved', async () => {
    memory.addMemory('The user likes coffee.');
    fake.script = (req) => (toolTurns(req) === 0 ? [call('a', 'remember', { content: 'The user likes coffee.' })] : [{ type: 'text', delta: 'Already known.' }]);
    const { conversationId, assistantMessageId } = await send('Remember I like coffee.');
    const done = await finished(conversationId, assistantMessageId);
    expect(memoryParts(done.parts)).toEqual([]);
  });

  it('the background memory pass adds created / updated / deleted notices to the latest finished reply', async () => {
    settings.update({ memoryEnabled: false }); // a plain reply (no tool loop), so its text becomes parts
    settings.update({ chatWebSearch: false });
    fake.script = () => [{ type: 'text', delta: 'Noted.' }];
    const { conversationId, assistantMessageId } = await send('I manage a warehouse in Ankara.');
    const reply = await finished(conversationId, assistantMessageId);
    expect(reply.parts).toBeUndefined();

    settings.update({ memoryEnabled: true });
    const stale = upsertMemoryTopic({ category: 'topic', title: 'Old Hobby', content: 'Used to collect stamps.' });
    fake.script = () => [{ type: 'text', delta: '{"upserts": [{"category": "you", "title": "Profile", "content": "Manages a warehouse in Ankara."}], "removals": [{"category": "topic", "title": "Old Hobby", "reason": "obsolete"}]}' }];
    expect(await memoryAuto.updateMemoryFromConversation(conversationId)).toEqual({ saved: ['Profile'], removed: ['Old Hobby'] });

    const after = message(conversationId, assistantMessageId);
    const profile = listMemoryTopics().find((t) => t.title === 'Profile')!;
    expect(memoryParts(after.parts).map((p) => [p.action, p.target, p.memoryId, p.automatic])).toEqual([
      ['deleted', 'topic', stale.id, true],
      ['created', 'topic', profile.id, true],
    ]);
    // The reply still reads the same.
    expect(after.content).toBe('Noted.');
    expect((after.parts ?? []).filter((p) => p.type === 'text').map((p) => (p as { text: string }).text)).toEqual(['Noted.']);

    fake.script = () => [{ type: 'text', delta: '{"upserts": [{"category": "you", "title": "Profile", "content": "Manages a warehouse in Ankara and prefers metric units."}], "removals": []}' }];
    await memoryAuto.updateMemoryFromConversation(conversationId);
    expect(memoryParts(message(conversationId, assistantMessageId).parts).at(-1)).toMatchObject({ action: 'updated', target: 'topic', memoryId: profile.id });
  });
});

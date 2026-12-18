import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import JSZip from 'jszip';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentPart, ToolPart } from '../../src/shared/types/agent';
import type { StreamEvent } from '../../src/shared/types/chat';
import type { ModelEntry } from '../../src/shared/types/models';
import type { ProviderStatus } from '../../src/shared/types/providers';

process.env.CELLAR_HOME = join(tmpdir(), `cellar-runner-home-${process.pid}`);

const { initPaths } = await import('../../src/main/system/paths');
const { closeDatabase, openDatabase } = await import('../../src/main/db/client');
const { settings } = await import('../../src/main/services/settings');
const { providers } = await import('../../src/main/providers/registry');
const { chat } = await import('../../src/main/chat/orchestrator');
const { COMPACTION_SYSTEM } = await import('../../src/main/agent/prompt');
const { snapshotChangeSet, snapshotDiscardFile } = await import('../../src/main/code/changes-files');
type ChatRequest = import('../../src/main/providers/types').ChatRequest;
type Provider = import('../../src/main/providers/types').Provider;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Script = (req: ChatRequest) => StreamEvent[];

class FakeProvider implements Provider {
  readonly id = 'fake';
  readonly kind = 'openai' as const;
  readonly name = 'Fake';
  readonly canManageModels = false;
  readonly canDownload = false;
  requests: ChatRequest[] = [];
  script: Script = () => [{ type: 'text', delta: 'ok' }];

  async status(): Promise<ProviderStatus> {
    return { id: this.id, kind: this.kind, name: this.name, baseUrl: '', state: 'online', canManageModels: false, canDownload: false };
  }
  async listModels(): Promise<ModelEntry[]> {
    return [];
  }
  async *chat(req: ChatRequest): AsyncGenerator<StreamEvent> {
    this.requests.push(req);
    for (const event of this.script(req)) {
      if (req.signal.aborted) throw req.signal.reason;
      await sleep(1);
      yield event;
    }
    yield { type: 'done', stopReason: 'stop' };
  }
}

const fake = new FakeProvider();
let root: string;
let userData: string;

function entry(overrides: Partial<ModelEntry> = {}): ModelEntry {
  return {
    ref: { providerId: 'fake', modelId: 'agent' },
    providerKind: 'openai',
    providerName: 'Fake',
    displayName: 'Fake Agent',
    contextLength: 32768,
    capabilities: { vision: false, tools: true, reasoning: false, embedding: false },
    reasoningStyle: 'none',
    loaded: true,
    ...overrides,
  };
}

let currentEntry = entry();
const call = (name: string, args: unknown, id = `c${Math.random()}`): StreamEvent => ({ type: 'tool_call', id, name, argumentsDelta: JSON.stringify(args) });
const toolTurns = (req: ChatRequest) => req.messages.filter((m) => m.role === 'tool').length;
const lastTool = (req: ChatRequest) => [...req.messages].reverse().find((m) => m.role === 'tool');

async function waitFor<T>(fn: () => T | undefined | false, timeout = 10_000): Promise<T> {
  const start = Date.now();
  for (;;) {
    const value = fn();
    if (value) return value;
    if (Date.now() - start > timeout) throw new Error('Timed out waiting');
    await sleep(20);
  }
}

async function startTask(content: string, permissionMode: 'ask' | 'auto-edits' | 'plan', folder: string | null = root) {
  const result = await chat.send({ content, attachmentIds: [], model: currentEntry.ref, thinking: 'off', task: { folder, permissionMode } });
  return result;
}

function message(conversationId: string, messageId: string) {
  return chat.getConversation(conversationId).messages.find((m) => m.id === messageId)!;
}

async function finished(conversationId: string, messageId: string) {
  return waitFor(() => {
    const m = message(conversationId, messageId);
    return m.status !== 'streaming' ? m : undefined;
  });
}

const tools = (parts: AgentPart[] | undefined) => (parts ?? []).filter((p): p is ToolPart => p.type === 'tool');

beforeAll(async () => {
  userData = await mkdtemp(join(tmpdir(), 'cellar-runner-data-'));
  root = await mkdtemp(join(tmpdir(), 'cellar-runner-ws-'));
  initPaths(userData, userData);
  closeDatabase();
  openDatabase(':memory:');
  settings.update({ autoTitle: false, coworkNotifications: false });
  (providers as unknown as { get: (id: string) => Provider }).get = () => fake;
  (providers as unknown as { findModel: () => Promise<ModelEntry> }).findModel = async () => currentEntry;
});

afterAll(async () => {
  chat.stopAll();
  await rm(root, { recursive: true, force: true });
  await rm(userData, { recursive: true, force: true }).catch(() => undefined);
  await rm(process.env.CELLAR_HOME!, { recursive: true, force: true }).catch(() => undefined);
});

beforeEach(() => {
  fake.requests = [];
  currentEntry = entry();
  settings.update({ coworkMaxSteps: 40, coworkWebAccess: true, autoCompact: true, autoCompactThreshold: 80 });
});

describe('TaskRunner', () => {
  it('plans, reads, writes and reports back with native tool calls', async () => {
    await writeFile(join(root, 'notes.md'), '- milk\n- bread\n');
    fake.script = (req) => {
      switch (toolTurns(req)) {
        case 0:
          return [{ type: 'text', delta: "I'll read your notes." }, call('todo_write', { todos: [{ content: 'Read notes', status: 'in_progress' }, { content: 'Write list', status: 'pending' }] }), call('read_file', { path: 'notes.md' })];
        case 2:
          return [call('write_file', { path: 'shopping/list.md', content: '# Shopping\n- milk\n- bread\n' })];
        default:
          return [{ type: 'text', delta: 'Created shopping/list.md with 2 items.' }];
      }
    };
    const { conversationId, assistantMessageId } = await startTask('Make a shopping list from my notes', 'auto-edits');
    const done = await finished(conversationId, assistantMessageId);
    expect(done.status).toBe('complete');
    expect(await readFile(join(root, 'shopping', 'list.md'), 'utf8')).toContain('- bread');
    expect(tools(done.parts).map((t) => [t.name, t.status])).toEqual([
      ['todo_write', 'done'],
      ['read_file', 'done'],
      ['write_file', 'done'],
    ]);
    expect(done.content).toBe("I'll read your notes.\n\nCreated shopping/list.md with 2 items.");
    const conversation = chat.getConversation(conversationId).conversation;
    expect(conversation.kind).toBe('task');
    expect(conversation.task).toMatchObject({ status: 'done', files: [{ path: 'shopping/list.md', action: 'created' }], todos: [{ content: 'Read notes' }, { content: 'Write list' }] });

    // Second request: the read result went back to the model as a tool message with the file content.
    const second = fake.requests[1];
    expect(second.tools?.map((t) => t.name)).toContain('write_file');
    expect(second.messages[0].content).toContain(`Working folder: ${root}`);
    expect(second.messages.find((m) => m.role === 'tool' && m.toolName === 'read_file')?.content).toContain('- milk');
  });

  it('waits for approval in ask mode and passes a denial back to the model', async () => {
    fake.script = (req) =>
      toolTurns(req) === 0 ? [call('write_file', { path: 'denied.txt', content: 'nope' })] : [{ type: 'text', delta: `Understood: ${lastTool(req)?.content}` }];
    const { conversationId, assistantMessageId } = await startTask('Write a file', 'ask');
    const pending = await waitFor(() => tools(message(conversationId, assistantMessageId).parts).find((t) => t.status === 'awaiting-approval'));
    expect(pending.approval).toMatchObject({ kind: 'write', title: 'Create denied.txt' });
    expect(chat.getConversation(conversationId).conversation.task?.status).toBe('waiting');
    chat.approve(assistantMessageId, pending.id, { action: 'deny', feedback: 'Put it in notes instead' });
    const done = await finished(conversationId, assistantMessageId);
    expect(tools(done.parts)[0]).toMatchObject({ status: 'denied', feedback: 'Put it in notes instead' });
    expect(done.content).toContain('The user denied this action. Their note: "Put it in notes instead"');
    await expect(readFile(join(root, 'denied.txt'))).rejects.toThrow();
  });

  it('switches to auto-accept edits after "allow all" and stops cleanly while waiting', async () => {
    fake.script = (req) => {
      const n = toolTurns(req);
      if (n === 0) return [call('write_file', { path: 'one.txt', content: '1' })];
      if (n === 1) return [call('write_file', { path: 'two.txt', content: '2' })];
      return [call('run_command', { command: 'Get-ChildItem' })];
    };
    const { conversationId, assistantMessageId } = await startTask('Write two files then list', 'ask');
    const first = await waitFor(() => tools(message(conversationId, assistantMessageId).parts).find((t) => t.status === 'awaiting-approval'));
    chat.approve(assistantMessageId, first.id, { action: 'allow-all' });
    const command = await waitFor(() => tools(message(conversationId, assistantMessageId).parts).find((t) => t.name === 'run_command' && t.status === 'awaiting-approval'));
    expect(await readFile(join(root, 'two.txt'), 'utf8')).toBe('2');
    expect(command.approval).toMatchObject({ kind: 'command', preview: 'Get-ChildItem' });
    chat.stop(assistantMessageId);
    const done = await finished(conversationId, assistantMessageId);
    expect(done.status).toBe('stopped');
    expect(tools(done.parts).map((t) => t.status)).toEqual(['done', 'done', 'cancelled']);
    expect(chat.getConversation(conversationId).conversation.task).toMatchObject({ permissionMode: 'auto-edits', status: 'stopped' });

    chat.setTaskPermissionMode(conversationId, 'plan');
    expect(chat.getConversation(conversationId).conversation.task?.permissionMode).toBe('plan');
    expect(settings.get().coworkPermissionMode).toBe('ask');
  });

  it.runIf(process.platform === 'win32')('runs "decision model only" without asking the chat model', async () => {
    const { computer } = await import('../../src/main/computer/controller');
    const { decisionServer } = await import('../../src/main/computer/decision-server');
    const session = { display: null };
    const spies = [
      vi.spyOn(computer, 'begin').mockResolvedValue(session as never),
      vi.spyOn(computer, 'checkIn').mockResolvedValue(false),
      vi.spyOn(computer, 'status').mockImplementation(() => undefined),
      vi.spyOn(computer, 'survey').mockResolvedValue({ title: 'Settings', elements: [], texts: [], blocked: null }),
      vi.spyOn(computer, 'look').mockResolvedValue({ text: 'a screen', image: null }),
      vi.spyOn(computer, 'end').mockImplementation(() => undefined),
      vi.spyOn(decisionServer, 'ask').mockResolvedValue({ action: { type: 'choice', probabilities: { stuck: 0.9 } }, done: { type: 'noul', noul: 0.97 } }),
    ];
    settings.update({ computerUse: true, computerDecisionMode: 'decision', computerDecisionModel: 'kev', approvalMode: 'bypass', autoTitle: true });
    try {
      fake.requests = [];
      const started = await startTask('open the Sound page', 'ask');
      const done = await finished(started.conversationId, started.assistantMessageId);
      expect(fake.requests).toHaveLength(0);
      expect(tools(done.parts).map((p) => [p.name, p.status])).toEqual([['computer_auto', 'done']]);
      expect(done.content).toContain('goal is reached');
      expect(done.content).not.toContain('a screen');
    } finally {
      settings.update({ computerUse: false, computerDecisionMode: 'llm', computerDecisionModel: null, approvalMode: 'manual', autoTitle: false });
      spies.forEach((s) => s.mockRestore());
    }
  });

  const isReviewer = (req: ChatRequest) => String(req.messages[0]?.content).includes('safety reviewer');

  it('lets the model reviewer allow or deny a call in Auto mode', async () => {
    fake.script = (req) => {
      if (isReviewer(req)) return [{ type: 'text', delta: String(req.messages[1]?.content).includes('allowed.txt') ? 'ALLOW\nHarmless.' : 'DENY\nNot that one.' }];
      const n = toolTurns(req);
      if (n === 0) return [call('write_file', { path: 'allowed.txt', content: 'yes' })];
      if (n === 1) return [call('write_file', { path: 'refused.txt', content: 'no' })];
      return [{ type: 'text', delta: 'Finished.' }];
    };
    settings.update({ approvalMode: 'auto' });
    try {
      const { conversationId, assistantMessageId } = await startTask('Write two files', 'ask');
      const done = await finished(conversationId, assistantMessageId);
      expect(fake.requests.filter(isReviewer)).toHaveLength(2);
      expect(tools(done.parts).map((t) => t.status)).toEqual(['done', 'denied']);
      expect(tools(done.parts)[1].feedback).toBe('Not that one.');
      expect(await readFile(join(root, 'allowed.txt'), 'utf8')).toBe('yes');
      expect(existsSync(join(root, 'refused.txt'))).toBe(false);
    } finally {
      settings.update({ approvalMode: 'manual' });
    }
  });

  it.runIf(process.platform === 'win32')('asks the user, not the reviewer, before a risky computer action in Auto mode', async () => {
    const { computer } = await import('../../src/main/computer/controller');
    // Nothing here may reach the real desktop, whoever says yes.
    const begin = vi.spyOn(computer, 'begin').mockRejectedValue(new Error('no desktop in tests'));
    fake.script = (req) => {
      if (isReviewer(req)) return [{ type: 'text', delta: 'ALLOW\nHarmless.' }];
      return toolTurns(req) === 0 ? [call('computer_key', { keys: 'alt+f4' })] : [{ type: 'text', delta: 'Left it open.' }];
    };
    settings.update({ computerUse: true, approvalMode: 'auto' });
    try {
      const { conversationId, assistantMessageId } = await startTask('Close that window', 'ask');
      const pending = await waitFor(() => tools(message(conversationId, assistantMessageId).parts).find((t) => t.status === 'awaiting-approval'));
      expect(pending.approval).toMatchObject({ kind: 'action', title: 'Cellar wants to press alt+f4' });
      expect(fake.requests.filter(isReviewer)).toHaveLength(0);
      chat.approve(assistantMessageId, pending.id, { action: 'deny' });
      const done = await finished(conversationId, assistantMessageId);
      expect(tools(done.parts)[0].status).toBe('denied');
      expect(begin).not.toHaveBeenCalled();
    } finally {
      chat.stopAll();
      settings.update({ computerUse: false, approvalMode: 'manual' });
      begin.mockRestore();
    }
  });

  it('keeps plan mode read-only', async () => {
    fake.script = (req) => (toolTurns(req) === 0 ? [call('write_file', { path: 'plan.txt', content: 'x' })] : [{ type: 'text', delta: 'Here is the plan.' }]);
    const { conversationId, assistantMessageId } = await startTask('Plan a cleanup', 'plan');
    const done = await finished(conversationId, assistantMessageId);
    expect(fake.requests[0].tools?.map((t) => t.name)).not.toContain('write_file');
    expect(fake.requests[0].messages[0].content).toContain('You are in plan mode');
    expect(tools(done.parts)[0]).toMatchObject({ status: 'error', error: expect.stringContaining('not available in plan mode') });
  });

  it('uses the text protocol for models without native tools', async () => {
    currentEntry = entry({ capabilities: { vision: false, tools: false, reasoning: false, embedding: false } });
    fake.script = (req) =>
      req.messages.some((m) => m.role === 'user' && m.content.includes('<tool_response name="list_dir">'))
        ? [{ type: 'text', delta: 'The folder has notes.md.' }]
        : [{ type: 'text', delta: 'Checking.\n<tool_call>\n{"name": "list_dir", "arguments": {}}' }];
    const { conversationId, assistantMessageId } = await startTask('What is in the folder?', 'ask');
    const done = await finished(conversationId, assistantMessageId);
    expect(fake.requests[0].tools).toBeUndefined();
    expect(fake.requests[0].params.stop).toContain('</tool_call>');
    expect(fake.requests[0].messages[0].content).toContain('- list_dir(');
    expect(tools(done.parts)[0]).toMatchObject({ name: 'list_dir', status: 'done' });
    expect(done.content).toBe('Checking.\n\nThe folder has notes.md.');
  });

  it('salvages <tool_call> text from native models whose server did not parse it', async () => {
    fake.script = (req) => (toolTurns(req) === 0 ? [{ type: 'text', delta: '<tool_call>{"name":"glob","arguments":{"pattern":"*.md"}}</tool_call>' }] : [{ type: 'text', delta: 'Found them.' }]);
    const { conversationId, assistantMessageId } = await startTask('Find markdown', 'ask');
    const done = await finished(conversationId, assistantMessageId);
    expect(tools(done.parts)[0]).toMatchObject({ name: 'glob', status: 'done' });
    expect(done.content).toBe('Found them.');
  });

  it('pauses at the step limit and stops models that repeat themselves', async () => {
    settings.update({ coworkMaxSteps: 5 });
    let n = 0;
    fake.script = () => [call('list_dir', { depth: 1 + ((n++ % 3) as number) })];
    const limited = await startTask('Loop forever', 'ask');
    const paused = await finished(limited.conversationId, limited.assistantMessageId);
    expect(paused.status).toBe('complete');
    expect(paused.content).toContain('Paused after 5 steps');
    expect(chat.getConversation(limited.conversationId).conversation.task?.status).toBe('stopped');

    settings.update({ coworkMaxSteps: 40 });
    fake.script = () => [call('list_dir', {})];
    const looping = await startTask('Repeat', 'ask');
    const paused2 = await finished(looping.conversationId, looping.assistantMessageId);
    expect(paused2.status).toBe('complete');
    expect(paused2.content).toContain('repeated the same list_dir call');
    expect(paused2.content).toContain('Reply "continue"');
    expect(chat.getConversation(looping.conversationId).conversation.task?.status).toBe('stopped');
    expect(tools(paused2.parts)[1].result).toContain('You already made this exact call');
  });

  it('allows reading a file again after changing it', async () => {
    await writeFile(join(root, 'check.txt'), 'old');
    const script = [
      call('read_file', { path: 'check.txt' }),
      call('write_file', { path: 'check.txt', content: 'new' }),
      call('read_file', { path: 'check.txt' }),
    ];
    fake.script = (req) => (toolTurns(req) < script.length ? [script[toolTurns(req)]] : [{ type: 'text', delta: 'Verified.' }]);
    const { conversationId, assistantMessageId } = await startTask('Update and verify', 'auto-edits');
    const done = await finished(conversationId, assistantMessageId);
    const reads = tools(done.parts).filter((t) => t.name === 'read_file');
    expect(reads[1].result).toBe('new');
  });

  it('explains when the context window is too small for Cowork at all', async () => {
    currentEntry = entry({ contextLength: 2048 });
    fake.script = () => [{ type: 'text', delta: 'never called' }];
    const { conversationId, assistantMessageId } = await startTask('Anything', 'ask');
    const failed = await finished(conversationId, assistantMessageId);
    expect(failed.error).toContain('Cowork needs more room than the model');
    expect(fake.requests).toHaveLength(0);
  });

  it('compacts the history when the context window fills up', async () => {
    currentEntry = entry({ contextLength: 8192 });
    for (const name of ['a', 'b', 'c']) await writeFile(join(root, `${name}.txt`), Array.from({ length: 110 }, (_, i) => `${name.repeat(64)} ${i}`).join('\n'));
    fake.script = (req) => {
      if (req.messages[0].content === COMPACTION_SYSTEM) return [{ type: 'text', delta: 'Read a.txt, b.txt and c.txt; they only repeat letters.' }];
      if (req.messages.some((m) => m.content.includes('<context_summary>'))) return [{ type: 'text', delta: 'All three files are filler.' }];
      const n = toolTurns(req);
      if (n < 3) return [call('read_file', { path: `${'abc'[n]}.txt` })];
      return [{ type: 'text', delta: 'All three files are filler.' }];
    };
    const { conversationId, assistantMessageId } = await startTask('Read the three files', 'ask');
    const done = await finished(conversationId, assistantMessageId);
    expect(done.status).toBe('complete');
    const compaction = done.parts?.find((p) => p.type === 'compaction');
    expect(compaction).toMatchObject({ summary: expect.stringContaining('b.txt') });
    const sizes = compaction as { tokensBefore?: number; tokensAfter?: number };
    expect(sizes.tokensBefore).toBeGreaterThan(sizes.tokensAfter!);
    const last = fake.requests.at(-1)!;
    expect(last.messages[1].content).toContain('<context_summary>');
    expect(last.messages.filter((m) => m.role === 'tool')).toHaveLength(0);
  });

  describe('auto-compact', () => {
    const bigFiles = async () => {
      for (const name of ['a', 'b', 'c']) await writeFile(join(root, `${name}.txt`), Array.from({ length: 500 }, (_, i) => `${name.repeat(64)} ${i}`).join('\n'));
    };
    const readsThenAnswers = (req: ChatRequest): StreamEvent[] => {
      if (req.messages[0].content === COMPACTION_SYSTEM) return [{ type: 'text', delta: 'Read a.txt, b.txt and c.txt; filler.' }];
      if (req.messages.some((m) => m.content.includes('<context_summary>'))) return [{ type: 'text', delta: 'All three files are filler.' }];
      const n = toolTurns(req);
      return n < 3 ? [call('read_file', { path: `${'abc'[n]}.txt` })] : [{ type: 'text', delta: 'All three files are filler.' }];
    };
    const compactions = (parts: AgentPart[] | undefined) => (parts ?? []).filter((p) => p.type === 'compaction');

    it('summarizes at the threshold, well before the window is full', async () => {
      currentEntry = entry({ contextLength: 32768, loadedContextLength: 32768 });
      await bigFiles();
      settings.update({ autoCompact: true, autoCompactThreshold: 40 });
      fake.script = readsThenAnswers;
      const { conversationId, assistantMessageId } = await startTask('Read the three files', 'ask');
      const done = await finished(conversationId, assistantMessageId);
      expect(done.status).toBe('complete');
      expect(compactions(done.parts).length).toBeGreaterThan(0);
    });

    it('leaves the history alone until it no longer fits when switched off', async () => {
      currentEntry = entry({ contextLength: 32768, loadedContextLength: 32768 });
      await bigFiles();
      settings.update({ autoCompact: false });
      fake.script = readsThenAnswers;
      const { conversationId, assistantMessageId } = await startTask('Read the three files', 'ask');
      const done = await finished(conversationId, assistantMessageId);
      expect(done.status).toBe('complete');
      expect(compactions(done.parts)).toHaveLength(0);
    });

    it('keeps the latest step word for word and lists the files it summarized', async () => {
      currentEntry = entry({ contextLength: 32768, loadedContextLength: 32768 });
      // Large enough that two whole reads are over the threshold even with older output shortened.
      for (const name of ['a', 'b', 'c', 'd']) await writeFile(join(root, `${name}.txt`), Array.from({ length: 300 }, (_, i) => `${name.repeat(64)} ${i}`).join('\n'));
      settings.update({ autoCompact: true, autoCompactThreshold: 45 });
      let summaries = 0;
      fake.script = (req) => {
        if (req.messages[0].content === COMPACTION_SYSTEM) {
          summaries++;
          return [{ type: 'text', delta: 'Read the first files; filler.' }];
        }
        // After a compaction fewer tool turns are sent, so count the calls made instead.
        const n = fake.requests.filter((r) => r.messages[0].content !== COMPACTION_SYSTEM).length - 1;
        return n < 4 ? [call('read_file', { path: `${'abcd'[n]}.txt` }, `read${n}`)] : [{ type: 'text', delta: 'All filler.' }];
      };
      const { conversationId, assistantMessageId } = await startTask('Read the four files', 'ask');
      const done = await finished(conversationId, assistantMessageId);
      expect(done.status).toBe('complete');
      expect(summaries).toBeGreaterThan(0);
      const note = compactions(done.parts)[0] as { round: number; tailFrom?: number; files?: string };
      expect(note.tailFrom).toBeLessThan(note.round);
      expect(note.files).toContain('- a.txt');

      const asked = fake.requests.findIndex((r) => r.messages[0].content === COMPACTION_SYSTEM);
      expect(fake.requests[asked].messages[1].content).toContain('The latest steps are left out');
      const after = fake.requests[asked + 1];
      expect(after.messages[1].content).toContain('Files read but not changed:\n- a.txt');
      const kept = after.messages.filter((m) => m.role === 'tool');
      expect(kept.length).toBeGreaterThan(0);
      // Whole, not cut down: the last line of the newest file is still there.
      expect(kept.at(-1)!.content).toContain(`${'abcd'[note.round - 1].repeat(64)} 299`);
      // What is kept was not also summarized.
      expect(fake.requests[asked].messages[1].content).not.toContain(`${'abcd'[note.round - 1].repeat(64)} 0`);
    });

    it('sends the request again when the server says it was too big', async () => {
      currentEntry = entry({ contextLength: 32768, loadedContextLength: 32768 });
      await bigFiles();
      settings.update({ autoCompact: false });
      let refused = 0;
      fake.script = (req) => {
        if (req.messages[0].content === COMPACTION_SYSTEM) return [{ type: 'text', delta: 'Read a.txt and b.txt.' }];
        if (req.messages.some((m) => m.content.includes('<context_summary>'))) return [{ type: 'text', delta: 'Finished after compacting.' }];
        const n = toolTurns(req);
        if (n < 2) return [call('read_file', { path: `${'ab'[n]}.txt` })];
        if (refused++ === 0) return [{ type: 'error', message: 'request (33000 tokens) exceeds the available context size (32768 tokens), try increasing it' }];
        return [{ type: 'text', delta: 'Finished after compacting.' }];
      };
      const { conversationId, assistantMessageId } = await startTask('Read two files', 'ask');
      const done = await finished(conversationId, assistantMessageId);
      expect(done.status).toBe('complete');
      expect(done.error).toBeUndefined();
      expect(done.content).toBe('Finished after compacting.');
      expect(refused).toBe(1);
      expect(compactions(done.parts).length).toBeGreaterThan(0);
    });

    it('records how much a compaction saved, and /context shows the smaller size afterwards', async () => {
      currentEntry = entry({ contextLength: 32768, loadedContextLength: 32768 });
      await bigFiles();
      settings.update({ autoCompact: false });
      fake.script = (req) => {
        if (req.messages[0].content === COMPACTION_SYSTEM) return [{ type: 'text', delta: 'Read a.txt: it only repeats letters.' }];
        return toolTurns(req) < 1
          ? [call('read_file', { path: 'a.txt' })]
          : [{ type: 'usage', promptTokens: 11_000, completionTokens: 50 }, { type: 'text', delta: 'It only repeats letters.' }];
      };
      const { conversationId, assistantMessageId } = await startTask('Read a.txt', 'ask');
      const done = await finished(conversationId, assistantMessageId);
      expect(done.stats?.context).toMatchObject({ system: expect.any(Number), tools: expect.any(Number), history: expect.any(Number) });

      const before = (await chat.contextInfo(conversationId))!;
      expect(before.estimatedTokens).toBe(11_050);
      // The instructions and tool definitions are a real share, not the whole of "System".
      expect(before.tools.tokens).toBeGreaterThan(0);
      expect(before.systemPrompt.tokens + before.tools.tokens).toBeLessThan(before.estimatedTokens);

      const result = await chat.compact(conversationId);
      expect(result.tokensBefore).toBe(11_050);
      expect(result.tokensAfter).toBeLessThan(result.tokensBefore);
      const note = compactions(chat.getConversation(conversationId).messages.find((m) => m.id === assistantMessageId)?.parts).at(-1);
      expect(note).toMatchObject({ wholeTurn: true, tokensBefore: 11_050, tokensAfter: result.tokensAfter });

      const after = (await chat.contextInfo(conversationId))!;
      expect(after.estimatedTokens).toBe(result.tokensAfter);
      expect(after.estimatedTokens).toBeLessThan(before.estimatedTokens);
      expect(after.freeTokens).toBeGreaterThan(before.freeTokens);
    });

    it('does not retry errors that are not about the context size', async () => {
      settings.update({ autoCompact: true });
      fake.script = () => [{ type: 'error', message: 'connect ECONNREFUSED 127.0.0.1:8080' }];
      const { conversationId, assistantMessageId } = await startTask('Anything', 'ask');
      const failed = await finished(conversationId, assistantMessageId);
      expect(failed.status).toBe('error');
      expect(fake.requests).toHaveLength(1);
    });
  });

  it('creates a scratch folder when the user skips choosing one, and continues in follow-ups', async () => {
    fake.script = (req) => (toolTurns(req) === 0 && !req.messages.some((m) => m.role === 'assistant') ? [call('write_file', { path: 'draft.md', content: 'v1' })] : [{ type: 'text', delta: 'Done.' }]);
    const { conversationId, assistantMessageId } = await startTask('Draft something', 'auto-edits', null);
    await finished(conversationId, assistantMessageId);
    const task = chat.getConversation(conversationId).conversation.task!;
    expect(task.folder).toBeNull();
    expect(task.workDir.startsWith(join(process.env.CELLAR_HOME!, 'tasks'))).toBe(true);
    expect(await readFile(join(task.workDir, 'draft.md'), 'utf8')).toBe('v1');

    const followUp = await chat.send({ conversationId, content: 'Thanks', attachmentIds: [], model: currentEntry.ref, thinking: 'off' });
    const reply = await finished(conversationId, followUp.assistantMessageId);
    expect(reply.content).toBe('Done.');
    const history = fake.requests.at(-1)!.messages.map((m) => m.role);
    expect(history).toEqual(['system', 'user', 'assistant', 'tool', 'assistant', 'user']);
  });

  describe('kept thinking (preserve_thinking templates)', () => {
    const preserving = (contextLength: number) =>
      entry({ contextLength, loadedContextLength: contextLength, capabilities: { vision: false, tools: true, reasoning: true, embedding: false, preserveThinking: true }, reasoningStyle: 'toggle' });
    /** Every turn: think, read a file, think, answer. */
    const thinks = (size: number) => (req: ChatRequest): StreamEvent[] => {
      if (req.messages[0].content === COMPACTION_SYSTEM) return [{ type: 'text', delta: 'Earlier turns read notes.md.' }];
      const turn = req.messages.filter((m) => m.role === 'user').length;
      return req.messages.at(-1)!.role === 'tool'
        ? [{ type: 'reasoning', delta: `answer ${turn} ` }, { type: 'text', delta: `Answer ${turn}.` }]
        : [{ type: 'reasoning', delta: `plan ${turn} ${'x'.repeat(size)}` }, call('read_file', { path: 'notes.md' }, `read${turn}`)];
    };
    const sent = (req: ChatRequest) => req.messages.map((m) => ({ role: m.role, content: m.content, reasoning: m.reasoning, toolCalls: m.toolCalls }));
    const plans = (req: ChatRequest) => req.messages.flatMap((m) => m.reasoning?.match(/^plan \d+/) ?? []);

    async function turns(count: number) {
      await writeFile(join(root, 'notes.md'), '- milk\n');
      const first = await startTask('Question 1', 'auto-edits');
      await finished(first.conversationId, first.assistantMessageId);
      const ids = [first.assistantMessageId];
      for (let n = 2; n <= count; n++) {
        const next = await chat.send({ conversationId: first.conversationId, content: `Question ${n}`, attachmentIds: [], model: currentEntry.ref, thinking: 'on' });
        await finished(first.conversationId, next.assistantMessageId);
        ids.push(next.assistantMessageId);
      }
      return { conversationId: first.conversationId, ids };
    }

    it('starts each request with exactly what the one before sent', async () => {
      currentEntry = preserving(32768);
      fake.script = thinks(50);
      await turns(3);
      expect(fake.requests).toHaveLength(6);
      for (let i = 1; i < fake.requests.length; i++) {
        const before = sent(fake.requests[i - 1]);
        expect(sent(fake.requests[i]).slice(0, before.length)).toEqual(before);
      }
      // The previous turn's final answer comes back with its thinking.
      expect(fake.requests[2].messages.find((m) => m.content === 'Answer 1.')?.reasoning).toBe('answer 1 ');
    });

    it('sends it again in a plain chat too, without tools', async () => {
      currentEntry = { ...preserving(32768), capabilities: { vision: false, tools: false, reasoning: true, embedding: false, preserveThinking: true } };
      fake.script = () => [{ type: 'reasoning', delta: 'Say hello.' }, { type: 'text', delta: 'Hello.' }];
      const first = await chat.send({ content: 'Hi', attachmentIds: [], model: currentEntry.ref, thinking: 'on' });
      const reply = await finished(first.conversationId, first.assistantMessageId);
      expect(reply.stats).toMatchObject({ keepsThinking: true, context: { countsThinking: true } });
      const next = await chat.send({ conversationId: first.conversationId, content: 'Again', attachmentIds: [], model: currentEntry.ref, thinking: 'on' });
      await finished(first.conversationId, next.assistantMessageId);
      const request = fake.requests.findLast((r) => r.messages.at(-1)?.content === 'Again')!;
      expect(request.messages.find((m) => m.role === 'assistant')).toEqual({ role: 'assistant', content: 'Hello.', reasoning: 'Say hello.' });
    });

    it('drops it between turns for other templates', async () => {
      currentEntry = entry({ capabilities: { vision: false, tools: true, reasoning: true, embedding: false } });
      fake.script = thinks(50);
      await turns(2);
      expect(plans(fake.requests.at(-1)!)).toEqual(['plan 2']);
    });

    it('clears old thinking all at once when room runs out, then keeps the new', async () => {
      // About 3,300 tokens of thinking a turn in a 24K window: it fills up after a few turns.
      currentEntry = preserving(24_576);
      fake.script = thinks(12_000);
      const { conversationId, ids } = await turns(6);
      const replies = ids.map((id) => message(conversationId, id));
      const cleared = replies.filter((m) => m.stats?.thinkingFrom);
      expect(cleared.length).toBeGreaterThan(0);
      expect(cleared.length).toBeLessThan(replies.length - 1);
      // Clearing came before any summary or shortening.
      expect(replies.flatMap((m) => m.parts ?? []).filter((p) => p.type === 'compaction')).toHaveLength(0);
      const clearedAt = ids.indexOf(cleared[0].id) + 1;
      const atClearing = fake.requests.find((r) => r.messages.filter((m) => m.role === 'user').length === clearedAt && plans(r).length <= 1)!;
      expect(plans(atClearing)).not.toContain('plan 1');
      // The next turn keeps the thinking from the reply that cleared it onwards.
      const following = fake.requests.find((r) => r.messages.filter((m) => m.role === 'user').length === clearedAt + 1)!;
      expect(plans(following)).toContain(`plan ${clearedAt}`);
      expect(plans(following)).not.toContain('plan 1');
    });
  });

  it('keeps a snapshot of every file it changes, so each change can be undone', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'cellar-runner-undo-'));
    await writeFile(join(folder, 'existing.md'), 'original\n');
    fake.script = (req) => {
      switch (toolTurns(req)) {
        case 0:
          return [call('edit_file', { path: 'existing.md', old_string: 'original', new_string: 'changed' })];
        case 1:
          return [call('write_file', { path: 'made-up.txt', content: 'brand new\n' })];
        default:
          return [{ type: 'text', delta: 'Done.' }];
      }
    };
    const { conversationId, assistantMessageId } = await startTask('Change my files', 'auto-edits', folder);
    await finished(conversationId, assistantMessageId);
    expect(await readFile(join(folder, 'existing.md'), 'utf8')).toBe('changed\n');

    const changes = await snapshotChangeSet(conversationId, folder);
    expect(changes.source).toBe('snapshots');
    expect(changes.files.map((f) => [f.path, f.status])).toEqual([
      ['existing.md', 'modified'],
      ['made-up.txt', 'added'],
    ]);

    // Undoing an edit brings the original back; undoing a created file removes it.
    await snapshotDiscardFile(conversationId, folder, 'existing.md');
    expect(await readFile(join(folder, 'existing.md'), 'utf8')).toBe('original\n');
    await snapshotDiscardFile(conversationId, folder, 'made-up.txt');
    expect(existsSync(join(folder, 'made-up.txt'))).toBe(false);
    expect((await snapshotChangeSet(conversationId, folder)).files).toEqual([]);
    await rm(folder, { recursive: true, force: true });
  });
  it('always asks the user before installing an extension, even in bypass mode, and offers the tools only when the setting is on', async () => {
    const { connectors } = await import('../../src/main/connectors/manager');
    const { listStoredConnectors } = await import('../../src/main/connectors/store');
    const fixture = join(process.cwd(), 'tests', 'fixtures', 'mcp-server.mjs');
    const file = join(root, 'tiny.mcpb');
    const zip = new JSZip();
    zip.file('manifest.json', JSON.stringify({ manifest_version: '0.3', name: 'Tiny Ext', server: { type: 'node', entry_point: 'server.mjs', mcp_config: { command: process.execPath, args: ['${__dirname}/server.mjs'] } } }));
    zip.file('server.mjs', `await import(${JSON.stringify(pathToFileURL(fixture).href)});\n`);
    await writeFile(file, await zip.generateAsync({ type: 'nodebuffer' }));

    fake.script = (req) => {
      const n = toolTurns(req);
      if (n === 0) return [call('install_extension', { file })];
      if (n === 1) return [call('install_extension', { file })];
      return [{ type: 'text', delta: 'Done.' }];
    };
    // Off: neither tool reaches the model.
    const off = await startTask('Add the extension', 'ask');
    await finished(off.conversationId, off.assistantMessageId);
    expect(fake.requests[0].tools?.map((t) => t.name) ?? []).not.toContain('install_extension');
    expect(fake.requests[0].tools?.map((t) => t.name) ?? []).not.toContain('search_extensions');

    fake.requests = [];
    settings.update({ extensionTools: true, approvalMode: 'bypass' });
    try {
      const { conversationId, assistantMessageId } = await startTask('Add the extension', 'ask');
      const first = await waitFor(() => tools(message(conversationId, assistantMessageId).parts).find((t) => t.name === 'install_extension' && t.status === 'awaiting-approval'));
      expect(fake.requests[0].tools?.map((t) => t.name)).toEqual(expect.arrayContaining(['install_extension', 'search_extensions']));
      expect(first.approval).toMatchObject({ kind: 'action', title: 'Install the extension "Tiny Ext"?' });
      expect(first.approval?.preview).toContain(process.execPath);
      expect(listStoredConnectors()).toHaveLength(0);
      chat.approve(assistantMessageId, first.id, { action: 'deny' });
      // The second attempt is held for the user just the same, and "allow all" does not stand in for a yes.
      const second = await waitFor(() => tools(message(conversationId, assistantMessageId).parts).find((t) => t.id !== first.id && t.name === 'install_extension' && t.status === 'awaiting-approval'));
      expect(listStoredConnectors()).toHaveLength(0);
      chat.approve(assistantMessageId, second.id, { action: 'allow-all' });
      const done = await finished(conversationId, assistantMessageId);
      expect(tools(done.parts).map((t) => t.status)).toEqual(['denied', 'done']);
      const saved = listStoredConnectors();
      expect(saved.map((c) => c.name)).toEqual(['Tiny Ext']);
      await connectors.remove(saved[0].id);
    } finally {
      settings.update({ extensionTools: false, approvalMode: 'manual' });
    }
  });
});

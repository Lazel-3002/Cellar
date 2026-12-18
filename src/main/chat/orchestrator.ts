import { branchPath, latestLeaf } from '@shared/message-tree';
import type { ApprovalDecision, ConversationKind, MemoryChange, PermissionMode } from '@shared/types/agent';
import type { CodeMode } from '@shared/types/code';
import type { DesignStartOptions } from '@shared/types/design';
import type { MathStartOptions } from '@shared/types/math';
import type { StudyMode } from '@shared/types/study';
import type {
  ChatStreamEvent,
  Conversation,
  ContextInfo,
  ConversationWithMessages,
  GenerationStats,
  Message,
  SendMessageInput,
  SendMessageResult,
  ThinkingLevel,
} from '@shared/types/chat';
import { DEFAULT_INFERENCE_PARAMS, type ModelEntry, type ModelRef } from '@shared/types/models';
import { fromVoiceTurn, isVoiceTurn, voiceSection } from '@shared/voice-anywhere';
import { statsScale, summaryTokens, contextAfterCompaction, contextUsedTokens, latestScale, measuredTokens, pendingTokens, thinkingShare } from '@shared/context-usage';
import { compactedText, compactionResume, fileActivity, orphanSummary, thinkingStart, transcriptForSummary, withContextSummary } from '../agent/history';
import { COMPACTION_SYSTEM, compactionRequest } from '../agent/prompt';
import { TaskRunner } from '../agent/runner';
import { prepareCodeSession } from '../code/session';
import { prepareDesignSession } from '../design/session';
import { copyDesign, createDesign, designForConversation } from '../design/store';
import { prepareMathSession } from '../math/session';
import { boardForConversation, copyBoard, createBoard } from '../math/store';
import { prepareStudySession } from '../study/session';
import { connectors } from '../connectors/manager';
import { assistantContext } from '../customize/context';
import { activeSkills } from '../customize/skills';
import { MemoryChatStore, SqliteChatStore, type ChatStore } from '../db/chat-store';
import { run } from '../db/client';
import { bus } from '../lib/events';
import { logger } from '../lib/log';
import { errorMessage, newId, throttle } from '../lib/util';
import { getPreset } from '../models/presets';
import { providers } from '../providers/registry';
import type { ProviderMessage } from '../providers/types';
import { discardIncognitoArtifacts, saveArtifactsFromMessage, saveIncognitoArtifacts } from '../services/artifacts';
import { getProject, projectKnowledge } from '../services/projects';
import { settings } from '../services/settings';
import { attachmentRefs, withAttachments } from './attachments';
import { compactionLimit, estimateTokens, fitToContext, messageTokens } from './context-window';
import { buildSystemPrompt, chatToolGuidance, cleanTitle, fallbackTitle, parseFollowUps, supportsArtifactInstructions } from './prompts';

const log = logger('chat');

interface ActiveGeneration {
  controller: AbortController;
  state: ChatStreamEvent;
}

export interface TurnFinished {
  conversationId: string;
  messageId: string;
  status: 'complete' | 'stopped' | 'error';
  error?: string;
}

class ChatOrchestrator {
  private readonly memory = new MemoryChatStore();
  private readonly sqlite = new SqliteChatStore();
  private readonly active = new Map<string, ActiveGeneration>();
  /** Summaries being written by /compact; a message sent meanwhile waits, so it is built on the summary. */
  private readonly compacting = new Map<string, Promise<unknown>>();
  private readonly finishedListeners = new Set<(event: TurnFinished) => void>();
  readonly tasks = new TaskRunner({
    onFinished: (input, result) => {
      // "Decision model only" turns must not load the chat model afterwards for a title or follow-ups.
      const quick = !!input.store.getMessage(input.assistant.id)?.parts?.some((p) => p.type === 'tool' && p.id.startsWith('quick-'));
      if (!quick && result.status === 'complete' && input.assistant.parentId && settings.get().autoTitle && this.needsTitle.delete(input.conversationId)) {
        void this.autoTitle(input.store, input.conversationId, input.entry, input.assistant.parentId, result.text);
      }
      if (!quick && result.status === 'complete' && input.assistant.parentId) void this.followUps(input.store, input.conversationId, input.entry, input.assistant.parentId, input.assistant.id, result.text);
      this.turnFinished({ conversationId: input.conversationId, messageId: input.assistant.id, status: result.status, error: input.store.getMessage(input.assistant.id)?.error });
    },
  });

  /** Called when any assistant turn (chat, task or session) ends. */
  onTurnFinished(listener: (event: TurnFinished) => void): () => void {
    this.finishedListeners.add(listener);
    return () => this.finishedListeners.delete(listener);
  }

  private turnFinished(event: TurnFinished): void {
    for (const listener of this.finishedListeners) {
      try {
        listener(event);
      } catch (err) {
        log.warn('turn listener failed', errorMessage(err));
      }
    }
  }
  /** Tasks whose first turn is still running and that should get a generated title. */
  private readonly needsTitle = new Set<string>();

  init(): void {
    run("UPDATE messages SET status = 'stopped' WHERE status = 'streaming'");
    run("UPDATE conversations SET task = json_set(task, '$.status', 'stopped') WHERE kind IN ('task', 'code', 'design', 'math', 'study') AND json_extract(task, '$.status') IN ('running', 'waiting')");
  }

  private store(conversationId: string): ChatStore {
    return this.memory.has(conversationId) ? this.memory : this.sqlite;
  }

  private notify(conversationId: string) {
    bus.emit('chat:changed', { conversationId });
  }

  getConversation(id: string): ConversationWithMessages {
    const store = this.store(id);
    const conversation = store.getConversation(id);
    if (!conversation) throw new Error('Conversation not found');
    const messages = store.listMessages(id).map((m) => {
      const live = this.active.get(m.id);
      if (live) return { ...m, content: live.state.content, reasoning: live.state.reasoning, status: 'streaming' as const };
      const task = this.tasks.liveMessage(m.id);
      return task ? { ...m, ...task, status: 'streaming' as const } : m;
    });
    const liveTask = this.tasks.liveTask(id);
    return { conversation: liveTask ? { ...conversation, task: liveTask } : conversation, messages };
  }

  activeStreams(): ChatStreamEvent[] {
    return [...[...this.active.values()].map((a) => ({ ...a.state })), ...this.tasks.activeStreams()];
  }

  private async resolveModel(ref: ModelRef): Promise<ModelEntry> {
    const entry = await providers.findModel(ref);
    if (!entry) throw new Error('The selected model is not available. Check that its app is running, or pick another model.');
    if (entry.capabilities.embedding) throw new Error(`${entry.displayName} is an embedding model and cannot chat.`);
    return entry;
  }

  async send(input: SendMessageInput): Promise<SendMessageResult> {
    const content = input.content.trim();
    if (!content && input.attachmentIds.length === 0) throw new Error('Type a message first.');
    const entry = await this.resolveModel(input.model);
    if (input.conversationId) await this.compactionDone(input.conversationId);

    let store: ChatStore = input.incognito ? this.memory : this.sqlite;
    let conversation: Conversation | undefined;
    if (input.conversationId) {
      store = this.store(input.conversationId);
      conversation = store.getConversation(input.conversationId);
    }
    const kind: ConversationKind = conversation ? conversation.kind : input.math ? 'math' : input.design ? 'design' : input.code ? 'code' : input.task ? 'task' : 'chat';
    const isTask = kind !== 'chat';
    if (isTask && store.incognito) {
      throw new Error(
        kind === 'code' ? 'Code sessions cannot be incognito.' : kind === 'design' ? 'Designs cannot be incognito.' : kind === 'math' ? 'Math boards cannot be incognito.' : kind === 'study' ? 'Study chats cannot be incognito.' : 'Cowork tasks cannot run in an incognito chat.',
      );
    }
    if (conversation && isTask && this.tasks.isRunningIn(conversation.id)) {
      throw new Error(`This ${kind === 'code' ? 'session' : kind === 'design' ? 'design' : kind === 'math' ? 'board' : kind === 'study' ? 'chat' : 'task'} is still working. Stop it or wait for it to finish first.`);
    }
    if (!conversation) {
      const id = newId();
      const task = input.math
        ? await prepareMathSession()
        : input.design
          ? await prepareDesignSession()
          : input.code
            ? await prepareCodeSession(id, input.code, content)
            : input.task
              ? await this.tasks.prepare(id, input.task)
              : undefined;
      const created = Date.now();
      conversation = {
        id,
        kind,
        title: input.title?.trim().slice(0, 120) ?? '',
        projectId: input.projectId ?? null,
        starred: false,
        currentLeafId: null,
        model: input.model,
        settings: { thinking: input.thinking, ...(input.voice ? { voice: input.voice } : {}) },
        task,
        incognito: store.incognito,
        createdAt: created,
        updatedAt: created,
      };
      store.createConversation(conversation);
      if (input.design && task?.design) createDesign(id, input.design, task.design.designId);
      if (input.math && task?.math) createBoard(id, input.math, task.math.boardId);
    }
    if (kind === 'design' && input.designSelection !== undefined && conversation.task?.design) {
      const task = { ...conversation.task, design: { ...conversation.task.design, selection: input.designSelection ?? undefined } };
      store.updateConversation(conversation.id, { task });
      conversation = { ...conversation, task };
    }
    if (kind === 'study' && input.studyContext && conversation.task?.study) {
      const task = { ...conversation.task, study: { ...conversation.task.study, context: input.studyContext } };
      store.updateConversation(conversation.id, { task });
      conversation = { ...conversation, task };
    }
    if (kind === 'math' && input.mathSelection !== undefined && conversation.task?.math) {
      const task = { ...conversation.task, math: { ...conversation.task.math, selection: input.mathSelection ?? undefined } };
      store.updateConversation(conversation.id, { task });
      conversation = { ...conversation, task };
    }
    const now = Date.now();

    const user: Message = {
      id: newId(),
      conversationId: conversation.id,
      parentId: conversation.currentLeafId,
      role: 'user',
      content,
      attachments: attachmentRefs(input.attachmentIds),
      status: 'complete',
      createdAt: now,
    };
    store.insertMessage(user);
    store.indexMessage(user);

    const assistant = this.newAssistant(conversation.id, user.id, entry, isTask);
    store.insertMessage(assistant);
    store.updateConversation(conversation.id, {
      currentLeafId: assistant.id,
      model: input.model,
      // A spoken request records which message it was: the shared voice chat's history starts there.
      settings: { ...conversation.settings, thinking: input.thinking, ...(input.voice ? { voice: { ...input.voice, messageId: user.id } } : {}) },
      ...(conversation.title
        ? {}
        : { title: fallbackTitle(content || user.attachments[0]?.name || (kind === 'code' ? 'New session' : kind === 'design' ? 'New design' : kind === 'math' ? 'New board' : kind === 'study' ? 'New chat' : isTask ? 'New task' : 'New chat')) }),
    });
    this.notify(conversation.id);
    if (isTask) {
      if (!conversation.title) this.needsTitle.add(conversation.id);
      void this.runTask(store, conversation.id, assistant, entry, input.thinking);
    } else {
      void this.generate(store, conversation.id, assistant, entry, input.thinking, !conversation.title);
    }
    return { conversationId: conversation.id, userMessageId: user.id, assistantMessageId: assistant.id };
  }

  private async runTask(store: ChatStore, conversationId: string, assistant: Message, entry: ModelEntry, thinking: ThinkingLevel): Promise<void> {
    try {
      await this.tasks.run({ store, conversationId, assistant, entry, thinking });
    } catch (err) {
      log.error('task could not start', err);
      store.updateMessage(assistant.id, { status: 'error', error: errorMessage(err), parts: [] });
      this.notify(conversationId);
      this.turnFinished({ conversationId, messageId: assistant.id, status: 'error', error: errorMessage(err) });
    }
  }

  /** A design with no messages yet (a blank canvas). */
  async createDesign(options: DesignStartOptions & { title?: string }): Promise<{ conversationId: string; designId: string }> {
    const id = newId();
    const task = await prepareDesignSession('done');
    const now = Date.now();
    this.sqlite.createConversation({
      id,
      kind: 'design',
      title: options.title?.trim().slice(0, 120) || 'Untitled design',
      projectId: null,
      starred: false,
      currentLeafId: null,
      settings: {},
      task,
      incognito: false,
      createdAt: now,
      updatedAt: now,
    });
    const design = createDesign(id, options, task.design!.designId);
    this.notify(id);
    return { conversationId: id, designId: design.id };
  }

  /** A copy of a design's canvas in a new conversation (without the chat). */
  async duplicateDesign(conversationId: string): Promise<{ conversationId: string }> {
    const source = designForConversation(conversationId);
    if (!source) throw new Error('Design not found');
    const id = newId();
    const task = await prepareDesignSession('done');
    const now = Date.now();
    this.sqlite.createConversation({ id, kind: 'design', title: `${source.title} (copy)`.slice(0, 120), projectId: null, starred: false, currentLeafId: null, settings: {}, task, incognito: false, createdAt: now, updatedAt: now });
    const copy = copyDesign(source.id, id, task.design!.designId);
    this.notify(id);
    return { conversationId: copy.conversationId };
  }

  /** A board with no messages yet (an empty page). */
  async createBoard(options: MathStartOptions & { title?: string }): Promise<{ conversationId: string; boardId: string }> {
    const id = newId();
    const task = await prepareMathSession('done');
    const now = Date.now();
    this.sqlite.createConversation({
      id,
      kind: 'math',
      title: options.title?.trim().slice(0, 120) || 'Untitled board',
      projectId: null,
      starred: false,
      currentLeafId: null,
      settings: {},
      task,
      incognito: false,
      createdAt: now,
      updatedAt: now,
    });
    const board = createBoard(id, options, task.math!.boardId);
    this.notify(id);
    return { conversationId: id, boardId: board.id };
  }

  /** A new, empty chat about a book (the book and its notes are shared by all its chats). */
  async createStudyChat(bookId: string, mode: StudyMode = 'tutor'): Promise<{ conversationId: string }> {
    const id = newId();
    const task = await prepareStudySession(bookId, 'done', mode);
    const now = Date.now();
    this.sqlite.createConversation({ id, kind: 'study', title: '', projectId: null, starred: false, currentLeafId: null, settings: {}, task, incognito: false, createdAt: now, updatedAt: now });
    this.notify(id);
    return { conversationId: id };
  }

  setStudyMode(conversationId: string, mode: StudyMode): void {
    this.tasks.setStudyMode(this.store(conversationId), conversationId, mode);
  }

  /** A copy of a board in a new conversation (without the chat). */
  async duplicateBoard(conversationId: string): Promise<{ conversationId: string }> {
    const source = boardForConversation(conversationId);
    if (!source) throw new Error('Board not found');
    const id = newId();
    const task = await prepareMathSession('done');
    const now = Date.now();
    this.sqlite.createConversation({ id, kind: 'math', title: `${source.title} (copy)`.slice(0, 120), projectId: null, starred: false, currentLeafId: null, settings: {}, task, incognito: false, createdAt: now, updatedAt: now });
    const copy = copyBoard(source.id, id, task.math!.boardId);
    this.notify(id);
    return { conversationId: copy.conversationId };
  }

  conversationExists(conversationId: string): boolean {
    return !!this.store(conversationId).getConversation(conversationId);
  }

  /**
   * Append a note from Cellar itself to a conversation (a fired reminder). It is written as an
   * assistant message so it reads in place and stays in the branch the model sees next turn.
   */
  postNote(conversationId: string, text: string): Message {
    const store = this.store(conversationId);
    const conversation = store.getConversation(conversationId);
    if (!conversation) throw new Error('Conversation not found');
    const note: Message = {
      id: newId(),
      conversationId,
      parentId: conversation.currentLeafId,
      role: 'assistant',
      content: text.trim(),
      attachments: [],
      status: 'complete',
      createdAt: Date.now(),
    };
    store.insertMessage(note);
    store.indexMessage(note);
    store.updateConversation(conversationId, { currentLeafId: note.id });
    this.notify(conversationId);
    return note;
  }

  approve(messageId: string, toolCallId: string, decision: ApprovalDecision): void {
    this.tasks.approve(messageId, toolCallId, decision);
  }

  setTaskPermissionMode(conversationId: string, mode: PermissionMode): void {
    this.tasks.setPermissionMode(this.store(conversationId), conversationId, mode);
  }

  setCodeMode(conversationId: string, mode: CodeMode, autoAcceptEdits: boolean): void {
    this.tasks.setCodeMode(this.store(conversationId), conversationId, mode, autoAcceptEdits);
  }

  isRunning(conversationId: string): boolean {
    return this.tasks.isRunningIn(conversationId) || [...this.active.values()].some((a) => a.state.conversationId === conversationId);
  }

  /** Full output of a tool step (stream events carry a shortened copy). */
  toolResult(messageId: string, toolCallId: string): string {
    return this.tasks.toolResult(this.memory.getMessage(messageId) ? this.memory : this.sqlite, messageId, toolCallId);
  }

  /** The folder a task works in, for opening and saving its files. */
  taskWorkDir(conversationId: string): string {
    const task = this.tasks.liveTask(conversationId) ?? this.store(conversationId).getConversation(conversationId)?.task;
    if (!task) throw new Error('Task not found');
    return task.workDir;
  }

  stopConversation(conversationId: string): void {
    this.tasks.stopConversation(conversationId);
    for (const a of this.active.values()) if (a.state.conversationId === conversationId) a.controller.abort(new Error('Stopped'));
  }

  async regenerate(conversationId: string, assistantMessageId: string, model?: ModelRef, thinking?: ThinkingLevel): Promise<SendMessageResult> {
    await this.compactionDone(conversationId);
    const store = this.store(conversationId);
    const conversation = store.getConversation(conversationId);
    const previous = store.getMessage(assistantMessageId);
    if (!conversation || !previous || previous.role !== 'assistant' || !previous.parentId) throw new Error('Message not found');
    const ref = model ?? previous.model ?? conversation.model;
    if (!ref) throw new Error('Pick a model first.');
    const isTask = conversation.kind !== 'chat';
    if (isTask && this.tasks.isRunningIn(conversationId)) throw new Error('This task is still working. Stop it first.');
    const entry = await this.resolveModel({ providerId: ref.providerId, modelId: ref.modelId });
    const assistant = this.newAssistant(conversationId, previous.parentId, entry, isTask);
    store.insertMessage(assistant);
    const level = thinking ?? conversation.settings.thinking ?? 'on';
    store.updateConversation(conversationId, { currentLeafId: assistant.id, model: entry.ref, settings: { ...conversation.settings, thinking: level } });
    this.notify(conversationId);
    if (isTask) void this.runTask(store, conversationId, assistant, entry, level);
    else void this.generate(store, conversationId, assistant, entry, level, false);
    return { conversationId, userMessageId: previous.parentId, assistantMessageId: assistant.id };
  }

  /**
   * /compact: the model summarizes the conversation so far, and later requests start from that summary
   * instead of the full history. The summary is stored on the latest reply, so going back to an earlier
   * branch keeps its full history.
   */
  compact(conversationId: string, focus = ''): Promise<{ tokensBefore: number; tokensAfter: number }> {
    if (this.compacting.has(conversationId)) return Promise.reject(new Error('This conversation is already being compacted.'));
    const job = this.compactNow(conversationId, focus).finally(() => this.compacting.delete(conversationId));
    this.compacting.set(conversationId, job);
    return job;
  }

  private async compactionDone(conversationId: string): Promise<void> {
    // A failed summary is reported to whoever asked for it; the message then goes out with the full history.
    await this.compacting.get(conversationId)?.catch(() => undefined);
  }

  private async compactNow(conversationId: string, focus: string): Promise<{ tokensBefore: number; tokensAfter: number }> {
    const store = this.store(conversationId);
    const conversation = store.getConversation(conversationId);
    if (!conversation?.currentLeafId) throw new Error('There is nothing to compact yet.');
    if (this.tasks.isRunningIn(conversationId) || [...this.active.values()].some((a) => a.state.conversationId === conversationId)) {
      throw new Error('Wait for the reply to finish, then compact.');
    }
    const branch = branchPath(store.listMessages(conversationId), conversation.currentLeafId);
    const last = branch.at(-1);
    if (!last || last.role !== 'assistant' || branch.length < 2) throw new Error('There is nothing to compact yet.');
    const previous = compactionResume(branch);
    if (previous?.part.wholeTurn && previous.messageIndex === branch.length - 1) throw new Error('This conversation was just compacted.');
    const ref = last.model ?? conversation.model;
    if (!ref) throw new Error('Pick a model first.');
    const entry = await this.resolveModel({ providerId: ref.providerId, modelId: ref.modelId });
    return this.summarizeThrough(store, conversationId, branch, entry, focus, new AbortController().signal);
  }

  /**
   * Summarize `branch` (which ends in an assistant reply) and store the summary on that reply.
   * Shared by /compact and by auto-compact before a chat request that would fill the window.
   */
  private async summarizeThrough(
    store: ChatStore,
    conversationId: string,
    branch: Message[],
    entry: ModelEntry,
    focus: string,
    signal: AbortSignal,
    /** Size of the context right now when the caller knows it better than the last reply's measurement. */
    currentTokens?: number,
  ): Promise<{ tokensBefore: number; tokensAfter: number }> {
    const last = branch.at(-1)!;
    const preset = getPreset(entry.ref, entry.contextLength);
    const contextLength = entry.loadedContextLength ?? (typeof preset.load.contextLength === 'number' ? preset.load.contextLength : entry.contextLength ?? 8192);
    const transcript = transcriptForSummary(branch, last.id, Infinity, Math.floor(contextLength * 0.5 * 3.2));

    let summary = '';
    for await (const event of providers.get(entry.ref.providerId).chat({
      entry,
      messages: [
        { role: 'system', content: COMPACTION_SYSTEM },
        { role: 'user', content: compactionRequest(transcript, focus) },
      ],
      params: { ...DEFAULT_INFERENCE_PARAMS, temperature: 0.2, maxTokens: 1200 },
      thinking: 'off',
      load: preset.load,
      signal,
      onStatus: () => undefined,
    })) {
      if (event.type === 'text') summary += event.delta;
      if (event.type === 'error') throw new Error(event.message);
    }
    summary = summary.replace(/<think>[\s\S]*?<\/think>/g, '').trim();
    if (!summary) throw new Error('The model could not summarize this conversation.');

    // Read again: a memory notice may have been added while the summary was being written.
    const latest = store.getMessage(last.id) ?? last;
    // A plain reply keeps its thinking and text as parts, so it still shows the same once the note is added.
    const parts = latest.parts?.length
      ? [...latest.parts]
      : [...(last.reasoning ? [{ type: 'reasoning' as const, round: 0, text: last.reasoning, durationMs: last.stats?.reasoningMs }] : []), { type: 'text' as const, round: 0, text: last.content }];
    const round = Math.max(0, ...parts.map((p) => p.round)) + 1;
    // Sizes in the server's own tokens: the last reply measured the whole request, and the same request
    // minus the history, plus the summary, is what the next one will hold.
    // The last reply may have recorded nothing (a note, a failed reply), so look further back.
    const stats = branch.findLast((m) => m.stats?.context)?.stats;
    const scale = statsScale(stats);
    const tools = entry.capabilities.tools;
    let fixed: number;
    if (stats?.context) fixed = stats.context.system + (tools ? stats.context.tools : 0);
    else {
      const info = await this.contextInfo(conversationId);
      fixed = info ? info.systemPrompt.tokens + info.skills.tokens + info.projectContext.tokens + (tools ? info.tools.tokens : 0) : 0;
    }
    const tokensBefore = Math.round(currentTokens ?? contextUsedTokens(branch) ?? fixed + estimateTokens(transcript));
    const files = fileActivity(branch, Infinity, contextLength < 16_000 ? 15 : 30);
    const note = { type: 'compaction' as const, round, summary, compactedRounds: round, wholeTurn: true, ...(files ? { files } : {}) };
    const tokensAfter = Math.min(tokensBefore, Math.round((fixed + summaryTokens(compactedText(note))) * scale));
    parts.push({ ...note, tokensBefore, tokensAfter });
    store.updateMessage(last.id, { parts });
    this.notify(conversationId);
    return { tokensBefore, tokensAfter };
  }

  /**
   * Memory changes the background memory pass made from this conversation, shown as notices under the
   * latest finished reply on the current branch. Display only: notices are never sent to a model.
   */
  addMemoryNotices(conversationId: string, changes: MemoryChange[]): void {
    if (!changes.length) return;
    const store = this.store(conversationId);
    const conversation = store.getConversation(conversationId);
    if (!conversation || store.incognito) return;
    const branch = branchPath(store.listMessages(conversationId), conversation.currentLeafId);
    // A reply that is still being written owns its parts; the notices go on the one before it.
    const last = [...branch].reverse().find((m) => m.role === 'assistant' && (m.status === 'complete' || m.status === 'stopped') && !this.active.has(m.id));
    if (!last) return;
    // A plain reply keeps its thinking and text as parts, so it still shows the same once the notices are added.
    const parts = last.parts?.length
      ? [...last.parts]
      : [...(last.reasoning ? [{ type: 'reasoning' as const, round: 0, text: last.reasoning, durationMs: last.stats?.reasoningMs }] : []), { type: 'text' as const, round: 0, text: last.content }];
    const round = Math.max(0, ...parts.map((p) => p.round));
    for (const change of changes) parts.push({ type: 'memory', round, automatic: true, ...change });
    store.updateMessage(last.id, { parts });
    this.notify(conversationId);
  }

  async edit(conversationId: string, userMessageId: string, content: string, model: ModelRef, thinking: ThinkingLevel): Promise<SendMessageResult> {
    await this.compactionDone(conversationId);
    const store = this.store(conversationId);
    const conversation = store.getConversation(conversationId);
    const previous = store.getMessage(userMessageId);
    if (!conversation || !previous || previous.role !== 'user') throw new Error('Message not found');
    const isTask = conversation.kind !== 'chat';
    if (isTask && this.tasks.isRunningIn(conversationId)) throw new Error('This task is still working. Stop it first.');
    const entry = await this.resolveModel(model);
    const now = Date.now();
    const user: Message = { ...previous, id: newId(), content: content.trim(), createdAt: now, status: 'complete' };
    store.insertMessage(user);
    store.indexMessage(user);
    const assistant = this.newAssistant(conversationId, user.id, entry, isTask);
    store.insertMessage(assistant);
    store.updateConversation(conversationId, { currentLeafId: assistant.id, model, settings: { ...conversation.settings, thinking } });
    this.notify(conversationId);
    if (isTask) void this.runTask(store, conversationId, assistant, entry, thinking);
    else void this.generate(store, conversationId, assistant, entry, thinking, false);
    return { conversationId, userMessageId: user.id, assistantMessageId: assistant.id };
  }

  switchBranch(conversationId: string, messageId: string): ConversationWithMessages {
    const store = this.store(conversationId);
    const leaf = latestLeaf(store.listMessages(conversationId), messageId);
    store.updateConversation(conversationId, { currentLeafId: leaf });
    this.notify(conversationId);
    return this.getConversation(conversationId);
  }

  rename(conversationId: string, title: string): void {
    this.store(conversationId).updateConversation(conversationId, { title: title.trim().slice(0, 120) || 'Untitled' });
    this.notify(conversationId);
  }

  setStarred(conversationId: string, starred: boolean): void {
    this.store(conversationId).updateConversation(conversationId, { starred });
    this.notify(conversationId);
  }

  moveToProject(conversationId: string, projectId: string | null): void {
    this.store(conversationId).updateConversation(conversationId, { projectId });
    this.notify(conversationId);
    bus.emit('projects:changed', { projectId: projectId ?? undefined });
  }

  updateSettings(conversationId: string, next: Conversation['settings']): void {
    this.store(conversationId).updateConversation(conversationId, { settings: next });
  }

  stop(messageId: string): void {
    this.active.get(messageId)?.controller.abort(new Error('Stopped by user'));
    this.tasks.stop(messageId);
  }

  stopAll(): void {
    for (const a of this.active.values()) a.controller.abort(new Error('Application closing'));
    this.tasks.stopAll();
  }

  discardIncognito(conversationId: string): void {
    if (!this.memory.has(conversationId)) return;
    for (const m of this.memory.listMessages(conversationId)) this.stop(m.id);
    this.memory.discard(conversationId);
    discardIncognitoArtifacts(conversationId);
  }

  /** Turns an incognito chat into a normal saved chat. Returns the saved chat's id; the incognito copy is then discarded. */
  saveIncognito(conversationId: string): string {
    const source = this.memory.getConversation(conversationId);
    if (!source) throw new Error('Incognito chat not found');
    if ([...this.active.values()].some((a) => a.state.conversationId === conversationId)) throw new Error('Wait for the reply to finish before saving this chat.');
    const id = newId();
    const now = Date.now();
    this.sqlite.createConversation({ ...source, id, incognito: false, starred: false, createdAt: now, updatedAt: now });
    for (const m of this.memory.listMessages(conversationId)) {
      this.sqlite.insertMessage({ ...m, conversationId: id });
      this.sqlite.indexMessage({ ...m, conversationId: id });
    }
    saveIncognitoArtifacts(conversationId, id);
    this.discardIncognito(conversationId);
    this.notify(id);
    return id;
  }

  private newAssistant(conversationId: string, parentId: string, entry: ModelEntry, task = false): Message {
    return {
      id: newId(),
      conversationId,
      parentId,
      role: 'assistant',
      content: '',
      attachments: [],
      model: { ...entry.ref, displayName: entry.displayName },
      status: 'streaming',
      ...(task ? { parts: [] } : {}),
      createdAt: Date.now() + 1,
    };
  }

  private async buildMessages(store: ChatStore, conversation: Conversation, parentId: string, entry: ModelEntry, clearThinking = false): Promise<{ messages: ProviderMessage[]; system: string }> {
    const voice = conversation.settings.voice;
    const branch = branchPath(store.listMessages(conversation.id), parentId);
    // Templates with preserve_thinking get earlier replies' thinking again, from the last point it was cleared.
    const thinkingFrom = entry.capabilities.preserveThinking && !clearThinking ? thinkingStart(branch) : branch.length;
    const compaction = compactionResume(branch);
    const summaryHost = compaction && branch[compaction.keepFrom]?.role === 'user' ? branch[compaction.keepFrom].id : null;
    const history = fromVoiceTurn(
      (compaction ? branch.slice(compaction.keepFrom) : branch).filter((m) => m.role === 'user' || (m.role === 'assistant' && m.content.trim() && m.status !== 'error')),
      voice,
    );
    const out: ProviderMessage[] = [];
    const orphan = compaction && !voice ? orphanSummary(branch, compaction) : null;
    if (orphan) out.push(orphan);
    for (const m of history) {
      if (m.role === 'user') {
        const body = await withAttachments(m.content, m.attachments, entry.capabilities.vision);
        if (compaction && m.id === summaryHost) body.content = withContextSummary(compactedText(compaction.part), body.content);
        out.push({ role: 'user', ...body });
      } else out.push({ role: 'assistant', content: m.content, ...(m.reasoning && branch.indexOf(m) >= thinkingFrom ? { reasoning: m.reasoning } : {}) });
    }
    const app = settings.get();
    let projectName: string | undefined;
    let projectInstructions: string | undefined;
    let knowledge: string | undefined;
    const lastUser = [...history].reverse().find((m) => m.role === 'user');
    if (conversation.projectId) {
      try {
        const project = getProject(conversation.projectId);
        projectName = project.name;
        projectInstructions = project.instructions;
        knowledge = await projectKnowledge(project.id, lastUser?.content ?? '', 6000);
      } catch {
        // project deleted
      }
    }
    const preset = getPreset(entry.ref, entry.contextLength);
    const customize = await assistantContext({ settings: app, incognito: store.incognito, tools: false, query: lastUser?.content ?? '', projectId: conversation.projectId });
    const system = buildSystemPrompt({
      modelName: entry.displayName,
      userName: app.userName,
      preferences: app.personalPreferences,
      projectName,
      projectInstructions,
      projectKnowledge: knowledge,
      customSystemPrompt: conversation.settings.inference?.systemPrompt ?? preset.inference.systemPrompt,
      artifacts: app.artifacts && supportsArtifactInstructions(entry),
      inlineVisualizations: app.inlineVisualizations && supportsArtifactInstructions(entry),
      inlineImages: app.inlineImages,
      extraSections: [...customize.sections, ...voiceSection(voice, isVoiceTurn(voice, lastUser?.id, history.filter((m) => m.role === 'user').length), app.voiceInstructions)],
    });
    return { messages: out, system };
  }

  /** Chats go through the agent loop when the model calls tools natively and any chat tool is on. */
  private async chatUsesTools(store: ChatStore, entry: ModelEntry, voiceComputer = false): Promise<boolean> {
    if (!entry.capabilities.tools) return false;
    const app = settings.get();
    if (app.chatWebSearch || app.browserEnabled || app.computerUse || app.extensionTools || voiceComputer) return true;
    const hasChatRef = app.chatReferenceEnabled || app.searchPastChats;
    if (!store.incognito && (app.memoryEnabled || hasChatRef)) return true;
    if (connectors.available().length > 0) return true;
    return (await activeSkills()).length > 0;
  }

  private async generate(store: ChatStore, conversationId: string, assistant: Message, entry: ModelEntry, thinking: ThinkingLevel, autoTitle: boolean): Promise<void> {
    // Voice anywhere's computer-use keys turn computer use on for that request.
    const voice = store.getConversation(conversationId)?.settings.voice;
    const voiceComputer = voice?.mode === 'computer' && isVoiceTurn(voice, assistant.parentId, 1);
    if (await this.chatUsesTools(store, entry, voiceComputer).catch(() => false)) {
      if (autoTitle) this.needsTitle.add(conversationId);
      await this.runTask(store, conversationId, assistant, entry, thinking);
      return;
    }
    const controller = new AbortController();
    const state: ChatStreamEvent = { conversationId, messageId: assistant.id, content: '', reasoning: '', status: 'streaming' };
    this.active.set(assistant.id, { controller, state });
    const emit = throttle(() => bus.emit('chat:stream', { ...state }), 40);
    let requestStart = Date.now();
    let firstToken: number | undefined;
    let firstText: number | undefined;
    let firstReasoning: number | undefined;
    let stats: GenerationStats = {};
    let lastPersist = Date.now();

    try {
      const conversation = store.getConversation(conversationId);
      if (!conversation || !assistant.parentId) throw new Error('Conversation not found');
      const preset = getPreset(entry.ref, entry.contextLength);
      const params = { ...preset.inference, ...conversation.settings.inference, stop: conversation.settings.inference?.stop ?? preset.inference.stop };
      let { messages, system } = await this.buildMessages(store, conversation, assistant.parentId, entry);

      const contextLength =
        entry.loadedContextLength ?? (typeof preset.load.contextLength === 'number' ? preset.load.contextLength : entry.contextLength ?? 8192);
      const reserve = params.maxTokens ?? Math.min(4096, Math.floor(contextLength * 0.25));
      const budget = Math.max(512, contextLength - reserve);
      // Estimates run low on code and non-English text: correct them by what the server last counted.
      const keepsThinking = !!entry.capabilities.preserveThinking;
      const scale = latestScale(branchPath(store.listMessages(conversationId), assistant.parentId), entry.ref.modelId, keepsThinking);

      // Auto-compact: past the threshold, summarize the conversation so far instead of letting the
      // overflow policy cut turns out of it. Falls back to that policy if summarizing fails.
      const app = settings.get();
      const used = () => [{ role: 'system' as const, content: system }, ...messages].reduce((sum, m) => sum + messageTokens(m), 0) * scale;
      const limit = compactionLimit(contextLength, budget, app.autoCompact, app.autoCompactThreshold);
      // Kept thinking goes first, all at once: one long re-read, before anything is summarized or dropped.
      if (keepsThinking && used() > limit) {
        stats.thinkingFrom = assistant.id;
        ({ messages, system } = await this.buildMessages(store, conversation, assistant.parentId, entry, true));
      }
      if (app.autoCompact && used() > limit) {
        const earlier = branchPath(store.listMessages(conversationId), assistant.parentId).slice(0, -1);
        const host = earlier.at(-1);
        const previous = compactionResume(earlier);
        const alreadyCompacted = previous?.part.wholeTurn && previous.messageIndex === earlier.length - 1;
        if (host?.role === 'assistant' && host.status === 'complete' && earlier.length >= 2 && !alreadyCompacted) {
          state.statusMessage = 'Compacting the conversation to free up context…';
          emit();
          try {
            await this.summarizeThrough(store, conversationId, earlier, entry, '', controller.signal, Math.round(used()));
            ({ messages, system } = await this.buildMessages(store, conversation, assistant.parentId, entry, !!stats.thinkingFrom));
          } catch (err) {
            if (controller.signal.aborted) throw err;
            log.warn(`auto-compact failed, continuing: ${errorMessage(err)}`);
          }
          state.statusMessage = undefined;
        }
      }

      const fitted = fitToContext({ role: 'system', content: system }, messages, Math.floor(budget / scale), params.contextOverflow);
      if (fitted.overflow) {
        throw new Error(
          `This conversation (~${fitted.estimatedTokens.toLocaleString('en-US')} tokens) no longer fits the ${contextLength.toLocaleString('en-US')}-token context window. Start a new chat, raise the context length in Load settings, or choose a different overflow policy.`,
        );
      }
      if (fitted.dropped > 0) log.info(`dropped ${fitted.dropped} messages to fit context`);
      const systemTokens = messageTokens(fitted.messages[0]);
      stats.context = { system: systemTokens, tools: 0, history: fitted.estimatedTokens - systemTokens, ...(keepsThinking ? { countsThinking: true } : {}) };
      if (keepsThinking) stats.keepsThinking = true;

      const provider = providers.get(entry.ref.providerId);
      emit();
      for await (const event of provider.chat({
        entry,
        messages: fitted.messages,
        params,
        thinking,
        load: preset.load,
        cacheKey: store.incognito ? undefined : conversationId,
        signal: controller.signal,
        onStatus: (message) => {
          if (message) {
            state.status = 'loading-model';
            state.statusMessage = message;
          } else {
            state.status = 'streaming';
            state.statusMessage = undefined;
            requestStart = Date.now();
          }
          emit();
        },
      })) {
        if (state.status === 'loading-model' && event.type !== 'status') {
          state.status = 'streaming';
          state.statusMessage = undefined;
        }
        switch (event.type) {
          case 'text':
            firstToken ??= Date.now();
            firstText ??= Date.now();
            state.content += event.delta;
            break;
          case 'reasoning':
            firstToken ??= Date.now();
            firstReasoning ??= Date.now();
            state.reasoning += event.delta;
            break;
          case 'usage':
            if (event.promptTokens) stats.promptTokens = event.promptTokens;
            if (event.completionTokens) stats.completionTokens = event.completionTokens;
            break;
          case 'stats':
            stats = { ...stats, ...Object.fromEntries(Object.entries(event.stats).filter(([, v]) => v !== undefined)) };
            break;
          case 'done':
            stats.stopReason = event.stopReason;
            break;
          case 'error':
            throw new Error(event.message);
          case 'status':
            state.statusMessage = event.message;
            break;
          case 'tool_call':
            break;
        }
        emit();
        if (Date.now() - lastPersist > 1500) {
          lastPersist = Date.now();
          store.updateMessage(assistant.id, { content: state.content, reasoning: state.reasoning || undefined });
        }
      }
      if (!state.content.trim() && !state.reasoning.trim()) throw new Error('The model returned an empty response.');
      this.finish(store, assistant, state, stats, 'complete', { requestStart, firstToken, firstText, firstReasoning });
      if (autoTitle && settings.get().autoTitle) void this.autoTitle(store, conversationId, entry, assistant.parentId, state.content);
      void this.followUps(store, conversationId, entry, assistant.parentId, assistant.id, state.content);
    } catch (err) {
      if (controller.signal.aborted) {
        this.finish(store, assistant, state, stats, 'stopped', { requestStart, firstToken, firstText, firstReasoning });
      } else {
        log.error('generation failed', entry.ref, err);
        state.status = 'error';
        state.error = errorMessage(err);
        store.updateMessage(assistant.id, { content: state.content, reasoning: state.reasoning || undefined, status: 'error', error: state.error });
      }
    } finally {
      emit();
      emit.flush();
      this.active.delete(assistant.id);
      store.updateConversation(conversationId, {});
      this.notify(conversationId);
      const status = state.status === 'complete' || state.status === 'stopped' ? state.status : 'error';
      this.turnFinished({ conversationId, messageId: assistant.id, status, error: state.error });
    }
  }

  private finish(
    store: ChatStore,
    assistant: Message,
    state: ChatStreamEvent,
    stats: GenerationStats,
    status: 'complete' | 'stopped',
    timing: { requestStart: number; firstToken?: number; firstText?: number; firstReasoning?: number },
  ) {
    const end = Date.now();
    const final: GenerationStats = { ...stats };
    if (timing.firstToken && final.ttftMs === undefined) final.ttftMs = timing.firstToken - timing.requestStart;
    final.totalMs = end - timing.requestStart;
    if (timing.firstReasoning) final.reasoningMs = (timing.firstText ?? end) - timing.firstReasoning;
    final.completionTokens ??= estimateTokens(state.content + state.reasoning);
    final.reasoningTokens = thinkingShare(final.completionTokens, state.reasoning.length, state.content.length);
    if (!final.tokensPerSecond && timing.firstToken && end > timing.firstToken) {
      final.tokensPerSecond = final.completionTokens / ((end - timing.firstToken) / 1000);
    }
    if (status === 'stopped') final.stopReason = 'stopped';
    state.status = status;
    state.stats = final;
    store.updateMessage(assistant.id, { content: state.content, reasoning: state.reasoning || undefined, stats: final, status });
    const message = store.getMessage(assistant.id);
    if (message) store.indexMessage(message);
    try {
      saveArtifactsFromMessage(assistant.conversationId, assistant.id, state.content, store.incognito);
    } catch (err) {
      log.warn('artifact extraction failed', err);
    }
  }

  private async autoTitle(store: ChatStore, conversationId: string, entry: ModelEntry, userMessageId: string, answer: string): Promise<void> {
    const user = store.getMessage(userMessageId);
    if (!user) return;
    if (entry.reasoningStyle === 'always') return; // would think at length just to name the chat
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('title timeout')), 45_000);
    let title = '';
    try {
      const preset = getPreset(entry.ref, entry.contextLength);
      const provider = providers.get(entry.ref.providerId);
      for await (const event of provider.chat({
        entry,
        messages: [
          { role: 'system', content: 'You name chat conversations. Reply with only a title of 2 to 6 words in sentence case. No quotes, no emoji, no trailing punctuation.' },
          { role: 'user', content: `User message:\n${user.content.slice(0, 1500)}\n\nAssistant reply (start):\n${answer.slice(0, 500)}\n\nTitle:` },
        ],
        params: { ...DEFAULT_INFERENCE_PARAMS, temperature: 0.3, maxTokens: 32 },
        thinking: 'off',
        load: preset.load,
        signal: controller.signal,
        onStatus: () => undefined,
      })) {
        if (event.type === 'text') title += event.delta;
      }
    } catch (err) {
      log.warn('auto title failed', errorMessage(err));
    } finally {
      clearTimeout(timer);
    }
    const cleaned = cleanTitle(title);
    if (cleaned && store.getConversation(conversationId)) {
      store.updateConversation(conversationId, { title: cleaned });
      this.notify(conversationId);
    }
  }

  /** Ask for up to three follow-up questions after a plain chat reply; shown as chips, never stored. */
  private async followUps(store: ChatStore, conversationId: string, entry: ModelEntry, userMessageId: string, assistantId: string, answer: string): Promise<void> {
    if (!settings.get().followUps || entry.reasoningStyle === 'always' || !answer.trim()) return;
    if (store.getConversation(conversationId)?.kind !== 'chat') return;
    const user = store.getMessage(userMessageId);
    if (!user) return;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('follow-up timeout')), 45_000);
    let raw = '';
    try {
      const preset = getPreset(entry.ref, entry.contextLength);
      for await (const event of providers.get(entry.ref.providerId).chat({
        entry,
        messages: [
          {
            role: 'system',
            content:
              'You suggest follow-up questions a user might ask next in a chat. Reply with only a JSON array of 1 to 3 short questions (under 12 words each), written as the user would type them, in the language of the conversation. No other text.',
          },
          { role: 'user', content: `User message:\n${user.content.slice(0, 1500)}\n\nAssistant reply:\n${answer.slice(-2500)}\n\nJSON array:` },
        ],
        params: { ...DEFAULT_INFERENCE_PARAMS, temperature: 0.5, maxTokens: 160 },
        thinking: 'off',
        load: preset.load,
        signal: controller.signal,
        onStatus: () => undefined,
      })) {
        if (event.type === 'text') raw += event.delta;
      }
    } catch (err) {
      log.warn('follow-ups failed', errorMessage(err));
    } finally {
      clearTimeout(timer);
    }
    const questions = parseFollowUps(raw);
    if (questions.length) bus.emit('chat:followUps', { conversationId, messageId: assistantId, questions });
  }

  /** Build a /context breakdown for a conversation. */
  async contextInfo(conversationId?: string): Promise<ContextInfo | null> {
    const app = settings.get();
    const conversation = conversationId ? this.store(conversationId).getConversation(conversationId) : undefined;

    // Resolve the model actually bound to this conversation; only fall back to
    // "whatever's loaded" when the conversation has no model chosen yet.
    let entry: ModelEntry | undefined = conversation?.model ? await providers.findModel(conversation.model) : undefined;
    if (!entry) {
      const allModels = await providers.listModels(true);
      entry = allModels.find((m) => m.loadedContextLength != null);
    }
    if (!entry) return null;
    const preset = getPreset(entry.ref, entry.contextLength);
    const contextLength = entry.loadedContextLength ?? (typeof preset.load.contextLength === 'number' ? preset.load.contextLength : entry.contextLength ?? 8192);

    // Real token counts + reasoning time from the last assistant message with stats.
    let branch: Message[] = [];
    let statsIndex = -1;
    if (conversationId && conversation?.currentLeafId) {
      branch = branchPath(this.store(conversationId).listMessages(conversationId), conversation.currentLeafId);
      statsIndex = branch.findLastIndex((m) => m.role === 'assistant' && m.stats?.promptTokens != null);
    }
    const stats = statsIndex >= 0 ? branch[statsIndex].stats : undefined;
    const completionMessageId = statsIndex >= 0 ? branch[statsIndex].id : undefined;
    const promptTokens = stats?.promptTokens;
    // What that reply added to later requests (not an agent turn's earlier rounds, nor thinking).
    const completionTokens = Math.max(0, (measuredTokens(stats) ?? promptTokens ?? 0) - (promptTokens ?? 0));
    const reasoningMs = stats?.reasoningMs;
    const scale = statsScale(stats);
    // After /compact the last reply's count is from before the summary: use the size the summary left.
    const compacted = contextAfterCompaction(branch);
    const measured = compacted ? compacted.tokens : promptTokens ? promptTokens + (completionTokens ?? 0) : 0;
    const measuredAt = compacted ? compacted.index : statsIndex;
    const compaction = compactionResume(branch);

    let estimatedTokens: number;
    let messagesCount: number | undefined;

    // Build a rough breakdown of what's inside the prompt for display purposes.
    let systemContent = '';
    let toolNames: string[] = [];
    // Messages the next request carries: those after the latest summary, plus the summary itself.
    const live = (compaction ? branch.slice(compaction.keepFrom) : branch).filter(
      (m) => m.id !== completionMessageId && (m.role === 'user' || (m.role === 'assistant' && m.content.trim() && m.status !== 'error')),
    );
    if (conversationId) {
      const store = this.store(conversationId);
      const conversation = store.getConversation(conversationId);
      if (!conversation || !conversation.currentLeafId) return null;

      // Gather active tools.
      const activeConnectors = connectors.available();
      const skills = await activeSkills();
      toolNames = [];
      if (app.chatWebSearch) toolNames.push('web_search');
      for (const conn of activeConnectors) {
        if (conn.policy !== 'off') toolNames.push(`${conn.config.id ?? conn.tool.name}__*`);
      }
      if (skills.length > 0) toolNames.push(...skills.map((s) => s.name));

      let projectName: string | undefined;
      let projectInstructions: string | undefined;
      let knowledge: string | undefined;
      const lastUser = [...live].reverse().find((m) => m.role === 'user');
      if (conversation.projectId) {
        try {
          const proj = getProject(conversation.projectId);
          projectName = proj.name;
          projectInstructions = proj.instructions;
          knowledge = await projectKnowledge(proj.id, lastUser?.content ?? '', 6000);
        } catch { /* deleted */ }
      }

      const customize = await assistantContext({ settings: app, incognito: store.incognito, tools: false, query: lastUser?.content ?? '', projectId: conversation.projectId });
      systemContent = buildSystemPrompt({
        modelName: entry.displayName,
        userName: app.userName,
        preferences: app.personalPreferences,
        projectName,
        projectInstructions,
        projectKnowledge: knowledge,
        customSystemPrompt: conversation.settings.inference?.systemPrompt ?? preset.inference.systemPrompt,
        artifacts: app.artifacts && supportsArtifactInstructions(entry),
        inlineVisualizations: app.inlineVisualizations && supportsArtifactInstructions(entry),
        inlineImages: app.inlineImages,
        toolNames,
        extraSections: customize.sections,
      });

      messagesCount = live.length + (compaction ? 1 : 0);
    } else {
      systemContent = buildSystemPrompt({ modelName: entry.displayName, userName: app.userName, preferences: app.personalPreferences, artifacts: true });
    }

    // Estimate breakdown proportions (for display only — the total comes from real stats).
    let sysTokens = estimateTokens(systemContent);
    const skillInstructions = (systemContent.match(/<skill>/g) || []).reduce((sum, _m) => sum + 200, 0);

    let toolsTokens = 0;
    if (conversationId && toolNames.length > 0) {
      toolsTokens = estimateTokens(chatToolGuidance(toolNames));
    }

    let skillsTokens = skillInstructions;
    let projectTokens = 0;
    if (conversationId) {
      try {
        const conv = this.store(conversationId).getConversation(conversationId);
        if (conv?.projectId) {
          const proj = getProject(conv.projectId);
          projectTokens += estimateTokens(`This conversation belongs to the project "${proj.name}".`);
          if (proj.instructions?.trim()) projectTokens += estimateTokens(`<project_instructions>\n${proj.instructions.trim()}\n</project_instructions>`);
        }
      } catch { /* deleted */ }
    }

    let messagesTokens = compaction ? summaryTokens(compactedText(compaction.part)) : 0;
    for (const m of live) {
      messagesTokens += estimateTokens(m.content);
      for (const a of m.attachments ?? []) messagesTokens += a.tokens ?? 0;
    }

    if (measured > 0 && stats?.context) {
      // The last request recorded what it held (instructions, tool definitions, history): scale those to
      // the real size, and Messages is whatever is left, including anything said since.
      const pending = pendingTokens(branch.slice(measuredAt + 1));
      const system = Math.round(stats.context.system * scale);
      estimatedTokens = Math.round(measured + pending * scale);
      toolsTokens = Math.round(stats.context.tools * scale);
      skillsTokens = Math.min(skillsTokens, system);
      projectTokens = Math.min(projectTokens, system - skillsTokens);
      sysTokens = Math.max(0, system - skillsTokens - projectTokens);
      messagesTokens = Math.max(0, estimatedTokens - sysTokens - toolsTokens - skillsTokens - projectTokens);
    } else {
      const rawBreakdown = sysTokens + toolsTokens + skillsTokens + projectTokens + messagesTokens;
      // Older replies recorded no breakdown: scale the estimates to the real total.
      const total = compacted ? compacted.tokens : promptTokens;
      if (total && rawBreakdown > 0) {
        const ratio = total / rawBreakdown;
        sysTokens = Math.round(sysTokens * ratio);
        toolsTokens = Math.round(toolsTokens * ratio);
        skillsTokens = Math.round(skillsTokens * ratio);
        projectTokens = Math.round(projectTokens * ratio);
        messagesTokens = Math.round(messagesTokens * ratio);
        // The latest reply isn't part of the prompt we just scaled to, so fold its real
        // completion tokens into Messages and the breakdown adds up to the real total.
        if (completionMessageId && !compacted) {
          messagesTokens += completionTokens ?? 0;
          messagesCount = (messagesCount ?? 0) + 1;
        }
        estimatedTokens = compacted ? total : total + (completionMessageId ? (completionTokens ?? 0) : 0);
      } else {
        // No stats yet: use our estimates.
        estimatedTokens = rawBreakdown;
      }
    }

    const freeTokens = Math.max(0, contextLength - estimatedTokens);
    const usagePercent = Math.min(100, Math.round((estimatedTokens / contextLength) * 100));

    return {
      contextLength,
      estimatedTokens,
      freeTokens,
      usagePercent,
      systemPrompt: { tokens: sysTokens, percent: Math.round((sysTokens / contextLength) * 100) },
      tools: { tokens: toolsTokens, percent: Math.round((toolsTokens / contextLength) * 100) },
      skills: { tokens: skillsTokens, percent: Math.round((skillsTokens / contextLength) * 100) },
      projectContext: { tokens: projectTokens, percent: Math.round((projectTokens / contextLength) * 100) },
      messages: { tokens: messagesTokens, percent: Math.round((messagesTokens / contextLength) * 100), count: messagesCount ?? 0 },
      reasoningMs,
      currentLeafId: conversationId ? (this.store(conversationId).getConversation(conversationId)?.currentLeafId ?? null) : null,
    };
  }
}

export const chat = new ChatOrchestrator();

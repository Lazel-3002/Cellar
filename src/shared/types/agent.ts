/** Cowork: an agent that works through a task with tools inside a folder. Code sessions share this machinery. */
import type { CodeSessionInfo } from './code';
import type { DesignSessionInfo } from './design';
import type { MathSessionInfo } from './math';
import type { StudySessionInfo } from './study';

export type ConversationKind = 'chat' | 'task' | 'code' | 'design' | 'math' | 'study';

/**
 * - ask: file changes and commands wait for approval
 * - auto-edits: file changes inside the folder run without asking; commands still ask
 * - plan: read-only investigation that ends with a plan
 */
export type PermissionMode = 'ask' | 'auto-edits' | 'plan';

export type TaskStatus = 'running' | 'waiting' | 'done' | 'stopped' | 'error';

export type TodoStatus = 'pending' | 'in_progress' | 'completed';

export interface TodoItem {
  content: string;
  status: TodoStatus;
}

export interface TaskFile {
  /** Relative to the task's working folder, with forward slashes. */
  path: string;
  absolutePath: string;
  action: 'created' | 'modified';
  tool: string;
  bytes?: number;
  updatedAt: number;
}

export interface TaskSource {
  url: string;
  title?: string;
  kind: 'search' | 'fetch';
  query?: string;
  /** Search engine that produced this result (e.g. 'duckduckgo', 'brave', 'searxng'), when kind is 'search'. */
  provider?: string;
  at: number;
}

export interface TaskState {
  /** The folder the user picked; null when they skipped and Cellar made a scratch folder. */
  folder: string | null;
  /** Where the tools actually operate (the picked folder or the scratch folder). */
  workDir: string;
  permissionMode: PermissionMode;
  status: TaskStatus;
  todos: TodoItem[];
  files: TaskFile[];
  sources: TaskSource[];
  /** Set by "Always allow" on a command approval. */
  allowCommands: boolean;
  /** Hosts the user allowed web_fetch to open without asking. */
  allowedDomains: string[];
  /** Set by "Allow for this task" on the first computer-use step; risky steps still ask. */
  computerAllowed?: boolean;
  /** Set by "Allow for this task" on an `ask_expert` card: later questions this task send without asking again. */
  expertAllowed?: boolean;
  /** `ask_expert` calls made so far in this task or chat turn, against the limit in Settings. */
  expertCalls?: number;
  /** Model calls used in the latest turn. */
  steps: number;
  maxSteps: number;
  /** Present for Code sessions. */
  code?: CodeSessionInfo;
  /** Present for Design sessions. */
  design?: DesignSessionInfo;
  /** Present for Math sessions. */
  math?: MathSessionInfo;
  /** Present for Study chats. */
  study?: StudySessionInfo;
}

/**
 * connector: tools from MCP servers (they ask unless their policy allows them). memory: remember/forget.
 * design, math and study: canvas, board or book changes (undoable, never ask). browser: the built-in Chromium panel.
 * module: `call`, which delegates work to another Cellar module. computer: seeing and using the Windows desktop.
 */
export type ToolCategory = 'read' | 'edit' | 'command' | 'web' | 'plan' | 'connector' | 'memory' | 'design' | 'math' | 'study' | 'browser' | 'module' | 'computer' | 'image';

export type ToolPartStatus = 'streaming' | 'awaiting-approval' | 'running' | 'done' | 'error' | 'denied' | 'cancelled';

/**
 * `browser` asks about a page in the built-in browser (its host can be allowed for the rest of the
 * task); `action` is anything else that only makes sense described in its own words — delegating to
 * a module, setting a reminder — and offers no "always allow". `computer` is the first step of computer
 * use in a task, whose "always allow" lets the rest of the task use the computer.
 */
export interface ApprovalRequest {
  kind: 'write' | 'edit' | 'document' | 'command' | 'web' | 'connector' | 'browser' | 'action' | 'computer' | 'question' | 'expert';
  /** For `question` (the ask_user tool) the title is the question itself. */
  title: string;
  /** For `question`: answers the user can pick with one click; they can always type their own. */
  options?: string[];
  /** For `question`: the options can be combined (toggle chips and a Send button) instead of answering on one click. */
  multiple?: boolean;
  /** Connector tools: the connector's name and the tool's own name. */
  connector?: string;
  tool?: string;
  path?: string;
  /** For writes: whether the file already exists. */
  exists?: boolean;
  /** File content, document outline or command text. */
  preview?: string;
  diff?: { oldText: string; newText: string };
  url?: string;
}

export interface ToolPart {
  type: 'tool';
  id: string;
  round: number;
  name: string;
  /** Raw JSON arguments as the model produced them. */
  argsText: string;
  args?: Record<string, unknown>;
  status: ToolPartStatus;
  category?: ToolCategory;
  /** Connector tools: the connector's name and the tool's own name, for display. */
  connector?: { name: string; tool: string };
  /** Tool output sent back to the model; live stream events carry a shortened copy. */
  result?: string;
  resultTruncated?: boolean;
  /** Attachment ids for images a connector tool result carried, shown to vision models alongside `result`. */
  resultImages?: string[];
  error?: string;
  approval?: ApprovalRequest;
  feedback?: string;
  startedAt?: number;
  finishedAt?: number;
}

export interface TextPart {
  type: 'text';
  round: number;
  text: string;
}

export interface ReasoningPart {
  type: 'reasoning';
  round: number;
  text: string;
  durationMs?: number;
}

/** Earlier rounds were summarized to free up the context window. */
export interface CompactionPart {
  type: 'compaction';
  round: number;
  summary: string;
  compactedRounds: number;
  /**
   * First round of this reply the summary does not cover: it and the later ones are still sent word
   * for word. Left out, nothing before `round` is sent.
   */
  tailFrom?: number;
  /** The files the summarized work read and changed, listed from the tool calls themselves. Sent with the summary. */
  files?: string;
  /** Set by /compact: the summary covers this whole turn and everything before it, and goes in front of the next request. */
  wholeTurn?: boolean;
  /** Size of the request before and after the summary replaced the earlier work, in tokens (about, from the server's own counts). */
  tokensBefore?: number;
  tokensAfter?: number;
}

/** One change a model made to the user's saved memory. */
export interface MemoryChange {
  action: 'created' | 'updated' | 'deleted';
  /** `note`: a memory from `remember`, /remember or Customize → Memory. `topic`: a grouped profile entry. */
  target: 'note' | 'topic';
  /** Id of the memory or topic (it no longer exists once deleted). */
  memoryId: string;
  /** The memory's text or the topic's title, for the notice. */
  label: string;
}

/**
 * A notice in the transcript that the model created, changed or deleted a memory. Display only: it is
 * never sent to a model, exported as part of the reply, or indexed for search.
 */
export interface MemoryPart extends MemoryChange {
  type: 'memory';
  round: number;
  /** Made by the background memory pass ("Generate memory from chats" or /update-memory), not by a tool call. */
  automatic?: boolean;
}

export type AgentPart = TextPart | ReasoningPart | ToolPart | CompactionPart | MemoryPart;

export type ApprovalAction = 'allow' | 'allow-all' | 'deny';

export interface ApprovalDecision {
  action: ApprovalAction;
  /** Optional note for the model when denying. */
  feedback?: string;
}

export interface TaskStartOptions {
  folder: string | null;
  /** Name for the new folder when `folder` is null; dated when left out. */
  folderName?: string;
  permissionMode: PermissionMode;
  /** Run commands without asking (scheduled tasks that the user allowed to). */
  allowCommands?: boolean;
}

export interface TaskNotice {
  conversationId: string;
  conversationKind: ConversationKind;
  title: string;
  body: string;
  kind: 'done' | 'approval' | 'error';
}

import type { AgentPart, ConversationKind, TaskStartOptions, TaskState, TaskStatus } from './agent';
import type { CodeMode, CodeStartOptions } from './code';
import type { DesignSelection, DesignStartOptions } from './design';
import type { MathSelection, MathStartOptions } from './math';
import type { StudyContext } from './study';
import type { InferenceParams, ModelRef } from './models';
import type { VoiceTurnContext } from './voice';

export type Role = 'user' | 'assistant' | 'system';

export type AttachmentKind = 'image' | 'text' | 'pdf';

export interface AttachmentRef {
  id: string;
  name: string;
  mime: string;
  size: number;
  kind: AttachmentKind;
  /** First characters of extracted text (text/pdf only). */
  preview?: string;
  /** Rough token estimate of the text payload. */
  tokens?: number;
}

export interface GenerationStats {
  ttftMs?: number;
  totalMs?: number;
  reasoningMs?: number;
  tokensPerSecond?: number;
  /** How fast the prompt was read, when the server reports it (llama.cpp, Ollama). */
  promptTokensPerSecond?: number;
  promptTokens?: number;
  completionTokens?: number;
  /** Agent turns add `completionTokens` up over every round; this is the last measured request's own. */
  lastCompletionTokens?: number;
  /** Part of that last completion that was thinking, which is not sent again unless `keepsThinking` is set. */
  reasoningTokens?: number;
  /** The model's template keeps earlier thinking, so later requests send this reply's thinking again. */
  keepsThinking?: boolean;
  /** Set when this reply cleared older thinking to make room: the id of the oldest message whose thinking is still sent. */
  thinkingFrom?: string;
  /** Agent turns: the round `promptTokens` was measured on. */
  measuredRound?: number;
  stopReason?: string;
  /**
   * Cellar's own estimate of what the last request held, in tokens: the instructions, the tool
   * definitions and the conversation. Next to the server's real `promptTokens` it shows how big each part is.
   */
  context?: { system: number; tools: number; history: number; countsThinking?: boolean };
}

export type MessageStatus = 'complete' | 'streaming' | 'stopped' | 'error';

export interface MessageModelInfo extends ModelRef {
  displayName: string;
}

export interface Message {
  id: string;
  conversationId: string;
  parentId: string | null;
  role: Role;
  content: string;
  reasoning?: string;
  attachments: AttachmentRef[];
  model?: MessageModelInfo;
  stats?: GenerationStats;
  status: MessageStatus;
  error?: string;
  /** Cowork turns: text, thinking and tool steps in order. `content` still holds the joined text. */
  parts?: AgentPart[];
  createdAt: number;
}

export type ChatExportFormat = 'markdown' | 'json';

export const THINKING_LEVELS = ['off', 'on', 'low', 'medium', 'high', 'xhigh'] as const;
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

export interface ConversationSettings {
  thinking?: ThinkingLevel;
  inference?: Partial<InferenceParams>;
  /** Started by Voice anywhere's Ask: where the request was spoken, for the model's instructions. */
  voice?: VoiceTurnContext;
}

export interface Conversation {
  id: string;
  kind: ConversationKind;
  title: string;
  projectId: string | null;
  starred: boolean;
  currentLeafId: string | null;
  model?: ModelRef;
  settings: ConversationSettings;
  /** Present for Cowork tasks. */
  task?: TaskState;
  incognito: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface ConversationSummary {
  id: string;
  kind: ConversationKind;
  title: string;
  projectId: string | null;
  projectName?: string;
  starred: boolean;
  updatedAt: number;
  taskStatus?: TaskStatus;
  preview?: string;
  /** Code sessions: repository, branch and mode. */
  repoName?: string;
  repoRoot?: string;
  branch?: string;
  codeMode?: CodeMode;
}

export interface ConversationWithMessages {
  conversation: Conversation;
  /** All messages in the tree; the renderer derives the visible branch from currentLeafId. */
  messages: Message[];
}

export interface ConversationFilter {
  query?: string;
  starred?: boolean;
  projectId?: string | null;
  kind?: ConversationKind;
  /** Only these kinds (ignored when `kind` is set). */
  kinds?: ConversationKind[];
  limit?: number;
}

export interface SendMessageInput {
  conversationId?: string;
  incognito?: boolean;
  projectId?: string | null;
  content: string;
  attachmentIds: string[];
  model: ModelRef;
  thinking: ThinkingLevel;
  /** Starts a Cowork task instead of a chat (only for new conversations). */
  task?: TaskStartOptions;
  /** Starts a Code session (only for new conversations). */
  code?: CodeStartOptions;
  /** Starts a Design session (only for new conversations). */
  design?: DesignStartOptions;
  /** Design sessions: what is selected on the canvas (null clears it). */
  designSelection?: DesignSelection | null;
  /** Starts a Math session (only for new conversations). */
  math?: MathStartOptions;
  /** Math sessions: the block the user has selected (null clears it). */
  mathSelection?: MathSelection | null;
  /** Study chats: the page the user is on and what of the book goes with the message. */
  studyContext?: StudyContext;
  /** Title for a new conversation (no generated title). Set by scheduled runs. */
  title?: string;
  /** A new conversation started by Voice anywhere's Ask (main process only; not accepted over IPC). */
  voice?: VoiceTurnContext;
}

export interface SendMessageResult {
  conversationId: string;
  userMessageId: string;
  assistantMessageId: string;
}

export type StreamEvent =
  | { type: 'status'; message: string }
  | { type: 'text'; delta: string }
  | { type: 'reasoning'; delta: string }
  | { type: 'tool_call'; id: string; name: string; argumentsDelta: string }
  | { type: 'usage'; promptTokens?: number; completionTokens?: number }
  | { type: 'stats'; stats: GenerationStats }
  | { type: 'error'; message: string }
  | { type: 'done'; stopReason?: string };

export interface ChatStreamEvent {
  conversationId: string;
  messageId: string;
  /** Accumulated state so a late subscriber can render immediately. */
  content: string;
  reasoning: string;
  status: MessageStatus | 'loading-model';
  statusMessage?: string;
  stats?: GenerationStats;
  error?: string;
  /** Cowork turns only: the steps so far (long tool results shortened) and the task state. */
  parts?: AgentPart[];
  task?: TaskState;
}

export interface SearchHit {
  conversationId: string;
  kind: ConversationKind;
  messageId?: string;
  title: string;
  snippet: string;
  updatedAt: number;
}

export interface Project {
  id: string;
  name: string;
  description: string;
  instructions: string;
  starred: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface ProjectFile {
  id: string;
  projectId: string;
  name: string;
  mime: string;
  size: number;
  tokens: number;
  createdAt: number;
}

/** Semantic search index of a project's files (Settings → Models → embedding model). */
export interface ProjectIndexStatus {
  projectId: string;
  model: ModelRef | null;
  chunks: number;
  embedded: number;
  state: 'off' | 'indexing' | 'partial' | 'ready' | 'error';
  message?: string;
}

export interface ProjectSummary extends Project {
  fileCount: number;
  conversationCount: number;
}

export interface ProjectDetail {
  project: Project;
  files: ProjectFile[];
  conversations: ConversationSummary[];
  index: ProjectIndexStatus;
}

export type ArtifactType = 'html' | 'svg' | 'react' | 'mermaid' | 'markdown' | 'code';

export interface Artifact {
  id: string;
  conversationId: string;
  messageId: string;
  identifier: string;
  type: ArtifactType;
  title: string;
  language?: string;
  content: string;
  version: number;
  createdAt: number;
}

export interface ArtifactSummary {
  id: string;
  conversationId: string;
  conversationTitle: string;
  identifier: string;
  type: ArtifactType;
  title: string;
  version: number;
  createdAt: number;
}

/** Breakdown of the context window for a conversation (used by /context command). */
export interface ContextInfo {
  /** Total tokens available in the model's context window. */
  contextLength: number;
  /** Tokens used so far — actual count from provider stats, not estimated. */
  estimatedTokens: number;
  /** Tokens remaining for conversation. */
  freeTokens: number;
  /** Percentage of context window used. */
  usagePercent: number;
  /** Token breakdown by source (scaled to match real total). */
  systemPrompt: { tokens: number; percent: number };
  tools: { tokens: number; percent: number };
  skills: { tokens: number; percent: number };
  projectContext: { tokens: number; percent: number };
  messages: { tokens: number; percent: number; count: number };
  /** Reasoning/thinking time in ms (from last generation), if available. */
  reasoningMs?: number;
  /** The conversation's current leaf message id (latest in the active branch). */
  currentLeafId: string | null;
}

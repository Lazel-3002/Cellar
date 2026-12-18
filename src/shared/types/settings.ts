import type { DecisionMode } from '../decision';
import type { PermissionMode } from './agent';
import type { CodeMode } from './code';
import type { ModelRef } from './models';
import type { TtsEngine, VoiceCleanup, VoiceInsertMethod } from './voice';

export type ThemePreference = 'dark' | 'light' | 'system';
export type ChatFont = 'default' | 'sans' | 'system';
/** duckduckgo falls back to Brave Search when DuckDuckGo refuses automated searches. */
export type WebSearchProvider = 'duckduckgo' | 'brave' | 'searxng';

export interface AppSettings {
  userName: string;
  personalPreferences: string;
  theme: ThemePreference;
  accent: string;
  chatFont: ChatFont;
  sendWithEnter: boolean;
  showGenerationStats: boolean;
  /** Reveal streamed replies at a steady pace instead of in token bursts. */
  smoothStreaming: boolean;
  /** How long each word (or letter) takes to fade in, in ms. */
  smoothFadeMs: number;
  /** Delay between one word starting and the next, in ms. */
  smoothStaggerMs: number;
  /** Blur a word starts from, in px (0 = plain fade). */
  smoothBlurPx: number;
  /** How far a word rises into place, in px. */
  smoothRisePx: number;
  smoothUnit: 'word' | 'char';
  /** Words shown per second while streaming; 0 = as fast as the model sends them. */
  smoothPace: number;
  /** Initial color streamed words appear in before brightening to normal text (hex, e.g. '#737373'). */
  smoothFadeStartColor: string;
  autoTitle: boolean;
  /** After a chat reply, ask the model for up to three short follow-up questions shown as chips. */
  followUps: boolean;
  /** Ask models to put substantial HTML/SVG/React/diagram output into artifacts. */
  artifacts: boolean;
  /** Let models render a self-contained HTML chart/diagram/widget inline in the chat. */
  inlineVisualizations: boolean;
  /** Let models request an inline photo with a [[image: query]] tag (DuckDuckGo image search). */
  inlineImages: boolean;
  defaultModel: ModelRef | null;
  defaultContextLength: number;
  jitLoad: boolean;
  idleUnloadMinutes: number;
  maxLoadedModels: number;
  modelsDir: string;
  extraModelDirs: string[];
  scanHfCache: boolean;
  scanLmStudio: boolean;
  /** Only a flag reaches the renderer; the token stays in main. */
  hasHfToken: boolean;
  activeRuntimeId: string | null;
  concurrentDownloads: number;
  onboardingDone: boolean;
  /** Permission mode for new Cowork tasks (the last one picked). */
  coworkPermissionMode: PermissionMode;
  /** Model calls per task turn before Cellar pauses the agent. */
  coworkMaxSteps: number;
  /** Let Cowork tasks search the web and open web pages. */
  coworkWebAccess: boolean;
  coworkNotifications: boolean;
  webSearchProvider: WebSearchProvider;
  searxngUrl: string;
  recentFolders: string[];
  /** Mode for new Code sessions (the last one picked). */
  codeMode: CodeMode;
  codeAutoAcceptEdits: boolean;
  /** New sessions in git repositories get their own worktree. */
  codeUseWorktrees: boolean;
  /** Model calls per Code turn before Cellar pauses the agent. */
  codeMaxSteps: number;
  /** Shell for the integrated terminal and run_command. */
  terminalShell: TerminalShell;
  recentRepos: string[];
  /** Chats with tool-capable models can search the web and read pages. */
  chatWebSearch: boolean;
  /** Skills turned off (by skill id). */
  disabledSkills: string[];
  /** Plugins turned off (by plugin id). */
  disabledPlugins: string[];
  /** Models see saved memories and can remember things when asked. */
  memoryEnabled: boolean;
  /** Models can search earlier chats (tool-capable models only). Kept for backward compatibility with chatReferenceEnabled. */
  searchPastChats: boolean;
  /** Quietly extract durable facts from conversations in the background, without being asked. */
  generateMemoryFromChats: boolean;
  /** Let generated memory include sensitive topics (health, religion, politics, etc.). */
  memorySensitiveTopics: boolean;
  /** Let tool-capable models search previous conversation history for relevant context. Supersedes searchPastChats. */
  chatReferenceEnabled: boolean;
  /** Closing the window keeps Cellar in the notification area so scheduled tasks keep running. */
  runInBackground: boolean;
  /** Global shortcut for the quick entry window ('' turns it off). Electron accelerator syntax. */
  quickEntryShortcut: string;
  /** whisper.cpp model file used for dictation. */
  voiceModel: string;
  /** Dictation language: 'auto' or an ISO 639-1 code. */
  voiceLanguage: string;
  /** Image: the image model file in use ('' picks the first one found). */
  imageModel: string;
  /** Image: the text encoder file in use ('' picks the first one found). */
  imageEncoder: string;
  /** Image: unload chat models before generating, so the image model has the graphics memory. */
  imageFreeVram: boolean;
  /** Embedding model for project knowledge search; null keeps keyword search only. */
  embeddingModel: ModelRef | null;
  /** Automatic background update checks (every few hours). "Check for updates" in Settings always runs regardless. */
  autoUpdateCheck: boolean;
  /** Read finished assistant replies aloud. */
  voiceReplies: boolean;
  /** SpeechSynthesisVoice.name; '' uses the system default voice. */
  voiceReplyVoice: string;
  /** Which engine speaks: Chromium's own voices, or a downloaded piper voice. */
  ttsEngine: TtsEngine;
  /** The piper voice to speak with, e.g. en_US-amy-medium. */
  piperVoice: string;
  /** Re-transcribe while the mic is still open, committing settled text at pauses. */
  voiceStreaming: boolean;
  /** Voice anywhere: hold keys in any app to dictate, rewrite the selection or ask (Windows). Off by default. */
  voiceAnywhere: boolean;
  /** Keys held to dictate, e.g. "Ctrl+Win". */
  voiceDictateKeys: string;
  /** Keys held to ask (or, with text selected, to rewrite it), e.g. "Alt+Win". */
  voiceAskKeys: string;
  /** Keys held to have it done on the computer (computer use for that request), e.g. "Ctrl+Alt+Win". */
  voiceComputerKeys: string;
  /** The person's own instructions for Voice anywhere (clean-up, Edit, Ask and computer use). */
  voiceInstructions: string;
  /** The one chat every Ask and computer-use request goes into ('' until the first one). */
  voiceConversationId: string;
  /** A quick tap keeps recording hands-free until the next tap. */
  voiceTapToLock: boolean;
  /** How the words get into the app: pasted through the clipboard (put back afterwards), or typed key by key. */
  voiceInsertMethod: VoiceInsertMethod;
  /** Dictation clean-up: whisper's text as it is, simple rules, or a model. */
  voiceCleanup: VoiceCleanup;
  /** The clean-up model; null lets Cellar pick a small installed one. */
  voiceCleanupModel: ModelRef | null;
  /** Run the clean-up model on the processor only, so the graphics memory stays with chat and Image. */
  voiceCleanupOnCpu: boolean;
  /** Match the tone to the app: casual in chat apps, full sentences in email, word for word in code. */
  voiceAppTone: boolean;
  /** Names and terms dictation should spell right. */
  voiceDictionary: string[];
  /** Microphone deviceId; '' uses the system default. */
  voiceMicDeviceId: string;
  /** Short sounds when recording starts and stops. */
  voiceSounds: boolean;
  /** Read Voice anywhere's answers aloud. */
  voiceSpeakAnswers: boolean;
  /** Keep a history of what was dictated and asked, on this computer only. */
  voiceHistory: boolean;
  /** Do not listen while a full-screen game, video or presentation is in front. */
  voiceIgnoreFullscreen: boolean;
  /** Let models open, read and click pages in Cellar's built-in browser. The panel itself is always available to the user. */
  browserEnabled: boolean;
  /**
   * How any tool call that would normally ask first (opening a web page, filling a field, editing
   * a file, running a command, calling a connector, …) gets approved.
   * manual: the user approves each one, as today. auto: a quick, context-free model call reviews
   * and allows or denies it on its own. bypass: it runs without asking.
   */
  approvalMode: 'manual' | 'auto' | 'bypass';
  /** Built-in-browser tool calls per task turn before Cellar pauses the agent, separate from the overall step limit. */
  browserMaxSteps: number;
  /** Let chats run terminal/PowerShell commands with run_command, sandboxed to ~/.cellar/chat. Off by default. */
  chatCommands: boolean;
  /** Offer the `use_module(module, task)` tool in chats, so a chat can hand work to Code, Math, Design, Cowork or Voice. */
  moduleCalls: boolean;
  /** How many `use_module` requests each module accepts per minute. */
  moduleCallsPerMinute: number;
  /** Let models set their own reminders with `create_reminder`; they fire through the scheduled-task machinery. */
  selfScheduling: boolean;
  /**
   * Let a local model ask a bigger one for help with `ask_expert` when it is stuck (a bug it cannot find). The question
   * and the code it pastes leave this computer for the chosen model. Off by default.
   */
  expertEnabled: boolean;
  /** The model `ask_expert` calls: any model from any provider, usually a cloud connection added under Connections. */
  expertModel: ModelRef | null;
  /** Show what would be sent and wait for a yes before every call (a yes can last for the rest of a task). Turning this off sends without asking. */
  expertAskEachTime: boolean;
  /** Most `ask_expert` calls in one task or chat turn, so a model that keeps asking cannot run up a bill. */
  expertMaxCalls: number;
  /**
   * llama.cpp: save a conversation's context (its KV cache) to disk when its model unloads or another prompt needs the
   * slot, and load it back on the next message, so a long conversation is not read again from the start. Off by default.
   */
  kvCacheSave: boolean;
  /** Delete saved contexts not used for this many days (0 keeps them until deleted by hand). */
  kvCacheDays: number;
  /** Delete the least recently used saved contexts beyond this many GB (0 = no limit). */
  kvCacheMaxGB: number;
  /** Pause a run when the model repeats one identical tool call 4 times in a row. Off lets it keep retrying unattended. */
  pauseOnRepeatedCalls: boolean;
  /**
   * Summarize older work before the context window fills (chats, Cowork, Code, Design, Math, Study).
   * Off: only when a request would otherwise no longer fit.
   */
  autoCompact: boolean;
  /** Percent of the model's context window at which auto-compact starts (40–95). */
  autoCompactThreshold: number;
  /** Let models search the public MCP registry and propose installing an extension (the user always confirms). Off by default. */
  extensionTools: boolean;
  /** Computer use: let models see the screen and use the mouse and keyboard (Windows). Off by default. */
  computerUse: boolean;
  /** Computer-use steps per turn before Cellar pauses the agent. */
  computerMaxSteps: number;
  /**
   * What a vision model gets from a look at the screen: the screenshot with the numbered controls
   * and on-screen text, or the clean screenshot alone. Models without vision always get the list.
   */
  computerScreenMode: 'controls' | 'image';
  /** Draw numbered boxes on the controls in each screenshot (the model can click by number). */
  computerMarks: boolean;
  /** How the model gives x/y: auto picks the 0–1000 grid for Qwen3-VL-family models, pixels otherwise. */
  computerCoordinates: 'auto' | 'pixels' | 'normalized';
  /** Longest side of the screenshot the model sees, in pixels (bigger reads better, costs more context). */
  computerScreenshotWidth: number;
  /** Minimize Cellar's window while the model uses the computer (restored when the turn ends). */
  computerHideWindow: boolean;
  /** Moving the mouse yourself pauses the model until you press Resume. */
  computerPauseOnMouse: boolean;
  /** Apps (process or window-title words) Cellar never looks at or touches. */
  computerBlockedApps: string[];
  /** Which display the model sees and uses (index in Windows' list; 0 is usually the main one). */
  computerDisplay: number;
  /**
   * Who picks each computer-use step: the chat model; the chat model with a fast decision model it hands
   * clicking to (`computer_auto`); or the decision model alone, with no chat model.
   */
  computerDecisionMode: DecisionMode;
  /** The decision model's file in the library, or null when none is chosen (then the chat model does everything). */
  computerDecisionModel: string | null;
  /** Percent sure the decision model must be before it acts (0-90). */
  computerDecisionConfidence: number;
  /** Run the decision model on the graphics card (fast, takes video memory) instead of the processor. */
  computerDecisionGpu: boolean;
  /** Local API server: other apps on this computer see Cellar's own models as an Ollama and an LM Studio. Off by default. */
  apiServer: boolean;
  /** Port that imitates Ollama (its default is 11434); 0 does not listen. */
  apiServerOllamaPort: number;
  /** Port that imitates LM Studio (its default is 1234); 0 does not listen. */
  apiServerLmStudioPort: number;
}

export interface ApiServerStatus {
  enabled: boolean;
  listeners: Array<{ port: number; state: 'listening' | 'error'; message?: string }>;
}

export type TerminalShell = 'auto' | 'pwsh' | 'powershell' | 'cmd';

export type AppSettingsPatch = Partial<Omit<AppSettings, 'hasHfToken'>> & {
  /** undefined = keep, '' = clear. */
  hfToken?: string;
};

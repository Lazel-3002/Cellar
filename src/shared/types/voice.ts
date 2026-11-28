/** Voice dictation with whisper.cpp, spoken replies through the system voices or piper, and Voice anywhere. */
import type { ModelRef } from './models';

export type WhisperVariant = 'cpu' | 'blas' | 'cuda-12' | 'cuda-13';

export interface WhisperRuntime {
  variant: WhisperVariant;
  /** Release tag, e.g. b5130. */
  tag: string;
  dir: string;
  cliPath: string;
  /** Set when a newer release ships this build; reinstalling picks it up. */
  updateAvailable?: string;
}

export interface WhisperModelInfo {
  /** File name, e.g. ggml-base.bin. */
  id: string;
  label: string;
  sizeBytes: number;
  multilingual: boolean;
  description: string;
  installed: boolean;
}

export interface VoiceStatus {
  runtime: WhisperRuntime | null;
  models: WhisperModelInfo[];
  /** The model dictation uses (installed or not). */
  model: string;
  language: string;
  /** A runtime and the chosen model are both installed. */
  ready: boolean;
  /** Best build for the detected GPU, among the ones the project currently ships. */
  recommendedVariant: WhisperVariant;
  /** Builds with a Windows asset in a recent whisper.cpp release; all of them until the list has been fetched. */
  availableVariants: WhisperVariant[];
  /** Newest whisper.cpp release tag seen on GitHub. */
  latestTag?: string;
}

export interface VoiceProgress {
  kind: 'runtime' | 'model' | 'tts';
  id: string;
  stage: 'downloading' | 'extracting' | 'done' | 'error';
  receivedBytes: number;
  totalBytes: number;
  message?: string;
}

export interface TranscriptionResult {
  text: string;
  durationMs: number;
}

/** Spoken replies: Chromium's own voices, or piper for better ones. */
export type TtsEngine = 'system' | 'piper';

export interface PiperVoiceInfo {
  id: string;
  label: string;
  language: string;
  quality: 'medium' | 'high';
  sizeBytes: number;
  /** Path inside the rhasspy/piper-voices repository. */
  path: string;
  installed: boolean;
}

export interface TtsStatus {
  engine: TtsEngine;
  speakReplies: boolean;
  /** SpeechSynthesisVoice.name for the system engine. */
  systemVoice: string;
  piperInstalled: boolean;
  piperVoice: string;
  voices: PiperVoiceInfo[];
  /** The chosen engine can speak right now. */
  ready: boolean;
}

// ---------- Voice anywhere ----------

/** Dictate types the words; Ask answers (or, with text selected, rewrites it: Edit); Computer does it on the desktop. */
export type VoiceAnywhereMode = 'dictate' | 'ask' | 'edit' | 'computer';
export type VoiceCleanup = 'off' | 'rules' | 'ai';
export type VoiceInsertMethod = 'paste' | 'type';

/** Where an Ask request was spoken, kept on the conversation for the model's instructions. */
export interface VoiceTurnContext {
  /** The app's friendly name ("Outlook"). */
  app: string;
  title: string;
  /** The control under the mouse pointer when the request started ("button “Send”"). */
  pointer?: string;
  /** Computer: the person asked for it to be done on their desktop (computer use is on for that request). */
  mode?: 'ask' | 'computer';
  /** The spoken user message. All requests share one chat, and the model's history starts here. */
  messageId?: string;
}

export type VoiceAnywherePhase = 'idle' | 'listening' | 'transcribing' | 'working' | 'result' | 'done' | 'error';

/** What the Voice anywhere bar shows, and what its recorder should be doing. */
export interface VoiceAnywhereState {
  phase: VoiceAnywherePhase;
  /** Bumped for each new session, so a late reply from an older one is ignored. */
  session: number;
  mode: VoiceAnywhereMode;
  /** Hands-free: recording continues after the keys are let go, until the next tap. */
  locked?: boolean;
  /** The app the words go to. */
  app?: string;
  /** What is happening right now ("Cleaning up…"). */
  status?: string;
  /** What was said (Edit and Ask), or what was inserted (dictation). */
  transcript?: string;
  answer?: string;
  /** The answer is still being written. */
  answering?: boolean;
  /** What the Insert button pastes. */
  insertText?: string;
  conversationId?: string;
  messageId?: string;
  approval?: { toolCallId: string; title: string; detail?: string; canAllowAll: boolean };
  error?: string;
  /** Recorder settings for this session. */
  micDeviceId?: string;
  sounds?: boolean;
  streaming?: boolean;
  /** Read the finished answer aloud. */
  speak?: boolean;
}

export type VoiceAnywhereAction = 'insert' | 'copy' | 'open' | 'close' | 'stop';

export interface VoiceHistoryItem {
  id: string;
  mode: 'dictate' | 'edit' | 'ask' | 'computer';
  app: string;
  title: string;
  /** What was said: the dictation before clean-up, or the instruction or question. */
  raw: string;
  /** What was inserted, or the answer. */
  text: string;
  conversationId?: string;
  durationMs: number;
  createdAt: number;
}

export interface VoiceAnywhereStatus {
  /** Windows only for now. */
  supported: boolean;
  enabled: boolean;
  /** The keyboard hook is listening for the keys. */
  listening: boolean;
  dictateKeys: string;
  askKeys: string;
  computerKeys: string;
  /** Why it is not listening, in words. */
  problem?: string;
  /** whisper.cpp and the chosen voice model are installed. */
  whisperReady: boolean;
  /** The model AI clean-up uses right now; `automatic` when Cellar picked it. Null when there is none. */
  cleanupModel: { ref: ModelRef; name: string; automatic: boolean } | null;
}

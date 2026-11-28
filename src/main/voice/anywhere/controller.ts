/**
 * Voice anywhere: hold the keys in any app, talk, let go.
 *
 * - The dictation keys paste what you said, cleaned up, where the cursor is (and press Enter when the
 *   clean-up says so).
 * - The Ask keys rewrite the selected text by a spoken instruction (Edit) or, with nothing selected,
 *   ask Cellar, which can look at the window, search or set reminders, and answers in the bar.
 * - The Computer keys have it done on the desktop: a chat with computer use on for that request.
 *
 * The keyboard hook, the paste and the selection live in the helper process; the microphone lives in
 * the bar's window, which reports the transcript back. One session at a time, numbered, so anything
 * late from an older one is ignored. Everything it uses comes in through `VoiceDeps`, which is what
 * lets the tests drive it with fakes.
 */
import type { ApprovalAction, ToolPart } from '@shared/types/agent';
import type { ChatStreamEvent } from '@shared/types/chat';
import type { ComputerState, ScreenRect } from '@shared/types/computer';
import type { ModelRef } from '@shared/types/models';
import type { AppSettings } from '@shared/types/settings';
import type { VoiceAnywhereAction, VoiceAnywhereState, VoiceAnywhereStatus, VoiceHistoryItem } from '@shared/types/voice';
import { appLabel, appStyle, extractInsert, FULLSCREEN_STATES, lightCleanup, parseHoldKeys, selectionByCopyAllowed, TAP_MS, withoutInsertTags, type AppStyle } from '@shared/voice-anywhere';
import type { ComputerHelper, FocusedInfo, HotkeyEvent } from '../../computer/helper';
import { logger } from '../../lib/log';
import { errorMessage } from '../../lib/util';

const log = logger('voice');

/** The bar appears this long after the keys go down: a Windows shortcut (Ctrl+Win+→) aborts before anything flickers. */
const SHOW_DELAY_MS = 120;
/** Another key this soon after the combination is a shortcut; later it is a stray key that changes nothing. */
const SHORTCUT_MS = 600;
const TRANSCRIBE_TIMEOUT_MS = 90_000;
const DONE_MS = 1400;
const ERROR_MS = 4500;
/** What a finished computer-use run said stays this long, then the bar goes. */
const COMPUTER_ANSWER_MS = 10_000;

export type VoiceHelper = Pick<ComputerHelper, 'watchKeys' | 'armEscape' | 'focused' | 'notificationState' | 'paste' | 'type' | 'keys' | 'selection' | 'running' | 'kill' | 'on'>;

export interface VoicePillWindow {
  prepare(): void;
  show(near?: ScreenRect | null): void;
  hide(): void;
  visible(): boolean;
  destroy(): void;
}

export interface VoiceDeps {
  helper: VoiceHelper;
  pill: VoicePillWindow;
  settings: () => AppSettings;
  emit: (state: VoiceAnywhereState) => void;
  /** History or status changed (for Settings). */
  changed: () => void;
  /** Computer use has the mouse and keyboard: keep out of its way. */
  computerBusy: () => boolean;
  cleanup: (raw: string, o: { style: AppStyle; language: string; dictionary: string[]; instructions: string; field: string; onStatus: (status: string) => void }) => Promise<{ text: string; enter?: boolean }>;
  rewrite: (o: { instruction: string; selection: string; app: string; style: AppStyle; instructions: string; onStatus: (status: string) => void }) => Promise<{ kind: 'replace' | 'answer'; text: string }>;
  ask: (o: { request: string; target: FocusedInfo; mode: 'ask' | 'computer' }) => Promise<{ conversationId: string; messageId: string }>;
  history: (item: Omit<VoiceHistoryItem, 'id' | 'createdAt'>) => void;
  openConversation: (conversationId: string) => void;
  copy: (text: string) => void;
  approve: (messageId: string, toolCallId: string, action: ApprovalAction) => void;
  stopMessage: (messageId: string) => void;
  stopWhisper: () => void;
  whisperReady: () => Promise<boolean>;
  cleanupModel: () => Promise<{ ref: ModelRef; name: string; automatic: boolean } | null>;
  /** Tests drive the keys with SendInput; real use counts only a real keyboard. */
  acceptInjected: boolean;
  platform: NodeJS.Platform;
}

type Kind = 'dictate' | 'ask' | 'computer';

interface Session {
  id: number;
  kind: Kind;
  /** The helper's tick count when the keys went down. */
  pressedAt: number;
  startedAt: number;
  locked: boolean;
  /** Cancelled, closed or replaced: whatever it was doing must not reach the screen any more. */
  over: boolean;
  target: FocusedInfo | null;
  style: AppStyle;
  ready: Promise<FocusedInfo | null>;
  showTimer?: NodeJS.Timeout;
}

interface Asking {
  session: number;
  mode: 'ask' | 'computer';
  conversationId: string;
  messageId: string;
  request: string;
  app: string;
  title: string;
  startedAt: number;
  saved: boolean;
}

const TOOL_WORDS: Array<[RegExp, string]> = [
  [/^web_search$/, 'Searching the web…'],
  [/^web_fetch$|^browse_/, 'Reading a page…'],
  [/^create_reminder$/, 'Setting a reminder…'],
  [/^computer_/, 'Using the computer…'],
  [/^remember$/, 'Remembering…'],
  [/^(?:search_chats|read_chat)$/, 'Looking through past chats…'],
  [/^calculate$/, 'Calculating…'],
];

function toolStatus(name: string): string {
  for (const [pattern, words] of TOOL_WORDS) if (pattern.test(name)) return words;
  return 'Working…';
}

const kindOf = (name: string): Kind => (name === 'ask' || name === 'computer' ? name : 'dictate');

export class VoiceAnywhere {
  private state: VoiceAnywhereState = { phase: 'idle', session: 0, mode: 'dictate' };
  private session: Session | null = null;
  private counter = 0;
  private listening = false;
  private problem: string | undefined;
  /** The combos the helper is listening for, as last sent. */
  private armed = '';
  private failures = 0;
  private reArm: NodeJS.Timeout | null = null;
  private hideTimer: NodeJS.Timeout | null = null;
  private transcribeTimer: NodeJS.Timeout | null = null;
  private asking: Asking | null = null;
  private computerActive = false;
  private queue: Promise<void> = Promise.resolve();
  private unsubscribe: Array<() => void> = [];

  constructor(private readonly deps: VoiceDeps) {}

  install(): void {
    this.unsubscribe.push(this.deps.helper.on('hotkey', (e) => this.onHotkey(e)));
    this.unsubscribe.push(this.deps.helper.on('exit', () => this.onHelperExit()));
    void this.sync();
  }

  dispose(): void {
    for (const off of this.unsubscribe.splice(0)) off();
    if (this.reArm) clearTimeout(this.reArm);
    this.clearTimers();
    this.deps.helper.kill();
    this.deps.pill.destroy();
    this.deps.stopWhisper();
  }

  current(): VoiceAnywhereState {
    return this.state;
  }

  async status(): Promise<VoiceAnywhereStatus> {
    const app = this.deps.settings();
    const [whisperReady, cleanupModel] = await Promise.all([this.deps.whisperReady().catch(() => false), this.deps.cleanupModel().catch(() => null)]);
    return {
      supported: this.deps.platform === 'win32',
      enabled: app.voiceAnywhere,
      listening: this.listening,
      dictateKeys: app.voiceDictateKeys,
      askKeys: app.voiceAskKeys,
      computerKeys: app.voiceComputerKeys,
      problem: this.problem,
      whisperReady,
      cleanupModel,
    };
  }

  /** Settings changed: start or stop listening, or listen for other keys. Calls run one after another. */
  sync(): Promise<void> {
    this.queue = this.queue.then(() => this.syncNow()).catch((err) => log.warn('voice anywhere sync failed', errorMessage(err)));
    return this.queue;
  }

  private async syncNow(): Promise<void> {
    const app = this.deps.settings();
    if (!app.voiceAnywhere || this.deps.platform !== 'win32') {
      const problem = app.voiceAnywhere ? 'Voice anywhere works on Windows only for now.' : undefined;
      const active = this.listening || !!this.armed || !!this.session || this.deps.helper.running();
      if (active) {
        this.armed = '';
        this.listening = false;
        if (this.session) this.end(this.session);
        if (this.deps.helper.running()) await this.deps.helper.watchKeys([]).catch(() => undefined);
        this.deps.helper.kill();
        this.deps.stopWhisper();
      }
      this.deps.pill.destroy();
      if (active || problem !== this.problem) {
        this.problem = problem;
        this.deps.changed();
      }
      return;
    }
    let hotkeys: Array<{ name: string; keys: number[][] }>;
    try {
      hotkeys = [
        { name: 'dictate', keys: parseHoldKeys(app.voiceDictateKeys).slots },
        { name: 'ask', keys: parseHoldKeys(app.voiceAskKeys).slots },
        { name: 'computer', keys: parseHoldKeys(app.voiceComputerKeys).slots },
      ];
    } catch (err) {
      this.problem = errorMessage(err);
      this.listening = false;
      this.deps.changed();
      return;
    }
    const signature = JSON.stringify(hotkeys);
    if (signature === this.armed && this.listening && this.deps.helper.running()) return;
    try {
      const result = await this.deps.helper.watchKeys(hotkeys, this.deps.acceptInjected);
      this.listening = result.watching;
      this.armed = result.watching ? signature : '';
      this.problem = result.watching ? undefined : 'Windows did not let Cellar watch the keyboard.';
      if (result.watching) this.failures = 0;
    } catch (err) {
      this.listening = false;
      this.armed = '';
      this.problem = errorMessage(err);
    }
    this.deps.pill.prepare();
    this.deps.changed();
  }

  private onHelperExit(): void {
    const wasListening = this.listening;
    this.listening = false;
    this.armed = '';
    const s = this.session;
    if (s && this.busy()) this.fail(s, 'The keyboard helper stopped. Try again.');
    if (!this.deps.settings().voiceAnywhere || !wasListening) return;
    // The hook went with the process: listen again, backing off if it keeps failing.
    const delay = Math.min(30_000, 1000 * 2 ** this.failures++);
    log.warn(`the keyboard helper stopped; listening again in ${delay / 1000} s`);
    if (this.reArm) clearTimeout(this.reArm);
    this.reArm = setTimeout(() => {
      this.reArm = null;
      void this.sync();
    }, delay);
  }

  // ---------- keys ----------

  /** Listening, transcribing or working: a new press waits for it. */
  private busy(): boolean {
    return this.state.phase === 'listening' || this.state.phase === 'transcribing' || this.state.phase === 'working';
  }

  onHotkey(e: HotkeyEvent): void {
    const s = this.session;
    const phase = this.state.phase;
    log.info(`keys ${e.phase} ${e.name} (${phase})`);
    switch (e.phase) {
      case 'down':
        // The second tap of a hands-free recording ends it.
        if (s && phase === 'listening' && s.locked) return this.finish(s);
        if (this.busy()) return;
        return this.begin(kindOf(e.name), e.t);
      case 'upgrade':
        // Another key joined (Ctrl+Win, then Alt): the bigger combination's mode, keeping what was said.
        if (s && phase === 'listening' && !s.locked && kindOf(e.name) !== s.kind) {
          s.kind = kindOf(e.name);
          this.patch(s, { mode: s.kind });
        }
        return;
      case 'up':
        if (!s || phase !== 'listening' || s.locked) return;
        if (e.t - s.pressedAt < TAP_MS) {
          if (this.deps.settings().voiceTapToLock) {
            s.locked = true;
            this.patch(s, { locked: true });
          } else {
            this.cancel(s);
          }
          return;
        }
        return this.finish(s);
      case 'abort':
        // Another key right after the combination is a Windows shortcut (Ctrl+Win+→), not a request to talk.
        // Later it is a stray key, and what was already said is kept.
        if (s && phase === 'listening' && !s.locked && e.t - s.pressedAt < SHORTCUT_MS) this.cancel(s);
        return;
      case 'escape':
        if (!s) return;
        if (this.busy()) this.cancel(s);
        else if (phase !== 'idle') this.close();
        return;
    }
  }

  private begin(kind: Kind, pressedAt: number): void {
    if (this.deps.computerBusy()) return;
    const app = this.deps.settings();
    // A new request replaces the one still answering or acting: one assistant at a time.
    this.stopAnswer();
    if (this.session) this.end(this.session, { keepPill: true });
    this.clearTimers();
    const session: Session = { id: ++this.counter, kind, pressedAt, startedAt: Date.now(), locked: false, over: false, target: null, style: 'neutral', ready: Promise.resolve(null) };
    this.session = session;
    this.asking = null;
    this.set({
      phase: 'listening',
      session: session.id,
      mode: kind,
      micDeviceId: app.voiceMicDeviceId || undefined,
      sounds: app.voiceSounds,
      streaming: app.voiceStreaming !== false,
      speak: app.voiceSpeakAnswers,
    });
    void this.deps.helper.armEscape(true).catch(() => undefined);
    session.showTimer = setTimeout(() => {
      if (this.live(session)) this.deps.pill.show(session.target?.rect);
    }, SHOW_DELAY_MS);
    session.ready = this.inspect(session);
  }

  /** Where the words will go, while the microphone is already recording. */
  private async inspect(session: Session): Promise<FocusedInfo | null> {
    const app = this.deps.settings();
    try {
      const [focused, notification] = await Promise.all([
        this.deps.helper.focused(),
        app.voiceIgnoreFullscreen ? this.deps.helper.notificationState().catch(() => 0) : Promise.resolve(0),
      ]);
      if (!this.live(session)) return null;
      if (FULLSCREEN_STATES.has(notification) && !focused.cellar) {
        // A game or a presentation: stay out of it without a word.
        this.cancel(session);
        return null;
      }
      if (focused.element?.password) {
        this.fail(session, "That's a password field, so Voice anywhere won't type there.");
        return null;
      }
      session.target = focused;
      session.style = app.voiceAppTone ? appStyle(focused.process, focused.title) : 'neutral';
      this.patch(session, { app: appLabel(focused.process) });
      if (this.deps.pill.visible()) this.deps.pill.show(focused.rect);
      return focused;
    } catch (err) {
      if (this.live(session)) this.fail(session, errorMessage(err));
      return null;
    }
  }

  private finish(s: Session): void {
    if (s.showTimer) clearTimeout(s.showTimer);
    this.deps.pill.show(s.target?.rect);
    s.locked = false;
    this.patch(s, { phase: 'transcribing', status: 'Transcribing…', locked: false });
    this.transcribeTimer = setTimeout(() => {
      if (this.live(s) && this.state.phase === 'transcribing') this.fail(s, 'Transcribing took too long.');
    }, TRANSCRIBE_TIMEOUT_MS);
  }

  // ---------- from the bar ----------

  /** The bar's recorder finished: everything said in this session, transcribed at full quality. */
  async transcript(sessionId: number, text: string): Promise<void> {
    const s = this.session;
    if (!s || s.id !== sessionId || !this.live(s) || this.state.phase !== 'transcribing') return;
    if (this.transcribeTimer) clearTimeout(this.transcribeTimer);
    const target = await s.ready;
    if (!target || !this.live(s)) return;
    const said = text.trim();
    if (!said) return this.fail(s, 'No speech was recognized.');
    try {
      if (s.kind === 'dictate') await this.dictate(s, said, target);
      else if (s.kind === 'computer') await this.ask(s, said, target, 'computer');
      else await this.command(s, said, target);
    } catch (err) {
      if (this.live(s)) this.fail(s, errorMessage(err));
    }
  }

  recorderFailed(sessionId: number, message: string): void {
    const s = this.session;
    if (s && s.id === sessionId && this.live(s) && this.busy()) this.fail(s, message);
  }

  async action(action: VoiceAnywhereAction): Promise<void> {
    const s = this.session;
    switch (action) {
      case 'insert': {
        const text = this.state.insertText ?? (this.state.answer ? withoutInsertTags(this.state.answer) : '');
        if (!s || !text) return;
        try {
          await this.insert(text, s.style);
          this.close();
        } catch (err) {
          this.patch(s, { error: errorMessage(err) });
        }
        return;
      }
      case 'copy': {
        const text = this.state.insertText ?? this.state.answer;
        if (s && text) {
          this.deps.copy(text);
          this.patch(s, { status: 'Copied' });
        }
        return;
      }
      case 'open':
        // It carries on in Cellar: the bar goes, the answer keeps coming.
        if (this.state.conversationId) this.deps.openConversation(this.state.conversationId);
        if (s) this.end(s);
        return;
      case 'stop':
        if (this.asking && this.state.answering) this.deps.stopMessage(this.asking.messageId);
        else if (s && this.busy()) this.cancel(s);
        return;
      case 'close':
        this.close();
        return;
    }
  }

  approve(action: ApprovalAction): void {
    const a = this.asking;
    const approval = this.state.approval;
    if (!a || !approval) return;
    this.deps.approve(a.messageId, approval.toolCallId, action);
    if (this.session) this.patch(this.session, { approval: undefined, status: action === 'deny' ? 'Denied' : 'Continuing…' });
  }

  // ---------- the three modes ----------

  private async dictate(s: Session, raw: string, target: FocusedInfo): Promise<void> {
    const app = this.deps.settings();
    let text = raw;
    let enter = false;
    if (app.voiceCleanup === 'rules') text = lightCleanup(raw, s.style, app.voiceLanguage);
    else if (app.voiceCleanup === 'ai') {
      this.patch(s, { phase: 'working', status: 'Cleaning up…', transcript: raw });
      // Where it goes, so instructions like "press Enter after a web address" can be followed.
      const field = [appLabel(target.process), target.title && `“${target.title}”`, target.element?.name && `the ${target.element.role} “${target.element.name}”`].filter(Boolean).join(', ');
      const cleaned = await this.deps.cleanup(raw, {
        style: s.style,
        language: app.voiceLanguage,
        dictionary: app.voiceDictionary,
        instructions: app.voiceInstructions,
        field,
        onStatus: (status) => this.patch(s, { status }),
      });
      text = cleaned.text;
      enter = !!cleaned.enter;
    }
    if (!this.live(s)) return;
    if (!text.trim()) return this.fail(s, 'Nothing was left to insert.');
    // Saved first: if it cannot be pasted, it is still there to copy.
    this.record({ mode: 'dictate', app: appLabel(target.process), title: target.title, raw, text, durationMs: Date.now() - s.startedAt });
    this.patch(s, { phase: 'working', status: 'Inserting…', transcript: text });
    await this.insert(text, s.style);
    if (enter && this.live(s)) await this.deps.helper.keys([{ vk: 0x0d }]);
    this.done(s, text, enter ? 'Inserted and pressed Enter' : 'Inserted');
  }

  private async command(s: Session, said: string, target: FocusedInfo): Promise<void> {
    this.patch(s, { phase: 'working', status: 'Reading the selection…', transcript: said });
    const selection = await this.deps.helper.selection(selectionByCopyAllowed(s.style)).catch(() => ({ text: '', source: 'none' as const }));
    if (!this.live(s)) return;
    if (selection.source === 'password') return this.fail(s, "That's a password field, so Voice anywhere won't change it.");
    if (selection.text.trim()) return this.edit(s, said, selection.text, target);
    return this.ask(s, said, target, 'ask');
  }

  private async edit(s: Session, instruction: string, selection: string, target: FocusedInfo): Promise<void> {
    const label = appLabel(target.process);
    this.patch(s, { mode: 'edit', status: 'Rewriting…' });
    const reply = await this.deps.rewrite({ instruction, selection, app: label, style: s.style, instructions: this.deps.settings().voiceInstructions, onStatus: (status) => this.patch(s, { status }) });
    if (!this.live(s)) return;
    this.record({ mode: 'edit', app: label, title: target.title, raw: instruction, text: reply.text, durationMs: Date.now() - s.startedAt });
    if (reply.kind === 'answer') {
      this.patch(s, { phase: 'result', status: undefined, answer: reply.text, insertText: reply.text, answering: false });
      return;
    }
    this.patch(s, { status: 'Replacing…' });
    await this.insert(reply.text, s.style);
    this.done(s, reply.text, 'Replaced. Ctrl+Z undoes it.');
  }

  private async ask(s: Session, request: string, target: FocusedInfo, mode: 'ask' | 'computer'): Promise<void> {
    this.patch(s, { phase: 'working', mode, status: 'Looking at the screen…', transcript: request });
    const started = await this.deps.ask({ request, target, mode });
    // Cancelled while it was looking at the screen: the chat had already started, so stop it.
    if (!this.live(s)) return this.deps.stopMessage(started.messageId);
    this.asking = { session: s.id, mode, ...started, request, app: appLabel(target.process), title: target.title, startedAt: s.startedAt, saved: false };
    this.patch(s, { phase: 'result', status: mode === 'computer' ? 'Starting…' : 'Thinking…', answer: '', answering: true, conversationId: started.conversationId, messageId: started.messageId });
  }

  /** The Ask chat streams in: the answer, what the model is doing, and a step waiting for an OK. */
  onChatStream(event: ChatStreamEvent): void {
    const a = this.asking;
    const s = this.session;
    if (!a || !s || s.id !== a.session || event.messageId !== a.messageId || !this.live(s)) return;
    const finished = event.status === 'complete' || event.status === 'stopped' || event.status === 'error';
    const tools = (event.parts ?? []).filter((p): p is ToolPart => p.type === 'tool');
    const waiting = tools.find((p) => p.status === 'awaiting-approval' && p.approval);
    const running = [...tools].reverse().find((p) => p.status === 'running');
    const answer = withoutInsertTags(event.content);
    this.patch(s, {
      answer,
      insertText: extractInsert(event.content) ?? (finished && answer ? answer : undefined),
      answering: !finished,
      status: finished ? undefined : waiting ? 'Waiting for your OK' : running ? toolStatus(running.name) : event.statusMessage || (answer ? undefined : 'Thinking…'),
      approval: waiting?.approval ? { toolCallId: waiting.id, title: waiting.approval.title, detail: waiting.approval.preview?.slice(0, 400), canAllowAll: waiting.approval.kind !== 'action' } : undefined,
      error: event.status === 'error' ? event.error || 'The model stopped with an error.' : undefined,
    });
    if (finished && !a.saved) {
      a.saved = true;
      this.record({ mode: a.mode, app: a.app, title: a.title, raw: a.request, text: answer, conversationId: a.conversationId, durationMs: Date.now() - a.startedAt });
    }
    if (!finished) return;
    // Nothing left to read or insert: the bar must not sit there. A computer-use run often ends with only
    // tool calls ("Close Firefox") and no words; the answer, when there is one, stays a little while.
    if (event.status === 'error') this.fail(s, event.error || 'The model stopped with an error.');
    else if (!answer.trim() && !waiting) {
      this.patch(s, { phase: 'done', status: event.status === 'stopped' ? 'Stopped' : 'Done' });
      void this.deps.helper.armEscape(false).catch(() => undefined);
      this.hideLater(s, DONE_MS);
    } else if (a.mode === 'computer') this.hideLater(s, COMPUTER_ANSWER_MS);
  }

  /** Computer use took the screen (its own bar shows what it does) or gave it back. */
  onComputerState(state: ComputerState): void {
    const active = state.phase !== 'idle';
    if (active === this.computerActive) return;
    this.computerActive = active;
    if (active) this.deps.pill.hide();
    else if (this.session && this.state.phase !== 'idle') this.deps.pill.show(this.session.target?.rect);
  }

  // ---------- inserting ----------

  private async insert(text: string, style: AppStyle): Promise<void> {
    // The person may have clicked somewhere else meanwhile (hands-free); never into a password field.
    const now = await this.deps.helper.focused().catch(() => null);
    if (now?.element?.password) throw new Error('The cursor is in a password field now, so nothing was typed. The text is in Settings → Voice → History.');
    if (this.deps.settings().voiceInsertMethod === 'type') await this.deps.helper.type(text, style === 'chat');
    else await this.deps.helper.paste(text);
  }

  private record(item: Omit<VoiceHistoryItem, 'id' | 'createdAt'>): void {
    if (!this.deps.settings().voiceHistory) return;
    try {
      this.deps.history(item);
    } catch (err) {
      log.warn('could not save voice history', errorMessage(err));
    }
  }

  // ---------- endings ----------

  private live(s: Session): boolean {
    return this.session === s && !s.over;
  }

  private done(s: Session, text: string, status = 'Inserted'): void {
    this.patch(s, { phase: 'done', status, transcript: text });
    void this.deps.helper.armEscape(false).catch(() => undefined);
    this.hideLater(s, DONE_MS);
  }

  private fail(s: Session, message: string): void {
    if (!this.live(s)) return;
    if (s.showTimer) clearTimeout(s.showTimer);
    this.patch(s, { phase: 'error', error: message, status: undefined, answering: false });
    this.deps.pill.show(s.target?.rect);
    void this.deps.helper.armEscape(false).catch(() => undefined);
    this.hideLater(s, ERROR_MS);
  }

  /** Stop without a word: the recorder throws the audio away and the bar goes. */
  private cancel(s: Session): void {
    this.end(s);
  }

  /** Close the bar (an answer stays in its conversation). */
  /** Close the bar (Esc, ✕). Anything still answering or acting is stopped: closing means "stop". */
  close(): void {
    this.stopAnswer();
    if (this.session) this.end(this.session);
  }

  private stopAnswer(): void {
    if (this.asking && this.state.answering) this.deps.stopMessage(this.asking.messageId);
  }

  private end(s: Session, options: { keepPill?: boolean } = {}): void {
    s.over = true;
    if (s.showTimer) clearTimeout(s.showTimer);
    this.clearTimers();
    this.asking = null;
    if (this.session === s) {
      this.session = null;
      this.set({ phase: 'idle', session: s.id, mode: this.state.mode });
    }
    if (!options.keepPill) this.deps.pill.hide();
    void this.deps.helper.armEscape(false).catch(() => undefined);
  }

  private hideLater(s: Session, ms: number): void {
    if (this.hideTimer) clearTimeout(this.hideTimer);
    this.hideTimer = setTimeout(() => {
      this.hideTimer = null;
      const settled = this.state.phase === 'done' || this.state.phase === 'error' || (this.state.phase === 'result' && !this.state.answering && !this.state.approval);
      if (this.session === s && settled) this.end(s);
    }, ms);
  }

  private clearTimers(): void {
    if (this.hideTimer) clearTimeout(this.hideTimer);
    if (this.transcribeTimer) clearTimeout(this.transcribeTimer);
    this.hideTimer = null;
    this.transcribeTimer = null;
  }

  // ---------- state ----------

  private set(state: VoiceAnywhereState): void {
    this.state = state;
    this.deps.emit(state);
  }

  private patch(s: Session, patch: Partial<VoiceAnywhereState>): void {
    if (this.session !== s) return;
    this.set({ ...this.state, ...patch });
  }
}

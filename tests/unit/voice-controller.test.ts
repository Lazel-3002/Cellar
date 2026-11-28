import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatStreamEvent } from '../../src/shared/types/chat';
import type { AppSettings } from '../../src/shared/types/settings';
import type { VoiceAnywhereState } from '../../src/shared/types/voice';
import type { FocusedInfo, HotkeyEvent, SelectionInfo } from '../../src/main/computer/helper';
import { VoiceAnywhere, type VoiceDeps } from '../../src/main/voice/anywhere/controller';
import { allowPermission } from '../../src/main/system/permissions';

const NOTEPAD: FocusedInfo = { hwnd: 42, pid: 7, process: 'notepad', title: 'notes.txt', cellar: false, rect: { x: 0, y: 0, w: 800, h: 600 }, element: { name: 'Text editor', role: 'document', password: false } };

function settingsWith(patch: Partial<AppSettings> = {}): AppSettings {
  return {
    voiceAnywhere: true,
    voiceDictateKeys: 'Ctrl+Win',
    voiceAskKeys: 'Alt+Win',
    voiceComputerKeys: 'Ctrl+Alt+Win',
    voiceInstructions: '',
    voiceTapToLock: true,
    voiceInsertMethod: 'paste',
    voiceCleanup: 'rules',
    voiceCleanupModel: null,
    voiceCleanupOnCpu: true,
    voiceAppTone: true,
    voiceDictionary: [],
    voiceMicDeviceId: '',
    voiceSounds: false,
    voiceSpeakAnswers: false,
    voiceHistory: true,
    voiceIgnoreFullscreen: true,
    voiceLanguage: 'auto',
    voiceStreaming: true,
    ...patch,
  } as AppSettings;
}

function setup(options: { settings?: Partial<AppSettings>; focused?: FocusedInfo; selection?: SelectionInfo; notification?: number; computerBusy?: boolean } = {}) {
  const listeners: { hotkey?: (e: HotkeyEvent) => void; exit?: () => void } = {};
  let running = false;
  const states: VoiceAnywhereState[] = [];
  const app = settingsWith(options.settings);
  const helper = {
    watchKeys: vi.fn(async (hotkeys: unknown[]) => {
      running = true;
      return { watching: hotkeys.length > 0 };
    }),
    armEscape: vi.fn(async () => true),
    focused: vi.fn(async () => options.focused ?? NOTEPAD),
    notificationState: vi.fn(async () => options.notification ?? 5),
    paste: vi.fn(async () => ({ read: true, restored: true })),
    type: vi.fn(async () => true),
    keys: vi.fn(async () => true),
    selection: vi.fn(async (): Promise<SelectionInfo> => options.selection ?? { text: '', source: 'uia' }),
    running: vi.fn(() => running),
    kill: vi.fn(() => {
      running = false;
    }),
    on: vi.fn((event: 'hotkey' | 'exit', listener: never) => {
      listeners[event] = listener;
      return () => undefined;
    }),
  };
  const pill = { prepare: vi.fn(), show: vi.fn(), hide: vi.fn(), visible: vi.fn(() => false), destroy: vi.fn() };
  const deps: VoiceDeps = {
    helper: helper as unknown as VoiceDeps['helper'],
    pill,
    settings: () => app,
    emit: (state) => states.push(state),
    changed: vi.fn(),
    computerBusy: () => !!options.computerBusy,
    cleanup: vi.fn(async (raw: string) => ({ text: `clean: ${raw}` })),
    rewrite: vi.fn(async () => ({ kind: 'replace' as const, text: 'Dear team, the meeting moves to Friday.' })),
    ask: vi.fn(async () => ({ conversationId: 'c1', messageId: 'm1' })),
    history: vi.fn(),
    openConversation: vi.fn(),
    copy: vi.fn(),
    approve: vi.fn(),
    stopMessage: vi.fn(),
    stopWhisper: vi.fn(),
    whisperReady: async () => true,
    cleanupModel: async () => null,
    acceptInjected: false,
    platform: 'win32',
  };
  const voice = new VoiceAnywhere(deps);
  voice.install();
  const key = (phase: HotkeyEvent['phase'], t: number, name = 'dictate') => listeners.hotkey!({ phase, name, t });
  const state = () => voice.current();
  return { voice, deps, helper, pill, states, key, state, listeners, app };
}

describe('Voice anywhere controller', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('listens for the three combinations when turned on', async () => {
    const { helper } = setup();
    await vi.advanceTimersByTimeAsync(0);
    expect(helper.watchKeys).toHaveBeenCalledWith(
      [
        { name: 'dictate', keys: [[0xa2, 0xa3], [0x5b, 0x5c]] },
        { name: 'ask', keys: [[0xa4], [0x5b, 0x5c]] },
        { name: 'computer', keys: [[0xa2, 0xa3], [0xa4], [0x5b, 0x5c]] },
      ],
      false,
    );
  });

  it('dictates: hold, talk, let go → the cleaned text is pasted and remembered', async () => {
    const { key, state, voice, helper, pill, deps } = setup();
    await vi.advanceTimersByTimeAsync(0);
    key('down', 1000);
    expect(state().phase).toBe('listening');
    await vi.advanceTimersByTimeAsync(150);
    expect(pill.show).toHaveBeenCalled();
    expect(state().app).toBe('Notepad');
    key('up', 2500);
    expect(state().phase).toBe('transcribing');
    await voice.transcript(state().session, 'um so we meet tomorrow');
    expect(helper.paste).toHaveBeenCalledWith('So we meet tomorrow.');
    expect(deps.history).toHaveBeenCalledWith(expect.objectContaining({ mode: 'dictate', raw: 'um so we meet tomorrow', text: 'So we meet tomorrow.', app: 'Notepad' }));
    expect(state().phase).toBe('done');
    await vi.advanceTimersByTimeAsync(2000);
    expect(state().phase).toBe('idle');
    expect(pill.hide).toHaveBeenCalled();
  });

  it('uses the model clean-up when it is chosen, with the field and the instructions', async () => {
    const { key, state, voice, helper, deps } = setup({ settings: { voiceCleanup: 'ai', voiceInstructions: 'Press Enter after a web address.' } });
    key('down', 0);
    key('up', 900);
    await voice.transcript(state().session, 'hello there');
    expect(helper.paste).toHaveBeenCalledWith('clean: hello there');
    expect(deps.cleanup).toHaveBeenCalledWith('hello there', expect.objectContaining({ instructions: 'Press Enter after a web address.', field: 'Notepad, “notes.txt”, the document “Text editor”' }));
    expect(helper.keys).not.toHaveBeenCalled();
  });

  it('presses Enter after the text when the clean-up asks for it', async () => {
    const { key, state, voice, helper, deps } = setup({ settings: { voiceCleanup: 'ai' } });
    vi.mocked(deps.cleanup).mockResolvedValueOnce({ text: 'youtube.com', enter: true });
    key('down', 0);
    key('up', 900);
    await voice.transcript(state().session, 'youtube dot com');
    expect(helper.paste).toHaveBeenCalledWith('youtube.com');
    expect(helper.keys).toHaveBeenCalledWith([{ vk: 0x0d }]);
    expect(state()).toMatchObject({ phase: 'done', status: 'Inserted and pressed Enter' });
  });

  it('a quick tap keeps listening hands-free until the next tap', async () => {
    const { key, state } = setup();
    key('down', 0);
    key('up', 120);
    expect(state()).toMatchObject({ phase: 'listening', locked: true });
    key('down', 5000);
    expect(state().phase).toBe('transcribing');
    // The second tap's key-up changes nothing.
    key('up', 5100);
    expect(state().phase).toBe('transcribing');
  });

  it('a quick tap without hands-free is dropped', async () => {
    const { key, state, helper } = setup({ settings: { voiceTapToLock: false } });
    key('down', 0);
    key('up', 120);
    expect(state().phase).toBe('idle');
    expect(helper.paste).not.toHaveBeenCalled();
  });

  it('another key with the combination held is a Windows shortcut, not dictation', async () => {
    const { key, state, pill } = setup();
    key('down', 0);
    key('abort', 40);
    expect(state().phase).toBe('idle');
    await vi.advanceTimersByTimeAsync(200);
    expect(pill.show).not.toHaveBeenCalled();
  });

  it('a stray key later in a dictation keeps what was said', async () => {
    const { key, state } = setup();
    key('down', 0);
    key('abort', 4000);
    expect(state().phase).toBe('listening');
    key('up', 6000);
    expect(state().phase).toBe('transcribing');
  });

  it('Esc cancels a recording and a late transcript is ignored', async () => {
    const { key, state, voice, helper } = setup();
    key('down', 0);
    const session = state().session;
    key('escape', 500);
    expect(state().phase).toBe('idle');
    await voice.transcript(session, 'too late');
    expect(helper.paste).not.toHaveBeenCalled();
  });

  it('never types into a password field', async () => {
    const { key, state } = setup({ focused: { ...NOTEPAD, element: { name: 'Password', role: 'text field', password: true } } });
    key('down', 0);
    await vi.advanceTimersByTimeAsync(0);
    expect(state().phase).toBe('error');
    expect(state().error).toMatch(/password/);
  });

  it('stays out of full-screen games and of computer use', async () => {
    const game = setup({ notification: 3 });
    game.key('down', 0);
    await vi.advanceTimersByTimeAsync(0);
    expect(game.state().phase).toBe('idle');

    const busy = setup({ computerBusy: true });
    busy.key('down', 0);
    expect(busy.state().phase).toBe('idle');
  });

  it('adding Alt while dictating turns it into computer use', async () => {
    const { key, state, voice, deps } = setup();
    key('down', 0);
    key('upgrade', 200, 'computer');
    expect(state().mode).toBe('computer');
    key('up', 1500, 'computer');
    await voice.transcript(state().session, 'open youtube in firefox');
    expect(deps.ask).toHaveBeenCalledWith({ request: 'open youtube in firefox', target: NOTEPAD, mode: 'computer' });
    expect(state()).toMatchObject({ phase: 'result', mode: 'computer', answering: true, status: 'Starting…' });
  });

  it('Ask with text selected rewrites the selection', async () => {
    const { key, state, voice, helper, deps } = setup({ selection: { text: 'meeting moved to fri', source: 'uia' } });
    key('down', 0, 'ask');
    key('up', 1500, 'ask');
    await voice.transcript(state().session, 'make it formal');
    expect(deps.rewrite).toHaveBeenCalledWith(expect.objectContaining({ instruction: 'make it formal', selection: 'meeting moved to fri', app: 'Notepad' }));
    expect(helper.paste).toHaveBeenCalledWith('Dear team, the meeting moves to Friday.');
    expect(state()).toMatchObject({ phase: 'done', mode: 'edit' });
  });

  it('a question about the selection is answered, not pasted', async () => {
    const { key, state, voice, helper, deps } = setup({ selection: { text: 'due EOW', source: 'uia' } });
    vi.mocked(deps.rewrite).mockResolvedValueOnce({ kind: 'answer', text: 'It means by the end of the week.' });
    key('down', 0, 'ask');
    key('up', 1200, 'ask');
    await voice.transcript(state().session, 'what does this mean');
    expect(helper.paste).not.toHaveBeenCalled();
    expect(state()).toMatchObject({ phase: 'result', answer: 'It means by the end of the week.' });
  });

  it('never presses Ctrl+C in a terminal to find the selection', async () => {
    const { key, state, voice, helper } = setup({ focused: { ...NOTEPAD, process: 'WindowsTerminal', title: 'pwsh' } });
    key('down', 0, 'ask');
    key('up', 1200, 'ask');
    await voice.transcript(state().session, 'what is this error');
    expect(helper.selection).toHaveBeenCalledWith(false);
  });

  it('asks with nothing selected, follows the answer and inserts the draft', async () => {
    const { key, state, voice, helper, deps } = setup();
    key('down', 0, 'ask');
    key('up', 1200, 'ask');
    await voice.transcript(state().session, 'reply that I will be there at five');
    expect(deps.ask).toHaveBeenCalledWith({ request: 'reply that I will be there at five', target: NOTEPAD, mode: 'ask' });
    expect(state()).toMatchObject({ phase: 'result', mode: 'ask', answering: true, conversationId: 'c1' });

    const stream = (patch: Partial<ChatStreamEvent>): ChatStreamEvent => ({ conversationId: 'c1', messageId: 'm1', content: '', reasoning: '', status: 'streaming', ...patch });
    voice.onChatStream(stream({ content: 'Here is a reply:', parts: [{ type: 'tool', id: 't1', round: 0, name: 'web_search', argsText: '', status: 'running' }] }));
    expect(state().status).toBe('Searching the web…');
    voice.onChatStream(stream({ content: 'Here is a reply: <insert>Thanks, I will be there at 5.</insert>', status: 'complete' }));
    expect(state()).toMatchObject({ answering: false, insertText: 'Thanks, I will be there at 5.', answer: 'Here is a reply: Thanks, I will be there at 5.' });
    expect(deps.history).toHaveBeenCalledTimes(1);

    await voice.action('insert');
    expect(helper.paste).toHaveBeenCalledWith('Thanks, I will be there at 5.');
    expect(state().phase).toBe('idle');
  });

  it('a computer-use run that ends without words does not leave the bar up', async () => {
    const { key, state, voice, deps } = setup();
    key('down', 0, 'computer');
    key('up', 1500, 'computer');
    await voice.transcript(state().session, 'close firefox');
    voice.onChatStream({ conversationId: 'c1', messageId: 'm1', content: '', reasoning: '', status: 'complete' });
    expect(state()).toMatchObject({ phase: 'done', status: 'Done' });
    await vi.advanceTimersByTimeAsync(2000);
    expect(state().phase).toBe('idle');
    expect(deps.pill.hide).toHaveBeenCalled();
  });

  it('what a finished computer-use run said goes after a while, a failed one shows its error', async () => {
    const said = setup();
    said.key('down', 0, 'computer');
    said.key('up', 1500, 'computer');
    await said.voice.transcript(said.state().session, 'close firefox');
    said.voice.onChatStream({ conversationId: 'c1', messageId: 'm1', content: 'Firefox is closed.', reasoning: '', status: 'complete' });
    expect(said.state()).toMatchObject({ phase: 'result', answer: 'Firefox is closed.' });
    await vi.advanceTimersByTimeAsync(11_000);
    expect(said.state().phase).toBe('idle');

    const failed = setup();
    failed.key('down', 0, 'computer');
    failed.key('up', 1500, 'computer');
    await failed.voice.transcript(failed.state().session, 'close firefox');
    failed.voice.onChatStream({ conversationId: 'c1', messageId: 'm1', content: '', reasoning: '', status: 'error', error: 'The model stopped.' });
    expect(failed.state()).toMatchObject({ phase: 'error', error: 'The model stopped.' });
    await vi.advanceTimersByTimeAsync(5000);
    expect(failed.state().phase).toBe('idle');
  });

  it('shows a step waiting for approval and passes the decision on', async () => {
    const { key, state, voice, deps } = setup();
    key('down', 0, 'ask');
    key('up', 1200, 'ask');
    await voice.transcript(state().session, 'send it');
    voice.onChatStream({
      conversationId: 'c1',
      messageId: 'm1',
      content: '',
      reasoning: '',
      status: 'streaming',
      parts: [{ type: 'tool', id: 't9', round: 0, name: 'computer_click', argsText: '', status: 'awaiting-approval', approval: { kind: 'computer', title: 'Click “Send”' } }],
    });
    expect(state().approval).toMatchObject({ toolCallId: 't9', title: 'Click “Send”' });
    voice.approve('allow');
    expect(deps.approve).toHaveBeenCalledWith('m1', 't9', 'allow');
  });

  it('Esc on an answer still coming stops it, and Open in Cellar lets it carry on', async () => {
    const asked = setup();
    asked.key('down', 0, 'ask');
    asked.key('up', 1200, 'ask');
    await asked.voice.transcript(asked.state().session, 'open youtube');
    expect(asked.state()).toMatchObject({ phase: 'result', answering: true });
    asked.key('escape', 3000, '');
    expect(asked.deps.stopMessage).toHaveBeenCalledWith('m1');
    expect(asked.state().phase).toBe('idle');

    const opened = setup();
    opened.key('down', 0, 'ask');
    opened.key('up', 1200, 'ask');
    await opened.voice.transcript(opened.state().session, 'what is this');
    await opened.voice.action('open');
    expect(opened.deps.openConversation).toHaveBeenCalledWith('c1');
    expect(opened.deps.stopMessage).not.toHaveBeenCalled();
  });

  it('a request cancelled while it looks at the screen stops the chat it had started', async () => {
    const { key, state, voice, deps } = setup();
    let release!: (v: { conversationId: string; messageId: string }) => void;
    vi.mocked(deps.ask).mockReturnValueOnce(new Promise((r) => (release = r)));
    key('down', 0, 'computer');
    key('up', 1200, 'computer');
    const done = voice.transcript(state().session, 'open youtube in firefox');
    await vi.advanceTimersByTimeAsync(0);
    expect(state()).toMatchObject({ phase: 'working', status: 'Looking at the screen…' });
    key('escape', 1500, '');
    expect(state().phase).toBe('idle');
    release({ conversationId: 'c1', messageId: 'm7' });
    await done;
    expect(deps.stopMessage).toHaveBeenCalledWith('m7');
  });

  it('a new request stops the one still answering', async () => {
    const { key, state, voice, deps } = setup();
    key('down', 0, 'computer');
    key('up', 1200, 'computer');
    await voice.transcript(state().session, 'open youtube');
    key('down', 5000, 'ask');
    expect(deps.stopMessage).toHaveBeenCalledWith('m1');
    expect(state().phase).toBe('listening');
  });

  it('stops listening when turned off', async () => {
    const { voice, helper, app, pill } = setup();
    await vi.advanceTimersByTimeAsync(0);
    app.voiceAnywhere = false;
    await voice.sync();
    expect(helper.watchKeys).toHaveBeenLastCalledWith([]);
    expect(helper.kill).toHaveBeenCalled();
    expect(pill.destroy).toHaveBeenCalled();
  });

  it('listens again after the helper process goes away', async () => {
    const { helper, listeners } = setup();
    await vi.advanceTimersByTimeAsync(0);
    expect(helper.watchKeys).toHaveBeenCalledTimes(1);
    listeners.exit!();
    await vi.advanceTimersByTimeAsync(1500);
    expect(helper.watchKeys).toHaveBeenCalledTimes(2);
  });
});

describe('permission policy', () => {
  const isApp = (url: string) => url.startsWith('file://') || url.startsWith('http://localhost:5173');
  it('gives Cellar its microphone but nothing to browser tabs or frames', () => {
    expect(allowPermission({ untrusted: false, permission: 'media', requestingUrl: 'file:///app/index.html#/voice', mediaTypes: ['audio'], isApp })).toBe(true);
    expect(allowPermission({ untrusted: false, permission: 'clipboard-sanitized-write', requestingUrl: 'file:///app/index.html', isApp })).toBe(true);
    expect(allowPermission({ untrusted: false, permission: 'media', requestingUrl: 'file:///app/index.html', mediaTypes: ['audio', 'video'], isApp })).toBe(false);
    expect(allowPermission({ untrusted: true, permission: 'media', requestingUrl: 'file:///app/index.html', mediaTypes: ['audio'], isApp })).toBe(false);
    expect(allowPermission({ untrusted: false, permission: 'media', requestingUrl: 'https://example.com', mediaTypes: ['audio'], isApp })).toBe(false);
    expect(allowPermission({ untrusted: false, permission: 'notifications', requestingUrl: 'cellar-artifact://a/index.html', isApp })).toBe(false);
  });
});

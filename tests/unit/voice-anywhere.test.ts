import { describe, expect, it } from 'vitest';
import {
  acceptCleanup,
  appLabel,
  appStyle,
  dictionaryPrompt,
  extractInsert,
  lightCleanup,
  parseDictionary,
  parseEditReply,
  parseHoldKeys,
  sameHoldKeys,
  selectionByCopyAllowed,
  stripModelWrapping,
  takeEnter,
  fromVoiceTurn,
  isVoiceTurn,
  voiceSection,
} from '../../src/shared/voice-anywhere';

describe('hold-to-talk keys', () => {
  it('parses the defaults into left/right slots', () => {
    expect(parseHoldKeys('Ctrl+Win')).toEqual({ label: 'Ctrl+Win', slots: [[0xa2, 0xa3], [0x5b, 0x5c]] });
    expect(parseHoldKeys('ctrl + win + alt').slots).toEqual([[0xa2, 0xa3], [0x5b, 0x5c], [0xa4]]);
    expect(parseHoldKeys('Right Ctrl').label).toBe('Right Ctrl');
    expect(parseHoldKeys('Alt+Win').slots).toEqual([[0xa4], [0x5b, 0x5c]]);
    expect(parseHoldKeys('Ctrl+Alt+Win').label).toBe('Ctrl+Alt+Win');
    expect(parseHoldKeys('F13').slots).toEqual([[0x7c]]);
  });

  it('refuses keys that type or are held for other things', () => {
    expect(() => parseHoldKeys('Right Alt+Win')).toThrow(/AltGr/);
    expect(() => parseHoldKeys('Ctrl')).toThrow(/on its own/);
    expect(() => parseHoldKeys('Ctrl+K')).toThrow(/cannot be held/);
    expect(() => parseHoldKeys('F5')).toThrow(/cannot be held/);
    expect(() => parseHoldKeys('Ctrl+Control')).toThrow(/twice/);
    expect(() => parseHoldKeys('')).toThrow();
  });

  it('compares combinations in any order', () => {
    expect(sameHoldKeys(parseHoldKeys('Win+Ctrl'), parseHoldKeys('Ctrl+Win'))).toBe(true);
    expect(sameHoldKeys(parseHoldKeys('Ctrl+Win'), parseHoldKeys('Ctrl+Win+Alt'))).toBe(false);
  });
});

describe('app style', () => {
  it('knows apps by process and browser pages by title', () => {
    expect(appStyle('slack.exe', 'general')).toBe('chat');
    expect(appStyle('olk', 'Inbox')).toBe('email');
    expect(appStyle('WindowsTerminal', 'pwsh')).toBe('terminal');
    expect(appStyle('Code', 'app.ts')).toBe('code');
    expect(appStyle('WINWORD', 'Report')).toBe('document');
    expect(appStyle('chrome', 'Inbox (3) - me@gmail.com - Gmail')).toBe('email');
    expect(appStyle('firefox', 'WhatsApp')).toBe('chat');
    expect(appStyle('notepad', 'Untitled')).toBe('neutral');
  });

  it('never uses Ctrl+C in terminals or code editors', () => {
    expect(selectionByCopyAllowed('terminal')).toBe(false);
    expect(selectionByCopyAllowed('code')).toBe(false);
    expect(selectionByCopyAllowed('email')).toBe(true);
  });

  it('gives friendly names', () => {
    expect(appLabel('olk.exe')).toBe('Outlook');
    expect(appLabel('slack')).toBe('Slack');
  });
});

describe('light clean-up', () => {
  it('drops filler sounds in English and Turkish', () => {
    expect(lightCleanup('um so uh we should meet tomorrow')).toBe('So we should meet tomorrow.');
    expect(lightCleanup('ııı yarın sabah gelirim', 'neutral', 'tr')).toBe('Yarın sabah gelirim.');
    expect(lightCleanup('Hmm, okay , that works')).toBe('Okay, that works.');
  });

  it('keeps doubled words and plain sounds that mean something', () => {
    expect(lightCleanup('yavaş yavaş gidelim', 'neutral', 'tr')).toBe('Yavaş yavaş gidelim.');
    expect(lightCleanup('mhm sounds good to me')).toBe('Mhm sounds good to me.');
  });

  it('reads casually in chat and word for word in code', () => {
    expect(lightCleanup('see you at five.', 'chat')).toBe('See you at five');
    expect(lightCleanup('First this. Then that.', 'chat')).toBe('First this. Then that.');
    expect(lightCleanup('rename the variable count', 'code')).toBe('Rename the variable count');
  });
});

describe('model replies', () => {
  it('strips thinking, fences and preambles', () => {
    expect(stripModelWrapping('<think>hmm</think>Here is the cleaned text: Meet at four.')).toBe('Meet at four.');
    expect(stripModelWrapping('```\nHello there\n```')).toBe('Hello there');
    expect(stripModelWrapping('"Quoted reply"')).toBe('Quoted reply');
  });

  it('accepts a correction but not an answer or a different text', () => {
    expect(acceptCleanup("let's meet at three no wait scratch that four o'clock", "Let's meet at four o'clock.")).toBe(true);
    expect(acceptCleanup('what is the capital of France', 'Sure! The capital of France is Paris.')).toBe(false);
    expect(acceptCleanup('send the report today please', '')).toBe(false);
    expect(acceptCleanup('a short note to self about the meeting', 'x'.repeat(200))).toBe(false);
  });

  it('tells a rewrite from an answer', () => {
    expect(parseEditReply('Dear team, the meeting moves to Friday.', 'meeting moved to fri')).toEqual({ kind: 'replace', text: 'Dear team, the meeting moves to Friday.' });
    expect(parseEditReply('ANSWER: It means the deadline is Friday.', 'due EOW')).toEqual({ kind: 'answer', text: 'It means the deadline is Friday.' });
    // A selection that is itself quoted keeps its quotes.
    expect(parseEditReply('"Hello"', '"hi"').text).toBe('"Hello"');
  });

  it('takes an Enter request off the end of a clean-up', () => {
    expect(takeEnter('youtube.com<enter>')).toEqual({ text: 'youtube.com', enter: true });
    expect(takeEnter('lofi hip hop < Enter />')).toEqual({ text: 'lofi hip hop', enter: true });
    expect(takeEnter('Press <enter> to start.')).toEqual({ text: 'Press <enter> to start.', enter: false });
    expect(acceptCleanup('press enter to start the game now please', 'Press <enter> to start the game now, please.')).toBe(false);
  });

  it('finds the text to insert, even before the closing tag arrives', () => {
    expect(extractInsert('Here you go:\n<insert>Thanks, I will be there at 5.</insert>')).toBe('Thanks, I will be there at 5.');
    expect(extractInsert('<insert>Still writ')).toBe('Still writ');
    expect(extractInsert('No draft here.')).toBeNull();
  });
});

describe('dictionary and the voice note', () => {
  it('parses words once and keeps the whisper prompt short', () => {
    expect(parseDictionary('Cellar\nQwen, qwen; llama.cpp')).toEqual(['Cellar', 'Qwen', 'llama.cpp']);
    expect(dictionaryPrompt(['Cellar', 'Qwen'])).toBe('Cellar, Qwen.');
    expect(dictionaryPrompt([])).toBe('');
    expect(dictionaryPrompt(Array.from({ length: 100 }, (_, i) => `word${i}`)).length).toBeLessThanOrEqual(221);
  });

  it('asks for brevity and <insert> only on the spoken turn', () => {
    const voice = { app: 'Outlook', title: 'RE: Friday', pointer: 'button “Send”' };
    const first = voiceSection(voice, true)[0];
    expect(first).toContain('Outlook — “RE: Friday”');
    expect(first).toContain('<insert>');
    expect(voiceSection(voice, false)[0]).not.toContain('<insert>');
    expect(voiceSection(undefined, true)).toEqual([]);
  });

  it('shows the model only the latest spoken request of the shared voice chat', () => {
    const messages = [{ id: 'u1' }, { id: 'a1' }, { id: 'u2' }, { id: 'a2' }, { id: 'u3' }];
    expect(fromVoiceTurn(messages, { app: 'Firefox', title: '', messageId: 'u2' }).map((m) => m.id)).toEqual(['u2', 'a2', 'u3']);
    expect(fromVoiceTurn(messages, { app: 'Firefox', title: '' })).toHaveLength(5);
    expect(fromVoiceTurn(messages, undefined)).toHaveLength(5);
    expect(isVoiceTurn({ app: 'Firefox', title: '', messageId: 'u2' }, 'u2', 2)).toBe(true);
    expect(isVoiceTurn({ app: 'Firefox', title: '', messageId: 'u2' }, 'u3', 3)).toBe(false);
    expect(isVoiceTurn({ app: 'Firefox', title: '' }, 'u1', 1)).toBe(true);
    expect(isVoiceTurn(undefined, 'u1', 1)).toBe(false);
  });

  it('tells the model to do it on the computer, and passes the person\'s instructions on', () => {
    const section = voiceSection({ app: 'Firefox', title: 'YouTube', mode: 'computer' }, true, 'Press Enter after a web address.')[0];
    expect(section).toContain('computer tools');
    expect(section).not.toContain('<insert>');
    expect(section).toContain('Press Enter after a web address.');
  });
});

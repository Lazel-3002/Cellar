/**
 * Voice anywhere, the parts that are plain logic: which keys start it, what kind of app the words go
 * to, a clean-up that needs no model, reading what a model sent back, and the note an Ask request
 * gives the model. The helper (keys, paste, selection), the controller and the bar do the rest.
 */
import type { VoiceTurnContext } from './types/voice';

/** A press shorter than this is a tap: with tap-to-lock on, recording goes on hands-free. */
export const TAP_MS = 300;

/** QUERY_USER_NOTIFICATION_STATE values that mean a full-screen app, game or presentation is in front. */
export const FULLSCREEN_STATES: ReadonlySet<number> = new Set([2, 3, 4]);

export const DEFAULT_DICTATE_KEYS = 'Ctrl+Win';
export const DEFAULT_ASK_KEYS = 'Alt+Win';
export const DEFAULT_COMPUTER_KEYS = 'Ctrl+Alt+Win';

// ---------- keys ----------

/** A combo for the keyboard hook: every slot must be held, and any one of a slot's virtual-key codes counts. */
export interface HoldKeys {
  label: string;
  slots: number[][];
}

interface KeyName {
  vks: number[];
  label: string;
  /** Can be the only key of a combo (nobody holds it for anything else). */
  alone?: boolean;
}

const CTRL: KeyName = { vks: [0xa2, 0xa3], label: 'Ctrl' };
const WIN: KeyName = { vks: [0x5b, 0x5c], label: 'Win' };
// Left Alt only: Right Alt is AltGr on Turkish and most European layouts.
const ALT: KeyName = { vks: [0xa4], label: 'Alt' };
const SHIFT: KeyName = { vks: [0xa0, 0xa1], label: 'Shift' };

const KEY_NAMES: Record<string, KeyName> = {
  ctrl: CTRL,
  control: CTRL,
  ctl: CTRL,
  leftctrl: { vks: [0xa2], label: 'Left Ctrl' },
  lctrl: { vks: [0xa2], label: 'Left Ctrl' },
  rightctrl: { vks: [0xa3], label: 'Right Ctrl', alone: true },
  rctrl: { vks: [0xa3], label: 'Right Ctrl', alone: true },
  win: WIN,
  windows: WIN,
  super: WIN,
  meta: WIN,
  alt: ALT,
  leftalt: ALT,
  lalt: ALT,
  shift: SHIFT,
  leftshift: { vks: [0xa0], label: 'Left Shift' },
  lshift: { vks: [0xa0], label: 'Left Shift' },
  rightshift: { vks: [0xa1], label: 'Right Shift' },
  rshift: { vks: [0xa1], label: 'Right Shift' },
  pause: { vks: [0x13], label: 'Pause', alone: true },
  scrolllock: { vks: [0x91], label: 'Scroll Lock', alone: true },
};

/**
 * "Ctrl+Win", "Right Ctrl", "Ctrl+Win+Alt", "F13" → the keys to hold. Letters, F1–F12 and Right Alt
 * are refused (they type or do something in the app underneath), and so is a single key someone
 * holds all the time for other things (Ctrl alone, Shift alone…).
 */
export function parseHoldKeys(text: string): HoldKeys {
  const parts = text
    .split('+')
    .map((p) => p.trim())
    .filter(Boolean);
  if (!parts.length) throw new Error('Choose the keys to hold, for example Ctrl+Win.');
  const names: KeyName[] = [];
  for (const part of parts) {
    const key = part.toLowerCase().replace(/[\s_-]+/g, '');
    if (/^(?:r|right)alt$|^altgr$/.test(key)) {
      throw new Error('Right Alt is AltGr on many keyboards (it types @, € and other characters), so it cannot start Voice anywhere. Use Left Alt or another key.');
    }
    const f = /^f(1[3-9]|2[0-4])$/.exec(key);
    const name = f ? { vks: [0x7c + Number(f[1]) - 13], label: `F${f[1]}`, alone: true } : KEY_NAMES[key];
    if (!name) throw new Error(`"${part}" cannot be held for Voice anywhere. Use Ctrl, Win, Alt, Shift (left or right), Right Ctrl, Pause, Scroll Lock or F13–F24.`);
    if (names.some((n) => n.vks.some((vk) => name.vks.includes(vk)))) throw new Error(`"${part}" is in the combination twice.`);
    names.push(name);
  }
  if (names.length === 1 && !names[0].alone) {
    throw new Error(`${names[0].label} on its own is pressed all the time. Hold two keys (like Ctrl+Win) or one spare key (Right Ctrl, Pause, Scroll Lock, F13–F24).`);
  }
  return { label: names.map((n) => n.label).join('+'), slots: names.map((n) => n.vks) };
}

/** Both combinations are the same keys (in any order). */
export function sameHoldKeys(a: HoldKeys, b: HoldKeys): boolean {
  const key = (k: HoldKeys) =>
    k.slots
      .map((s) => [...s].sort((x, y) => x - y).join(','))
      .sort()
      .join('|');
  return key(a) === key(b);
}

// ---------- apps ----------

/** How words should read in the app they go to. */
export type AppStyle = 'chat' | 'email' | 'code' | 'terminal' | 'document' | 'neutral';

const BY_PROCESS: Array<[RegExp, AppStyle]> = [
  [/^(?:slack|discord|teams|ms-teams|whatsapp|telegram|signal|messenger|skype|element|zoom|viber|line|wechat|beeper)$/i, 'chat'],
  [/^(?:outlook|olk|hxoutlook|thunderbird|mailspring|mailbird|emclient|betterbird)$/i, 'email'],
  [/^(?:windowsterminal|openconsole|conhost|cmd|powershell|powershell_ise|pwsh|wezterm-gui|alacritty|mintty|putty|kitty|tabby|hyper|wsl|bash|warp|wt)$/i, 'terminal'],
  [/^(?:code|code - insiders|codium|cursor|windsurf|devenv|idea64|pycharm64|webstorm64|clion64|rider64|goland64|phpstorm64|rustrover64|datagrip64|studio64|sublime_text|notepad\+\+|zed|fleet|nvim-qt|neovide|gvim|emacs)$/i, 'code'],
  [/^(?:winword|wordpad|notion|obsidian|onenote|onenotem|soffice|swriter|typora|logseq|evernote|scrivener|joplin|craft|bear)$/i, 'document'],
];

const BROWSERS = /^(?:chrome|msedge|firefox|brave|opera|opera_gx|vivaldi|arc|zen|librewolf|chromium|thorium|floorp|waterfox|iexplore)$/i;

/** In a browser the tab title says what the page is. */
const BY_TITLE: Array<[RegExp, AppStyle]> = [
  [/\b(?:slack|discord|whatsapp|telegram|messenger|microsoft teams|google chat|signal|instagram|twitter|x\.com)\b/i, 'chat'],
  [/\b(?:chatgpt|claude|gemini|copilot|perplexity|deepseek|grok|mistral)\b/i, 'chat'],
  [/\b(?:gmail|outlook|yahoo mail|proton ?mail|tuta(?:nota)?|zoho mail|e-?posta|inbox)\b/i, 'email'],
  [/\b(?:google docs|google belgeler|notion|confluence|dropbox paper|quip|coda|microsoft word|word online)\b/i, 'document'],
];

/** The kind of app from its process name and window title. Anything unknown is "neutral". */
export function appStyle(processName: string, title: string): AppStyle {
  const name = processName.replace(/\.exe$/i, '').trim();
  for (const [pattern, style] of BY_PROCESS) if (pattern.test(name)) return style;
  if (BROWSERS.test(name) || /electron/i.test(name)) for (const [pattern, style] of BY_TITLE) if (pattern.test(title)) return style;
  return 'neutral';
}

const FRIENDLY: Record<string, string> = {
  chrome: 'Chrome',
  msedge: 'Edge',
  firefox: 'Firefox',
  brave: 'Brave',
  opera: 'Opera',
  code: 'VS Code',
  winword: 'Word',
  excel: 'Excel',
  powerpnt: 'PowerPoint',
  olk: 'Outlook',
  outlook: 'Outlook',
  hxoutlook: 'Mail',
  'ms-teams': 'Teams',
  teams: 'Teams',
  windowsterminal: 'Terminal',
  explorer: 'File Explorer',
  notepad: 'Notepad',
  devenv: 'Visual Studio',
  whatsapp: 'WhatsApp',
  onenote: 'OneNote',
  soffice: 'LibreOffice',
  cellar: 'Cellar',
  electron: 'Cellar',
};

/** "olk" → "Outlook", "chrome" → "Chrome", "slack" → "Slack". */
export function appLabel(processName: string): string {
  const name = processName.replace(/\.exe$/i, '').trim();
  if (!name) return 'this app';
  return FRIENDLY[name.toLowerCase()] ?? name.charAt(0).toUpperCase() + name.slice(1);
}

/**
 * Whether Ctrl+C may be used to read the selection when UI Automation cannot. Never in terminals —
 * there Ctrl+C stops the running program — and not in code editors, where it copies the whole line
 * when nothing is selected (and the focus may be in a built-in terminal).
 */
export function selectionByCopyAllowed(style: AppStyle): boolean {
  return style !== 'terminal' && style !== 'code';
}

// ---------- clean-up without a model ----------

/** Sounds people make while thinking that are never words (English and Turkish). "mhm" stays: it means yes. */
const FILLER = /(^|[\s,;:.!?(])(?:u+h+m*|u+m+|e+r+m+|h+m+|m{3,}|ı{2,}m*|ı+m+|e{3,}|a{3,}h*|ö{2,}|h[ıi]+m+)(?=$|[\s,;:.!?)])/giu;

/**
 * Tidies whisper's text without a model: drops filler sounds, fixes the spacing around punctuation,
 * starts with a capital, and ends a sentence with a full stop — except in chat apps, where a single
 * sentence reads friendlier without one. Repeated words are kept: Turkish doubles words on purpose
 * ("yavaş yavaş").
 */
export function lightCleanup(text: string, style: AppStyle = 'neutral', language = 'auto'): string {
  let t = text.replace(/\s+/g, ' ').trim();
  for (let i = 0; i < 3; i++) t = t.replace(FILLER, '$1');
  t = t
    .replace(/\s+([,;:.!?])/g, '$1')
    .replace(/([,;:])(?:\s*[,;:])+/g, '$1')
    .replace(/[,;:]\s*([.!?])/g, '$1')
    .replace(/^[\s,;:.]+/, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
  if (!t) return '';
  const first = t.charAt(0);
  const upper = language === 'tr' ? first.toLocaleUpperCase('tr') : first.toUpperCase();
  t = upper + t.slice(1);
  if (style === 'code' || style === 'terminal') return t;
  const sentences = t.split(/(?<=[.!?])\s+/).filter(Boolean).length;
  if (style === 'chat') return sentences <= 1 ? t.replace(/(?<![.])\.$/, '') : t;
  if (/[\p{L}\p{N})"'”’]$/u.test(t) && t.split(' ').length >= 3) t += '.';
  return t;
}

// ---------- model replies ----------

/** Drops thinking, a code fence, a "Here is the text:" preamble and — when asked — quotes around the whole reply. */
export function stripModelWrapping(text: string, options: { quotes?: boolean } = {}): string {
  let t = text.replace(/<think>[\s\S]*?<\/think>/gi, '').replace(/^[\s\S]*<\/think>/i, '');
  t = t.trim();
  const fence = /^```[\w-]*\n([\s\S]*?)\n?```$/.exec(t);
  if (fence) t = fence[1].trim();
  t = t.replace(/^(?:(?:sure|okay|ok|certainly|tamam)[,!.]?\s+)?(?:here(?:'s| is)(?: the)?[^:\n]{0,50}:|(?:cleaned|corrected|edited|rewritten|revised)(?: up)?(?: text| version)?:|işte[^:\n]{0,50}:|(?:düzeltilmiş|temizlenmiş)(?: metin| hali)?:)\s*/i, '');
  if (options.quotes !== false) {
    const quoted = /^(["“«'])([\s\S]*)(["”»'])$/.exec(t);
    if (quoted && !quoted[2].includes(quoted[1] === '“' ? '”' : quoted[3])) t = quoted[2].trim();
  }
  return t.trim();
}

const ANSWERING = /^(?:sure|okay|ok|certainly|of course|i (?:can|cannot|can't)|as an ai|tamam|elbette|tabii|maalesef)\b/i;

/**
 * Whether a model's clean-up can replace what whisper heard: not empty, not an answer to it, not a
 * different length altogether (a correction like "three, no wait, four" may well halve it).
 */
export function acceptCleanup(raw: string, out: string): boolean {
  const r = raw.trim();
  const o = out.trim();
  if (!o) return false;
  if (/```|<\/?think>|<insert>|<\s*enter\s*\/?>/i.test(o)) return false;
  if (ANSWERING.test(o) && !ANSWERING.test(r)) return false;
  const ratio = o.length / Math.max(1, r.length);
  if (r.length >= 24) return ratio >= 0.3 && ratio <= 1.8;
  return o.length <= r.length + 40;
}

/** Edit: the rewritten selection, or an answer when the instruction was a question about it. */
export function parseEditReply(reply: string, selection: string): { kind: 'replace' | 'answer'; text: string } {
  const quotedSelection = /^\s*["“«']/.test(selection);
  const t = stripModelWrapping(reply, { quotes: !quotedSelection });
  const answer = /^\s*(?:ANSWER|CEVAP|YANIT)\s*:\s*/i.exec(t);
  if (answer) return { kind: 'answer', text: t.slice(answer[0].length).trim() };
  return { kind: 'replace', text: t };
}

/**
 * A clean-up that ends with `<enter>` asks for Enter to be pressed after the text goes in (the person's
 * instructions said so, e.g. after a web address, or they said "press Enter").
 */
export function takeEnter(text: string): { text: string; enter: boolean } {
  const m = /\s*<\s*enter\s*\/?>\s*$/i.exec(text);
  return m ? { text: text.slice(0, m.index).trim(), enter: true } : { text, enter: false };
}

/** The text an Ask answer wants inserted where the person was typing, if it marked any. */
export function extractInsert(text: string): string | null {
  const m = /<insert>\s*([\s\S]*?)\s*(?:<\/insert>|$)/i.exec(text);
  const inner = m?.[1].trim();
  return inner ? inner : null;
}

/** An answer as the bar shows it: the insert markers taken out, their text kept. */
export function withoutInsertTags(text: string): string {
  return text.replace(/<\/?insert>/gi, '').trim();
}

// ---------- dictionary ----------

/** One word or name per line (commas work too), each once. */
export function parseDictionary(text: string): string[] {
  const seen = new Set<string>();
  const words: string[] = [];
  for (const raw of text.split(/[\n,;]+/)) {
    const w = raw.trim().slice(0, 60);
    if (!w || seen.has(w.toLowerCase())) continue;
    seen.add(w.toLowerCase());
    words.push(w);
  }
  return words.slice(0, 200);
}

/** whisper's initial prompt: the words spelled as they should come out, which biases it towards them. */
export function dictionaryPrompt(words: string[]): string {
  let out = '';
  for (const w of words) {
    const next = out ? `${out}, ${w}` : w;
    if (next.length > 220) break;
    out = next;
  }
  return out ? `${out}.` : '';
}

// ---------- the shared Voice anywhere chat ----------

/**
 * Every Ask and computer-use request goes into one "Voice anywhere" chat, so they do not fill the chat
 * list. The model only sees the latest spoken request onward (and what was typed after it in Cellar),
 * never the requests before it: each stays as quick as in a fresh chat.
 */
export function fromVoiceTurn<T extends { id: string }>(messages: T[], voice: VoiceTurnContext | undefined): T[] {
  if (!voice?.messageId) return messages;
  const at = messages.findIndex((m) => m.id === voice.messageId);
  return at > 0 ? messages.slice(at) : messages;
}

/** The turn being answered is the spoken one (not something typed after it in Cellar). Chats from before the shared chat count their first turn. */
export function isVoiceTurn(voice: VoiceTurnContext | undefined, userMessageId: string | null | undefined, userTurns: number): boolean {
  if (!voice) return false;
  return voice.messageId ? voice.messageId === userMessageId : userTurns <= 1;
}

// ---------- the note an Ask request gives the model ----------

/**
 * Where a spoken request came from and how to answer it, with the person's own instructions for Voice
 * anywhere. The "answer briefly" part only applies to the turn that was spoken: continued in Cellar,
 * the chat goes on as any other.
 */
export function voiceSection(voice: VoiceTurnContext | undefined, firstTurn: boolean, instructions = ''): string[] {
  if (!voice) return [];
  const where = voice.title ? `${voice.app} — “${voice.title}”` : voice.app;
  const computer = voice.mode === 'computer';
  const lines = [
    '# Voice request',
    `The user spoke this request with Voice anywhere while working in ${where}.${voice.pointer ? ` They were pointing at ${voice.pointer}.` : ''}`,
    'What was on their screen is attached (the window\'s text, and a screenshot when you can see images); "this" and "here" usually mean that.',
  ];
  if (computer) {
    lines.push('They held the computer-use keys: they want this done on their computer. Use the computer tools to do it in their apps, then say in one short sentence what you did.');
  }
  if (firstTurn) {
    lines.push(
      `Your reply appears in a small bar at the bottom of their screen and may be read aloud: ${computer ? 'keep it to a sentence or two' : 'answer in a few short sentences without headings or tables, unless they ask for more'}.`,
    );
    if (!computer) lines.push('If they ask you to write, reply, draft or fill in text for the place they were typing, put exactly that text — and nothing else — between <insert> and </insert>; they can put it there with one click.');
  }
  const own = instructions.trim();
  if (own) lines.push(`Their own instructions for Voice anywhere:\n${own}`);
  return [lines.join('\n')];
}

/** Ranked search over every setting, card and section of the Settings page. Pure — no React, no DOM. */

export interface SettingsIndexEntry {
  section: string;
  /** A single setting row, a card heading, or (added at runtime) a whole section. */
  kind: 'setting' | 'card' | 'section';
  /** Title of the card the setting sits in. */
  card?: string;
  label: string;
  description?: string;
}

export interface SettingsHit {
  entry: SettingsIndexEntry;
  score: number;
  /** [start, end) ranges of `entry.label` to emphasise. */
  ranges: Array<[number, number]>;
  /** A slice of the description around the match, only when the label itself didn't explain the hit. */
  snippet?: string;
}

const STOP = new Set(['a', 'an', 'the', 'to', 'of', 'for', 'in', 'on', 'how', 'do', 'does', 'i', 'my', 'me', 'can', 'you', 'is', 'it', 'and', 'or', 'with', 'what', 'where', 'setting', 'settings', 'option', 'change', 'set', 'turn', 'enable', 'disable', 'use', 'make', 'show', 'hide', 'want', 'need', 'get']);

/** A term the user is likely to type that the settings themselves word differently. */
const SYNONYMS: Record<string, string[]> = {
  dark: ['theme', 'appearance', 'color'],
  light: ['theme', 'appearance'],
  theme: ['dark', 'light', 'color', 'accent'],
  colour: ['color', 'accent'],
  color: ['accent', 'theme'],
  font: ['text', 'typeface', 'size'],
  mic: ['microphone', 'dictation'],
  microphone: ['mic', 'dictation', 'input'],
  speech: ['voice', 'dictation', 'whisper', 'spoken'],
  speak: ['spoken', 'voice', 'read'],
  talk: ['voice', 'dictation', 'hold'],
  gpu: ['vram', 'graphics', 'nvidia', 'cuda', 'offload'],
  vram: ['gpu', 'memory', 'offload'],
  ram: ['memory'],
  memory: ['ram', 'vram', 'remember'],
  hotkey: ['shortcut', 'keys', 'keyboard'],
  shortcut: ['hotkey', 'keyboard', 'keys'],
  keyboard: ['shortcut', 'keys'],
  delete: ['remove', 'clear', 'erase'],
  remove: ['delete', 'clear'],
  backup: ['export', 'data'],
  export: ['backup', 'download'],
  privacy: ['incognito', 'data', 'telemetry'],
  proxy: ['network', 'connection'],
  server: ['connection', 'provider', 'endpoint'],
  api: ['key', 'provider', 'connection', 'endpoint'],
  update: ['version', 'upgrade'],
  upgrade: ['update'],
  context: ['window', 'tokens', 'length'],
  tokens: ['context', 'length'],
  fast: ['speed', 'performance', 'gpu', 'offload'],
  faster: ['speed', 'performance', 'gpu', 'offload'],
  speed: ['tokens', 'performance', 'faster'],
  slow: ['speed', 'performance'],
  web: ['search', 'browser', 'internet'],
  internet: ['web', 'network'],
  startup: ['launch', 'login', 'background', 'tray'],
  autostart: ['startup', 'launch', 'login'],
  tray: ['background', 'minimize', 'close'],
  language: ['locale', 'translation'],
  notify: ['notification', 'alert'],
  notification: ['notify', 'alert', 'sound'],
  sound: ['audio', 'notification', 'beep'],
};

/** Lowercase, drop accents, turn every run of punctuation into a single space. */
export function normalize(s: string): string {
  return s
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function words(s: string): string[] {
  const n = normalize(s);
  return n ? n.split(' ') : [];
}

/** Whether `a` and `b` differ by at most one insertion, deletion, substitution or adjacent swap. */
function withinOneEdit(a: string, b: string): boolean {
  if (a === b) return true;
  const d = a.length - b.length;
  if (d > 1 || d < -1) return false;
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  if (i === a.length || i === b.length) return true; // one extra char at the end
  if (d === 0) {
    if (a.slice(i + 1) === b.slice(i + 1)) return true; // substitution
    return a[i] === b[i + 1] && a[i + 1] === b[i] && a.slice(i + 2) === b.slice(i + 2); // swap
  }
  return d > 0 ? a.slice(i + 1) === b.slice(i) : a.slice(i) === b.slice(i + 1);
}

/** 0..1: how well one query token matches one word. */
function wordMatch(token: string, word: string): number {
  if (word === token) return 1;
  if (word.startsWith(token)) return 0.8;
  if (token.length >= 3 && word.includes(token)) return 0.4;
  if (token.length >= 4 && word.length >= 4 && (withinOneEdit(token, word) || withinOneEdit(token, word.slice(0, token.length)))) return 0.35;
  return 0;
}

const best = (token: string, ws: string[]): number => ws.reduce((m, w) => Math.max(m, wordMatch(token, w)), 0);

interface Prepared {
  entry: SettingsIndexEntry;
  label: string[];
  card: string[];
  section: string[];
  desc: string[];
}

const W = { label: 10, card: 4, section: 3, desc: 1.5, syn: 0.5 } as const;

/** Per-entry word lists, built once per index (the index never changes while the page is open). */
export function prepare(entries: SettingsIndexEntry[], sectionLabels: Record<string, string>): Prepared[] {
  return entries.map((entry) => ({
    entry,
    label: words(entry.label),
    card: words(entry.card ?? ''),
    section: words(sectionLabels[entry.section] ?? entry.section),
    desc: words(entry.description ?? ''),
  }));
}

function highlight(label: string, tokens: string[]): Array<[number, number]> {
  const low = label.toLowerCase();
  const spans: Array<[number, number]> = [];
  for (const t of tokens) {
    // Prefer a hit at a word start; fall back to anywhere in the label.
    const re = new RegExp(`(^|[^a-z0-9])(${t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})`, 'i');
    const m = re.exec(low);
    if (m) spans.push([m.index + m[1]!.length, m.index + m[1]!.length + t.length]);
    else {
      const i = low.indexOf(t);
      if (i >= 0) spans.push([i, i + t.length]);
    }
  }
  spans.sort((a, b) => a[0] - b[0]);
  const merged: Array<[number, number]> = [];
  for (const s of spans) {
    const last = merged[merged.length - 1];
    if (last && s[0] <= last[1]) last[1] = Math.max(last[1], s[1]);
    else merged.push([s[0], s[1]]);
  }
  return merged;
}

function snippetAround(desc: string, tokens: string[]): string | undefined {
  const low = desc.toLowerCase();
  let at = -1;
  for (const t of tokens) {
    const i = low.indexOf(t);
    if (i >= 0 && (at < 0 || i < at)) at = i;
  }
  if (at < 0) return undefined;
  const start = Math.max(0, at - 28);
  const end = Math.min(desc.length, start + 96);
  return `${start > 0 ? '…' : ''}${desc.slice(start, end).trim()}${end < desc.length ? '…' : ''}`;
}

/** Score one entry for the given tokens; null when too few of them match. `need` is how many tokens must land somewhere. */
function scoreEntry(p: Prepared, tokens: string[], full: string, need: number): { score: number; inLabel: boolean[] } | null {
  let total = 0;
  let matched = 0;
  const inLabel: boolean[] = [];
  for (const t of tokens) {
    const l = best(t, p.label) * W.label;
    let s = Math.max(l, best(t, p.card) * W.card, best(t, p.section) * W.section, best(t, p.desc) * W.desc);
    if (s === 0) {
      // No literal hit: try what people call it instead.
      for (const syn of SYNONYMS[t] ?? []) {
        const v = Math.max(best(syn, p.label) * W.label, best(syn, p.card) * W.card, best(syn, p.section) * W.section, best(syn, p.desc) * W.desc) * W.syn;
        if (v > s) s = v;
      }
    }
    inLabel.push(l > 0);
    if (s > 0) {
      matched++;
      total += s;
    }
  }
  if (matched < need) return null;

  const label = normalize(p.entry.label);
  if (label === full) total += 25;
  else if (label.startsWith(full)) total += 10;
  else if (label.includes(full)) total += 6;
  // Several tokens landing in the label is a stronger signal than one in the label and one in a description.
  if (tokens.length > 1 && inLabel.every(Boolean)) total += 6;
  if (p.entry.kind === 'section') total += 4;
  else if (p.entry.kind === 'card') total += 1;
  // Sloppy matches (some words unmatched) rank below tidy ones.
  return { score: total * (matched / tokens.length), inLabel };
}

export function searchSettings(query: string, prepared: Prepared[], limit = 30): SettingsHit[] {
  const full = normalize(query);
  if (!full) return [];
  let tokens = full.split(' ').filter((t) => !STOP.has(t));
  if (!tokens.length) tokens = full.split(' ');
  const rawTokens = query.toLowerCase().split(/\s+/).filter(Boolean);

  // Every word must match; a question with a word nothing uses ("how can I tweak the accent colour") gets a looser second pass.
  const passes = tokens.length >= 3 ? [tokens.length, Math.ceil(tokens.length * 0.6)] : tokens.length === 2 ? [2, 1] : [1];
  let hits: SettingsHit[] = [];
  for (const need of passes) {
    for (const p of prepared) {
      const r = scoreEntry(p, tokens, full, need);
      if (!r) continue;
      const missing = tokens.filter((_, i) => !r.inLabel[i]);
      hits.push({
        entry: p.entry,
        score: r.score,
        ranges: highlight(p.entry.label, rawTokens.length ? rawTokens : tokens),
        snippet: missing.length && p.entry.description ? snippetAround(p.entry.description, missing) : undefined,
      });
    }
    if (hits.length) break;
  }
  // Array.sort is stable, so equal scores keep page order.
  hits = hits.sort((a, b) => b.score - a.score).slice(0, limit);
  return hits;
}

import { clip, ToolError } from './types';

export interface TextEdit {
  old_string: string;
  new_string: string;
  replace_all?: boolean;
}

export interface EditOutcome {
  next: string;
  matches: number;
  /** Set when old_string was not in the file as written: what had to be ignored to find it. */
  ignored?: string;
  /** What was replaced and what took its place, as the file had and now has it (for the approval card). */
  before: string;
  after: string;
}

/** A stretch of the file (offsets in its LF form) and the text that replaces it. */
interface Range {
  start: number;
  end: number;
  text: string;
}

const toLf = (text: string) => text.replace(/\r\n/g, '\n');
const withoutBom = (text: string) => (text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
const indentOf = (line: string) => /^[ \t]*/.exec(line)![0];
const isBlank = (line: string) => !line.trim();

/** Typographic dashes, quotes and spaces that a model tends to type as their ASCII forms. */
const plainPunctuation = (line: string) =>
  line
    .replace(/[\u2010-\u2015\u2212]/g, '-')
    .replace(/[\u2018-\u201B]/g, "'")
    .replace(/[\u201C-\u201F]/g, '"')
    .replace(/[\u00A0\u2002-\u200A\u202F\u205F\u3000]/g, ' ');

/** Tried in this order when the exact text is not there. Each compares whole lines. */
const LENIENT: Array<{ ignored: string; key: (line: string) => string }> = [
  { ignored: 'spaces at line ends', key: (line) => line.trimEnd() },
  { ignored: 'indentation', key: (line) => line.trim() },
  { ignored: 'indentation and typographic punctuation', key: (line) => plainPunctuation(line).trim() },
];

/**
 * New lines written with old_string's indentation, moved to the file's. Only when one rule explains
 * every matched line (a prefix added, a prefix removed, or each indent standing for exactly one of
 * the file's); null otherwise, because guessing would break indentation-sensitive code.
 */
function reindent(oldLines: string[], fileLines: string[], lines: string[]): string[] | null {
  const pairs = oldLines.flatMap((line, i) => (isBlank(line) ? [] : [[indentOf(line), indentOf(fileLines[i])] as const]));
  if (pairs.every(([from, to]) => from === to)) return lines;
  const move = (change: (indent: string, rest: string) => string | null): string[] | null => {
    const out: string[] = [];
    for (const line of lines) {
      if (isBlank(line)) {
        out.push(line);
        continue;
      }
      const indent = indentOf(line);
      const moved = change(indent, line.slice(indent.length));
      if (moved === null) return null;
      out.push(moved);
    }
    return out;
  };
  const [firstFrom, firstTo] = pairs[0];
  const added = firstTo.slice(0, Math.max(0, firstTo.length - firstFrom.length));
  if (pairs.every(([from, to]) => to === added + from)) return move((indent, rest) => added + indent + rest);
  const removed = firstFrom.slice(0, Math.max(0, firstFrom.length - firstTo.length));
  if (pairs.every(([from, to]) => from === removed + to)) return move((indent, rest) => (indent.startsWith(removed) ? indent.slice(removed.length) + rest : null));
  const map = new Map<string, string>();
  for (const [from, to] of pairs) {
    if (map.has(from) && map.get(from) !== to) return null;
    map.set(from, to);
  }
  // Two levels in old_string that are one in the file would flatten any nesting in the new lines.
  if (new Set(map.values()).size !== map.size) return null;
  return move((indent, rest) => (map.has(indent) ? map.get(indent)! + rest : null));
}

/**
 * For indentation no single rule explains, such as old_string written flush left: when the changed
 * lines pair off one to one and each keeps the indentation of the line it replaces, each takes the
 * file's. Null otherwise.
 */
function reindentInPlace(oldLines: string[], fileLines: string[], lines: string[]): string[] | null {
  if (oldLines.length !== lines.length) return null;
  const out = lines.map((line, i) => {
    if (isBlank(line)) return line;
    const indent = indentOf(line);
    return !isBlank(oldLines[i]) && indent === indentOf(oldLines[i]) ? indentOf(fileLines[i]) + line.slice(indent.length) : null;
  });
  return out.every((line) => line !== null) ? out : null;
}

/**
 * Find `oldText` as a run of whole lines that differ from it only in what a lenient step ignores.
 * Lines the edit leaves unchanged keep the file's own text; changed ones get the file's indentation.
 */
function lenientRanges(text: string, oldText: string, newText: string, rel: string, label: string): { ranges: Range[]; ignored: string } | null {
  const wholeLines = oldText.endsWith('\n');
  const oldLines = (wholeLines ? oldText.slice(0, -1) : oldText).split('\n');
  if (oldLines.every(isBlank)) return null;
  // The new text ends with the same line break the old one did, so both are compared without it.
  const keepsBreak = wholeLines && newText.endsWith('\n');
  const newLines = (keepsBreak ? newText.slice(0, -1) : newText).split('\n');

  const lines = text.split('\n');
  const starts: number[] = [];
  let offset = 0;
  for (const line of lines) {
    starts.push(offset);
    offset += line.length + 1;
  }
  const count = text.endsWith('\n') ? lines.length - 1 : lines.length;

  for (const { ignored, key } of LENIENT) {
    const wanted = oldLines.map(key);
    const found: number[] = [];
    for (let i = 0; i + wanted.length <= count; ) {
      if (wanted.every((line, k) => key(lines[i + k]) === line)) {
        found.push(i);
        i += wanted.length;
      } else i++;
    }
    if (!found.length) continue;

    const ranges = found.map((first): Range => {
      const block = lines.slice(first, first + oldLines.length);
      const shortest = Math.min(oldLines.length, newLines.length);
      let head = 0;
      while (head < shortest && oldLines[head] === newLines[head]) head++;
      let tail = 0;
      while (tail < shortest - head && oldLines[oldLines.length - 1 - tail] === newLines[newLines.length - 1 - tail]) tail++;
      const middle = newLines.slice(head, newLines.length - tail);
      const changed = reindent(oldLines, block, middle) ?? reindentInPlace(oldLines.slice(head, oldLines.length - tail), block.slice(head, block.length - tail), middle);
      if (!changed) {
        throw new ToolError(
          `${label}old_string only matches ${rel} (lines ${first + 1} to ${first + block.length}) by ignoring ${ignored}, and new_string's indentation cannot be fitted to the file's. Use these exact lines as old_string and indent new_string the same way:\n${clip(block.join('\n'), 2000)}`,
        );
      }
      const replacement = [...block.slice(0, head), ...changed, ...block.slice(block.length - tail)].join('\n');
      const start = starts[first];
      let end = starts[first + block.length - 1] + block[block.length - 1].length;
      // old_string took the final line break with it and new_string does not give it back.
      if (wholeLines && !keepsBreak && text[end] === '\n') end++;
      return { start, end, text: replacement };
    });
    return { ranges, ignored };
  }
  return null;
}

/** The line break used where `at` is, so inserted text matches the lines around it. */
function lineBreakAt(text: string, at: number): string {
  let feed = text.indexOf('\n', at);
  if (feed === -1) feed = text.lastIndexOf('\n');
  return feed > 0 && text[feed - 1] === '\r' ? '\r\n' : '\n';
}

/** Apply ranges found in the LF form to the original text; everything outside them keeps its bytes. */
function splice(original: string, ranges: Range[]): string {
  let crlfs = 0;
  let nextCrlf = original.indexOf('\r\n');
  // Offsets only ever grow, so the CRLFs before each one are counted once.
  const toOriginal = (offset: number) => {
    while (nextCrlf !== -1 && nextCrlf - crlfs < offset) {
      crlfs++;
      nextCrlf = original.indexOf('\r\n', nextCrlf + 2);
    }
    return offset + crlfs;
  };
  let out = '';
  let done = 0;
  for (const range of ranges) {
    const start = toOriginal(range.start);
    const end = toOriginal(range.end);
    out += original.slice(done, start) + range.text.replace(/\n/g, lineBreakAt(original, start));
    done = end;
  }
  return out + original.slice(done);
}

/**
 * One replacement on `text` (without its byte-order mark). The exact text is looked for first, with
 * line endings ignored; then whole lines, ignoring ever more of their spacing and punctuation.
 * `label` ("Edit 3: ") says which one of several failed.
 */
export function applyTextEdit(text: string, edit: TextEdit, rel: string, label = ''): EditOutcome {
  const oldText = toLf(withoutBom(edit.old_string));
  const newText = toLf(withoutBom(edit.new_string));
  if (!oldText) throw new ToolError(`${label}old_string is empty. To create a file use write_file.`);
  const same = `${label}old_string and new_string are the same, so there is nothing to change.`;
  if (oldText === newText) throw new ToolError(same);

  const normalized = toLf(text);
  let ranges: Range[] = [];
  for (let at = normalized.indexOf(oldText); at !== -1; at = normalized.indexOf(oldText, at + oldText.length)) {
    ranges.push({ start: at, end: at + oldText.length, text: newText });
  }
  let ignored: string | undefined;
  if (!ranges.length) {
    const lenient = lenientRanges(normalized, oldText, newText, rel, label);
    if (lenient) ({ ranges, ignored } = lenient);
  }
  if (!ranges.length) throw new ToolError(`${label}old_string was not found in ${rel}. Read the file again and copy the exact text, including spaces and line breaks.`);
  if (ranges.length > 1 && !edit.replace_all) {
    throw new ToolError(`${label}old_string appears ${ranges.length} times in ${rel}${ignored ? ` (ignoring ${ignored})` : ''}. Include more of the surrounding text so it is unique, or set replace_all to true.`);
  }
  const next = splice(text, ranges);
  if (next === text) throw new ToolError(same);
  return {
    next,
    matches: ranges.length,
    ignored,
    before: ignored ? ranges.map((r) => normalized.slice(r.start, r.end)).join('\n⋯\n') : edit.old_string,
    after: ignored ? ranges.map((r) => r.text).join('\n⋯\n') : edit.new_string,
  };
}

/**
 * Reads the string fields of a JSON object that is still being written, such as the arguments of a tool call
 * while the model streams them. `{"path":"a.ts","content":"line one\nli` gives `{ path: "a.ts", content: "line one\nli" }`.
 *
 * Only top-level string values are returned (a file's content, a command, a path). Numbers, booleans, arrays and
 * nested objects are skipped, and a key whose value has not started yet is left out. A half-written escape at the
 * very end ("\", "\u00") is dropped until the rest of it arrives.
 */
const SIMPLE_ESCAPES: Record<string, string> = { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', '"': '"', '\\': '\\', '/': '/' };

interface ReadString {
  value: string;
  /** Index just after the closing quote (or the end of the text when it is still open). */
  end: number;
  closed: boolean;
}

function readString(text: string, start: number): ReadString {
  let value = '';
  let i = start + 1;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '"') return { value, end: i + 1, closed: true };
    if (ch !== '\\') {
      value += ch;
      i++;
      continue;
    }
    const next = text[i + 1];
    if (next === undefined) break;
    if (next === 'u') {
      const hex = text.slice(i + 2, i + 6);
      if (hex.length < 4 || !/^[0-9a-fA-F]{4}$/.test(hex)) break;
      value += String.fromCharCode(parseInt(hex, 16));
      i += 6;
      continue;
    }
    value += SIMPLE_ESCAPES[next] ?? next;
    i += 2;
  }
  return { value, end: text.length, closed: false };
}

/** Index after a non-string value that starts at `start`, or -1 when the text ends before the value does. */
function skipValue(text: string, start: number): number {
  let i = start;
  if (text[i] === '{' || text[i] === '[') {
    let depth = 0;
    while (i < text.length) {
      const ch = text[i];
      if (ch === '"') {
        const s = readString(text, i);
        if (!s.closed) return -1;
        i = s.end;
        continue;
      }
      if (ch === '{' || ch === '[') depth++;
      else if (ch === '}' || ch === ']') {
        depth--;
        if (depth === 0) return i + 1;
      }
      i++;
    }
    return -1;
  }
  while (i < text.length && text[i] !== ',' && text[i] !== '}') i++;
  return i >= text.length ? -1 : i;
}

export function partialJsonStrings(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  let i = text.indexOf('{');
  if (i === -1) return out;
  i++;
  while (i < text.length) {
    while (i < text.length && /[\s,]/.test(text[i])) i++;
    if (text[i] !== '"') break;
    const key = readString(text, i);
    if (!key.closed) break;
    i = key.end;
    while (i < text.length && /\s/.test(text[i])) i++;
    if (text[i] !== ':') break;
    i++;
    while (i < text.length && /\s/.test(text[i])) i++;
    if (i >= text.length) break;
    if (text[i] === '"') {
      const value = readString(text, i);
      out[key.value] = value.value;
      if (!value.closed) break;
      i = value.end;
    } else {
      const end = skipValue(text, i);
      if (end === -1) break;
      i = end;
    }
  }
  return out;
}

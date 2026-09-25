/** Pure helpers the graders share: a seeded random source, reading a final answer, and comparing values. */
import { calculate } from '@shared/math/calc';

/** mulberry32 over a string hash: the same seed gives the same tasks. */
export class Rng {
  private state: number;
  constructor(seed: string) {
    let h = 2166136261;
    for (let i = 0; i < seed.length; i++) h = Math.imul(h ^ seed.charCodeAt(i), 16777619);
    this.state = h >>> 0 || 1;
  }
  next(): number {
    let t = (this.state = (this.state + 0x6d2b79f5) >>> 0);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  int(min: number, max: number): number {
    return min + Math.floor(this.next() * (max - min + 1));
  }
  pick<T>(items: readonly T[]): T {
    return items[Math.floor(this.next() * items.length)];
  }
  shuffle<T>(items: T[]): T[] {
    const out = [...items];
    for (let i = out.length - 1; i > 0; i--) {
      const j = Math.floor(this.next() * (i + 1));
      [out[i], out[j]] = [out[j], out[i]];
    }
    return out;
  }
}

/** The text after the last "ANSWER:" line (bold or not), or null when the model gave none. */
export function finalAnswer(text: string): string | null {
  const matches = [...text.matchAll(/\**\s*answer\s*\**\s*[:：]\s*\**\s*(.+)/gi)];
  const last = matches.at(-1);
  if (!last) return null;
  return last[1].replace(/\*+\s*$/, '').trim() || null;
}

/** Plain-text maths from the LaTeX models like to write. */
export function unlatex(text: string): string {
  let s = text.replace(/\$+/g, '').replace(/\\[()[\]]/g, '');
  for (let i = 0; i < 4; i++) {
    s = s
      .replace(/\\d?frac\s*\{([^{}]*)\}\s*\{([^{}]*)\}/g, '($1)/($2)')
      .replace(/\\sqrt\s*\{([^{}]*)\}/g, '√($1)')
      .replace(/\\sqrt\s*(\d+)/g, '√$1');
  }
  return s
    .replace(/\\pi\b/g, 'π')
    .replace(/\\(cdot|times)\b/g, '*')
    .replace(/\\pm\b/g, '±')
    .replace(/\\(left|right)\b/g, '')
    .replace(/\^\s*\{?\\circ\}?|°/g, '')
    .replace(/\\,|\\;|\\!|\\ /g, ' ')
    .replace(/\\text\{([^{}]*)\}/g, '$1')
    .replace(/[{}]/g, '')
    .trim();
}

/** A number from one written value ("x₁ = 4 + 2√3", "100π cm²"), or null. */
export function valueOf(text: string): number | null {
  let s = text.trim();
  // Only what follows the last "=" (labels such as x₁ = or sin A =).
  if (s.includes('=')) s = s.slice(s.lastIndexOf('=') + 1);
  s = s.replace(/\b(square\s+)?(units?|cm|m|mm|km)\b[²³]?/gi, '').replace(/[²³]$/, '').replace(/\.$/, '').trim();
  if (!s) return null;
  const result = calculate(s);
  return result.ok && result.value !== null && Number.isFinite(result.value) ? result.value : null;
}

/** Every value in an answer: split on commas, semicolons and "and"/"or", with ± giving both signs. */
export function valuesOf(text: string): number[] | null {
  const parts = unlatex(text)
    .split(/,|;|\band\b|\bor\b/i)
    .map((p) => p.trim())
    .filter(Boolean);
  const values: number[] = [];
  for (const part of parts) {
    const both = part.includes('±') ? [part.replace('±', '+'), part.replace('±', '-')] : [part];
    for (const p of both) {
      const v = valueOf(p);
      if (v === null) return null;
      values.push(v);
    }
  }
  return values.length ? values : null;
}

const close = (a: number, b: number) => Math.abs(a - b) <= 1e-4 * Math.max(1, Math.abs(a), Math.abs(b));

/** Whether two lists hold the same values in any order (repeated roots may be given once). */
export function sameValues(expected: number[], given: number[]): boolean {
  const want = [...new Set(expected.map((v) => Math.round(v * 1e6) / 1e6))];
  const got = [...new Set(given.map((v) => Math.round(v * 1e6) / 1e6))];
  if (want.length !== got.length) return false;
  const left = [...got];
  for (const w of want) {
    const i = left.findIndex((g) => close(w, g));
    if (i < 0) return false;
    left.splice(i, 1);
  }
  return true;
}

const NO_SOLUTION = /no\s+(real\s+)?(solutions?|roots?)|none|∅|empty set|has no real/i;

/** Grades a maths answer against the solver's answer. */
export function gradeMath(expected: string, answer: string | null): { passed: boolean; verdict: string } {
  if (answer === null) return { passed: false, verdict: 'No final "ANSWER:" line.' };
  if (NO_SOLUTION.test(expected)) {
    const passed = NO_SOLUTION.test(answer);
    return { passed, verdict: passed ? 'Said there is no real solution.' : `Expected no real solution, got "${answer}".` };
  }
  const want = valuesOf(expected);
  const got = valuesOf(answer);
  if (!want) return { passed: false, verdict: `Could not read the expected answer "${expected}" (a benchmark bug).` };
  if (!got) return { passed: false, verdict: `Could not read "${answer}" as numbers.` };
  const passed = sameValues(want, got);
  return { passed, verdict: passed ? 'Same value.' : `Expected ${expected}, got "${answer}".` };
}

/** Words in a text (letters and digits, Unicode-aware). */
export const wordCount = (text: string) => (text.match(/[\p{L}\p{N}'’-]+/gu) ?? []).length;

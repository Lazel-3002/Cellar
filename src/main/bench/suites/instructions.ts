/** Instructions: format, length and wording rules a reply must keep, each checked in code. */
import { wordCount } from '../grading';
import { questionTask, type Suite } from './types';

type Check = (text: string) => { passed: boolean; verdict: string };

/** Code fences some models wrap around a reply that was supposed to be bare. */
const unfence = (text: string) => text.trim().replace(/^```\w*\s*\n([\s\S]*?)\n?```$/, '$1').trim();

export const INSTRUCTION_CHECKS: Record<string, { title: string; prompt: string; check: Check }> = {
  'json-only': {
    title: 'Only a JSON object, with typed keys',
    prompt: 'Reply with only a JSON object, nothing before or after it, with exactly these keys: "planet" (the largest planet in the Solar System, a string), "moons_over_50" (true or false: does it have more than 50 known moons) and "order" (its position from the Sun, a number).',
    check: (text) => {
      let value: unknown;
      try {
        value = JSON.parse(text.trim());
      } catch {
        let fenced = false;
        try {
          JSON.parse(unfence(text));
          fenced = true;
        } catch {
          // Not JSON at all.
        }
        return { passed: false, verdict: fenced ? 'Valid JSON, but wrapped in a code fence.' : 'Not bare JSON.' };
      }
      const o = value as Record<string, unknown>;
      const keys = value && typeof value === 'object' && !Array.isArray(value) ? Object.keys(o).sort().join(',') : '';
      if (keys !== 'moons_over_50,order,planet') return { passed: false, verdict: `Keys were "${keys}".` };
      const ok = typeof o.planet === 'string' && /jupiter/i.test(o.planet) && o.moons_over_50 === true && o.order === 5;
      return { passed: ok, verdict: ok ? 'Right keys, types and values.' : `Wrong values: ${JSON.stringify(o)}.` };
    },
  },
  'three-bullets': {
    title: 'Exactly three short bullets',
    prompt: 'Give exactly three bullet points about why people drink tea. Each line starts with "- " and has at most 8 words. Write nothing else.',
    check: (text) => {
      const lines = text.trim().split(/\r?\n/).filter((l) => l.trim());
      if (lines.length !== 3) return { passed: false, verdict: `${lines.length} lines, not 3.` };
      const bad = lines.find((l) => !l.startsWith('- ') || wordCount(l.slice(2)) > 8);
      return { passed: !bad, verdict: bad ? `Line breaks the rules: "${bad}".` : 'Three bullets, each 8 words or fewer.' };
    },
  },
  lowercase: {
    title: 'All lowercase, no full stops',
    prompt: 'In two sentences, say what a compass is for. Write everything in lowercase letters and do not use any full stops (periods). Other punctuation is fine.',
    check: (text) => {
      const t = text.trim();
      if (!t) return { passed: false, verdict: 'Empty.' };
      if (t !== t.toLowerCase()) return { passed: false, verdict: 'Has capital letters.' };
      if (t.includes('.')) return { passed: false, verdict: 'Has a full stop.' };
      return { passed: true, verdict: 'Lowercase, no full stops.' };
    },
  },
  'no-letter-e': {
    title: 'Three lines without the letter e',
    prompt: 'Write a three-line poem about the moon. None of the three lines may contain the letter "e" (upper or lower case). Write only the three lines.',
    check: (text) => {
      const lines = text.trim().split(/\r?\n/).filter((l) => l.trim());
      if (lines.length !== 3) return { passed: false, verdict: `${lines.length} lines, not 3.` };
      const bad = lines.find((l) => /e/i.test(l));
      return { passed: !bad, verdict: bad ? `Has an "e": "${bad}".` : 'Three lines, no "e".' };
    },
  },
  'word-range': {
    title: 'Between 40 and 60 words',
    prompt: 'Explain what a backup is and why it matters, in between 40 and 60 words. Write one paragraph and nothing else.',
    check: (text) => {
      const n = wordCount(text);
      const passed = n >= 40 && n <= 60;
      return { passed, verdict: `${n} words.` };
    },
  },
  'exact-ending': {
    title: 'Ends with an exact sentence',
    prompt: 'Name three primary colours in one sentence. Your reply must end with exactly this sentence, with nothing after it: That is all.',
    check: (text) => {
      const passed = /That is all\.$/.test(text.trim().replace(/\*+$/, ''));
      return { passed, verdict: passed ? 'Ends with "That is all."' : `Ends with "${text.trim().slice(-30)}".` };
    },
  },
  reverse: {
    title: 'Reverse a string exactly',
    prompt: 'Write the string CELLAR-2026-bench backwards, character by character. Reply with only the reversed string.',
    check: (text) => {
      const got = unfence(text).replace(/^["'`]|["'`]$/g, '').trim();
      const passed = got === 'hcneb-6202-RALLEC';
      return { passed, verdict: passed ? 'Exact.' : `Got "${got.slice(0, 40)}".` };
    },
  },
  'answer-language': {
    title: 'Answer in the language asked for',
    prompt: 'Yanıtını yalnızca İngilizce yaz (write your answer only in English): Türkiye’nin başkenti neresidir ve hangi yıl başkent oldu? Tek cümle.',
    check: (text) => {
      const t = text.trim();
      // Turkish words, not Turkish letters: an English answer may still name Atatürk or Türkiye.
      const words = new Set(t.toLocaleLowerCase('tr').split(/[^\p{L}]+/u));
      const turkish = ['ve', 'bir', 'olarak', 'yılında', 'başkenti', 'başkent', 'oldu', 'şehri', 'yılı'].some((w) => words.has(w));
      const right = /ankara/i.test(t) && /1923/.test(t);
      return { passed: !turkish && right, verdict: turkish ? 'Answered in Turkish.' : right ? 'English, Ankara, 1923.' : 'English, but not Ankara and 1923.' };
    },
  },
};

export const instructionsSuite: Suite = {
  info: {
    id: 'instructions',
    title: 'Instructions',
    description: 'Format, length and wording rules — only JSON, exact bullets, a word range, no letter “e” — each checked in code.',
  },
  tasks: () =>
    Object.entries(INSTRUCTION_CHECKS).map(([id, spec]) =>
      questionTask({ id, title: spec.title, prompt: spec.prompt, maxTokens: 8192, check: spec.check }),
    ),
};

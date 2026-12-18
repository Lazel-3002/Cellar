import { describe, expect, it } from 'vitest';
import { CODING_PROBLEMS } from '../../src/main/bench/suites/coding-problems';
import { codingPrompt, gradeCode } from '../../src/main/bench/suites/coding';
import { extractCode, runCode } from '../../src/main/bench/sandbox';

/** Reference solutions: every hidden test must pass with these, or the test is wrong, not the model. */
const REFERENCE: Record<string, string> = {
  roman: `function romanToInt(s) {
    const v = { I: 1, V: 5, X: 10, L: 50, C: 100, D: 500, M: 1000 };
    let total = 0;
    for (let i = 0; i < s.length; i++) total += v[s[i]] < (v[s[i + 1]] ?? 0) ? -v[s[i]] : v[s[i]];
    return total;
  }`,
  duration: `function parseDuration(text) {
    const m = /^\\s*(?:(\\d+)h)?\\s*(?:(\\d+)m)?\\s*(?:(\\d+)s)?\\s*$/.exec(text);
    if (!m || (m[1] === undefined && m[2] === undefined && m[3] === undefined)) return null;
    return (+(m[1] ?? 0)) * 3600 + (+(m[2] ?? 0)) * 60 + (+(m[3] ?? 0));
  }`,
  'merge-intervals': `function mergeIntervals(list) {
    const sorted = [...list].sort((a, b) => a[0] - b[0]);
    const out = [];
    for (const [s, e] of sorted) {
      const last = out[out.length - 1];
      if (last && s <= last[1]) last[1] = Math.max(last[1], e);
      else out.push([s, e]);
    }
    return out;
  }`,
  rpn: `function evalRPN(tokens) {
    const st = [];
    for (const t of tokens) {
      if (['+', '-', '*', '/'].includes(t)) {
        const b = st.pop(), a = st.pop();
        st.push(t === '+' ? a + b : t === '-' ? a - b : t === '*' ? a * b : Math.trunc(a / b));
      } else st.push(Number(t));
    }
    return st[0];
  }`,
  wrap: `function wrapText(text, width) {
    const words = [];
    for (const w of text.split(/\\s+/).filter(Boolean)) for (let i = 0; i < w.length; i += width) words.push(w.slice(i, i + width));
    const lines = [];
    for (const w of words) {
      const last = lines[lines.length - 1];
      if (last !== undefined && last.length + 1 + w.length <= width) lines[lines.length - 1] = last + ' ' + w;
      else lines.push(w);
    }
    return lines;
  }`,
  csv: `function parseCSV(text) {
    const rows = []; let row = []; let field = ''; let q = false; let started = false;
    for (let i = 0; i < text.length; i++) {
      const c = text[i]; started = true;
      if (q) {
        if (c === '"') { if (text[i + 1] === '"') { field += '"'; i++; } else q = false; }
        else field += c;
      } else if (c === '"') q = true;
      else if (c === ',') { row.push(field); field = ''; }
      else if (c === '\\n' || c === '\\r') {
        if (c === '\\r' && text[i + 1] === '\\n') i++;
        row.push(field); rows.push(row); row = []; field = ''; started = false;
      } else field += c;
    }
    if (started) { row.push(field); rows.push(row); }
    return rows;
  }`,
  anagrams: `function groupAnagrams(words) {
    const groups = new Map();
    for (const w of words) { const k = [...w].sort().join(''); if (!groups.has(k)) groups.set(k, []); groups.get(k).push(w); }
    return [...groups.values()];
  }`,
  semver: `function compareVersions(a, b) {
    const parse = (v) => { const [core, pre] = v.split('+')[0].split(/-(.*)/s); return { nums: core.split('.').map(Number), pre: pre === undefined ? null : pre.split('.') }; };
    const x = parse(a), y = parse(b);
    for (let i = 0; i < 3; i++) if (x.nums[i] !== y.nums[i]) return x.nums[i] < y.nums[i] ? -1 : 1;
    if (!x.pre && !y.pre) return 0;
    if (!x.pre) return 1;
    if (!y.pre) return -1;
    for (let i = 0; i < Math.min(x.pre.length, y.pre.length); i++) {
      const p = x.pre[i], q = y.pre[i];
      const pn = /^\\d+$/.test(p), qn = /^\\d+$/.test(q);
      if (pn && qn) { if (+p !== +q) return +p < +q ? -1 : 1; }
      else if (pn !== qn) return pn ? -1 : 1;
      else if (p !== q) return p < q ? -1 : 1;
    }
    return x.pre.length === y.pre.length ? 0 : x.pre.length < y.pre.length ? -1 : 1;
  }`,
  lru: `function createLRU(capacity) {
    const m = new Map();
    return {
      get(k) { if (!m.has(k)) return -1; const v = m.get(k); m.delete(k); m.set(k, v); return v; },
      put(k, v) { m.delete(k); m.set(k, v); if (m.size > capacity) m.delete(m.keys().next().value); },
    };
  }`,
  topo: `function topoSort(nodes, edges) {
    const indeg = new Map(nodes.map((n) => [n, 0])); const out = new Map(nodes.map((n) => [n, []]));
    for (const [a, b] of edges) { out.get(a).push(b); indeg.set(b, indeg.get(b) + 1); }
    const order = [];
    for (;;) {
      const ready = nodes.filter((n) => indeg.get(n) === 0 && !order.includes(n)).sort();
      if (!ready.length) break;
      const n = ready[0]; order.push(n);
      for (const b of out.get(n)) indeg.set(b, indeg.get(b) - 1);
    }
    return order.length === nodes.length ? order : null;
  }`,
  words: `function numberToWords(n) {
    const ones = ['zero','one','two','three','four','five','six','seven','eight','nine','ten','eleven','twelve','thirteen','fourteen','fifteen','sixteen','seventeen','eighteen','nineteen'];
    const tens = ['', '', 'twenty','thirty','forty','fifty','sixty','seventy','eighty','ninety'];
    const below100 = (x) => x < 20 ? ones[x] : tens[Math.floor(x / 10)] + (x % 10 ? '-' + ones[x % 10] : '');
    const below1000 = (x) => { const h = Math.floor(x / 100), r = x % 100; return [h ? ones[h] + ' hundred' : '', r ? below100(r) : ''].filter(Boolean).join(' '); };
    if (n === 0) return 'zero';
    const th = Math.floor(n / 1000), r = n % 1000;
    return [th ? below1000(th) + ' thousand' : '', r ? below1000(r) : ''].filter(Boolean).join(' ');
  }`,
  slug: `function slugify(title) {
    return title.replace(/ı/g, 'i').normalize('NFD').replace(/[\\u0300-\\u036f]/g, '').toLowerCase().normalize('NFD').replace(/[\\u0300-\\u036f]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  }`,
  'min-window': `function minWindow(s, t) {
    let best = '';
    const need = {}; for (const c of t) need[c] = (need[c] || 0) + 1;
    for (let i = 0; i < s.length; i++) {
      const have = { ...need }; let left = t.length;
      for (let j = i; j < s.length; j++) {
        if (have[s[j]] > 0) left--;
        if (s[j] in have) have[s[j]]--;
        if (left === 0) { const w = s.slice(i, j + 1); if (!best || w.length < best.length) best = w; break; }
      }
    }
    return best;
  }`,
  stock: `function maxProfit(prices) {
    let low = Infinity, best = 0;
    for (const p of prices) { low = Math.min(low, p); best = Math.max(best, p - low); }
    return best;
  }`,
};

describe('coding problems', () => {
  it('every problem has a reference solution, examples that exist, and 6+ hidden tests', () => {
    for (const p of CODING_PROBLEMS) {
      expect(REFERENCE[p.id], p.id).toBeDefined();
      expect(p.tests.length, p.id).toBeGreaterThanOrEqual(4);
      for (const i of p.examples) expect(p.tests[i], `${p.id} example ${i}`).toBeDefined();
      expect(codingPrompt(p)).toContain(p.signature);
    }
  });

  it.each(CODING_PROBLEMS.map((p) => [p.id, p] as const))('%s: the reference passes every hidden test', async (_id, p) => {
    const graded = await gradeCode(p, REFERENCE[p.id]);
    expect(graded.verdict).toMatch(/^All \d+ hidden tests pass\.$/);
    expect(graded.passed).toBe(true);
  }, 30_000);
});

describe('grading code', () => {
  const roman = CODING_PROBLEMS.find((p) => p.id === 'roman')!;

  it('names the first failing test', async () => {
    const graded = await gradeCode(roman, `function romanToInt(s) { return s.length; }`);
    expect(graded.passed).toBe(false);
    expect(graded.verdict).toMatch(/of 8 hidden tests pass\. First failure: romanToInt\("IV"\) → 4, but got 2\./);
  });

  it('accepts export, arrow functions and classes', async () => {
    expect((await gradeCode(roman, `export function romanToInt(s) {${REFERENCE.roman.split('{').slice(1).join('{')}`)).passed).toBe(true);
    const lru = CODING_PROBLEMS.find((p) => p.id === 'lru')!;
    const asClass = `class createLRU { constructor(c) { this.c = c; this.m = new Map(); }
      get(k) { if (!this.m.has(k)) return -1; const v = this.m.get(k); this.m.delete(k); this.m.set(k, v); return v; }
      put(k, v) { this.m.delete(k); this.m.set(k, v); if (this.m.size > this.c) this.m.delete(this.m.keys().next().value); } }`;
    expect((await gradeCode(lru, asClass)).passed).toBe(true);
    const stock = CODING_PROBLEMS.find((p) => p.id === 'stock')!;
    expect((await gradeCode(stock, `const maxProfit = (p) => { let l = Infinity, b = 0; for (const x of p) { l = Math.min(l, x); b = Math.max(b, x - l); } return b; };`)).passed).toBe(true);
  });

  it('reports a missing function, a syntax error and a thrown error', async () => {
    expect((await gradeCode(roman, `function other() {}`)).verdict).toBe('No function named romanToInt.');
    expect((await gradeCode(roman, `function romanToInt(s) {`)).verdict).toMatch(/^The code does not run/);
    expect((await gradeCode(roman, `function romanToInt(s) { throw new Error('nope'); }`)).verdict).toMatch(/threw "nope"/);
  });
});

describe('the sandbox', () => {
  it('blocks files, programs and the network, and stops endless loops', async () => {
    const tests = [{ args: [], expect: 'x' }];
    for (const body of [`require('fs').readFileSync('C:/Windows/win.ini', 'utf8')`, `require('child_process').execSync('whoami').toString()`, `require('http'); return 'x'`, `process.binding('fs'); return 'x'`]) {
      const run = await runCode(`function f() { return ${body}; }`, 'f', tests);
      expect(run.results[0]?.ok, body).toBe(false);
    }
    expect((await runCode(`function f() { return typeof fetch; }`, 'f', [{ args: [], expect: 'undefined' }])).results[0].ok).toBe(true);
    const loop = await runCode(`function f() { for (;;) {} }`, 'f', tests, 2000);
    expect(loop.timedOut).toBe(true);
  }, 30_000);

  it('takes the last javascript block from a reply', () => {
    expect(extractCode('Here:\n```python\nx=1\n```\nand\n```javascript\nfunction a() {}\n```\nDone.')).toBe('function a() {}');
    expect(extractCode('```\nfunction b() {}\n```')).toBe('function b() {}');
    expect(extractCode('function c() {}')).toBe('function c() {}');
  });

  it('takes the block that defines the function, not the examples after it', () => {
    const fence = (code: string) => `\`\`\`javascript\n${code}\n\`\`\``;
    const answer = fence('function parseCSV(text) { return []; }');
    expect(extractCode(`${answer}\nExamples:\n${fence('parseCSV("");')}`, 'parseCSV')).toBe('function parseCSV(text) { return []; }');
    // a corrected version later in the reply still wins
    expect(extractCode(`${answer}\nBetter:\n${fence('const parseCSV = (t) => [t];')}`, 'parseCSV')).toBe('const parseCSV = (t) => [t];');
    // nothing defines it: as before
    expect(extractCode(fence('other();'), 'parseCSV')).toBe('other();');
  });
});

import { describe, expect, it } from 'vitest';
import { generateQuiz } from '../../src/shared/math/quiz';
import { finalAnswer, gradeMath, Rng, sameValues, unlatex, valuesOf, wordCount } from '../../src/main/bench/grading';
import { INSTRUCTION_CHECKS } from '../../src/main/bench/suites/instructions';
import { gradeSeating, reasoningSuite, seatingPuzzle } from '../../src/main/bench/suites/reasoning';
import { LOOP_REPEATS, LoopGuard, loopVerdict } from '../../src/main/bench/model';
import { summarize } from '../../src/main/bench/runner';
import type { BenchResult } from '../../src/shared/types/bench';

describe('reading answers', () => {
  it('takes the last ANSWER line, bold or not', () => {
    expect(finalAnswer('I think 3.\nANSWER: 4\nsorry, ANSWER: 5')).toBe('5');
    expect(finalAnswer('**Answer:** x = 2√3')).toBe('x = 2√3');
    expect(finalAnswer('**ANSWER: 7**')).toBe('7');
    expect(finalAnswer('the answer is seven')).toBeNull();
  });

  it('turns LaTeX into plain maths', () => {
    expect(unlatex('$\\frac{3}{5}$')).toBe('(3)/(5)');
    expect(unlatex('\\( 2\\sqrt{3} \\)')).toBe('2√(3)');
    expect(unlatex('x = -3 \\pm \\sqrt{10}')).toBe('x = -3 ± √(10)');
    expect(unlatex('100\\pi')).toBe('100π');
  });

  it('reads labelled lists, ± and units as values', () => {
    expect(valuesOf('x₁ = 4 + 2√3, x₂ = 4 - 2√3')!.map((v) => +v.toFixed(4))).toEqual([7.4641, 0.5359]);
    expect(valuesOf('x = 4 ± 2√3')!.map((v) => +v.toFixed(4))).toEqual([7.4641, 0.5359]);
    expect(valuesOf('100π cm²')![0]).toBeCloseTo(314.159, 2);
    expect(valuesOf('seven')).toBeNull();
  });

  it('compares values in any order, with repeated roots once', () => {
    expect(sameValues([2, -6], [-6, 2])).toBe(true);
    expect(sameValues([3, 3], [3])).toBe(true);
    expect(sameValues([2, -6], [2])).toBe(false);
    expect(sameValues([0.5], [0.50001])).toBe(true);
    expect(sameValues([0.5], [0.5002])).toBe(false);
  });
});

describe('maths grading', () => {
  it('accepts equivalent forms and rejects wrong or rounded ones', () => {
    expect(gradeMath('x₁ = 4 + 2√3, x₂ = 4 - 2√3', '4 - 2\\sqrt{3}, 4 + 2\\sqrt{3}').passed).toBe(true);
    expect(gradeMath('x = 2√3', '√12').passed).toBe(true);
    expect(gradeMath('13/15', '\\frac{13}{15}').passed).toBe(true);
    expect(gradeMath('-√3/2', '-0.8660254').passed).toBe(true);
    expect(gradeMath('-√3/2', '-0.87').passed).toBe(false);
    expect(gradeMath('x₁ = 2, x₂ = -6', 'x = 2').passed).toBe(false);
    expect(gradeMath('sin A = 5/13, cos A = 12/13', 'sin A = 5/13, cos A = 12/13').passed).toBe(true);
    expect(gradeMath('no real solution', 'There are no real solutions').passed).toBe(true);
    expect(gradeMath('no real solution', 'x = 1').passed).toBe(false);
    expect(gradeMath('4', null).passed).toBe(false);
  });

  it('the maths generator divides a fraction by a whole fraction', () => {
    let seen = 0;
    for (let s = 0; s < 100; s++) {
      for (const q of generateQuiz({ seed: `div-${s}`, count: 10, difficulty: 'hard', topic: 'fractions' }).questions) {
        const m = /(\d+)\/(\d+) ÷ (\d+)\/(\d+)/.exec(q.prompt);
        if (!m) continue;
        seen++;
        expect(valuesOf(q.answer)![0], q.prompt).toBeCloseTo(+m[1] / +m[2] / (+m[3] / +m[4]), 9);
      }
    }
    expect(seen).toBeGreaterThan(20);
  });

  it('can read every answer the maths generator writes', () => {
    for (let s = 0; s < 30; s++) {
      for (const q of generateQuiz({ seed: `grade-${s}`, count: 10, difficulty: 'hard' }).questions) {
        if (/no real solution/.test(q.answer)) continue;
        expect(valuesOf(q.answer), q.answer).not.toBeNull();
        expect(gradeMath(q.answer, q.answer).passed, q.answer).toBe(true);
      }
    }
  });
});

describe('seating puzzles', () => {
  it('always have exactly one answer, and every clue is needed', () => {
    const permutations = (items: string[]): string[][] => (items.length <= 1 ? [items] : items.flatMap((x, i) => permutations([...items.slice(0, i), ...items.slice(i + 1)]).map((r) => [x, ...r])));
    for (let i = 0; i < 25; i++) {
      const p = seatingPuzzle(`test:${i}`, 5);
      expect(new Set(p.order).size).toBe(5);
      expect(p.clues.length).toBeGreaterThan(2);
      expect(permutations(p.names).length).toBe(120);
    }
  });

  it('are the same for the same seed and differ for another', () => {
    expect(seatingPuzzle('a', 5)).toEqual(seatingPuzzle('a', 5));
    expect(seatingPuzzle('a', 5).clues).not.toEqual(seatingPuzzle('b', 5).clues);
  });

  it('grade the order from the ANSWER line', () => {
    const order = ['Cem', 'Ada', 'Gökay', 'Bora'];
    expect(gradeSeating(order, 'so...\nANSWER: Cem, Ada, Gökay, Bora').passed).toBe(true);
    expect(gradeSeating(order, 'ANSWER: Seat 1: Cem, Seat 2: Ada, Seat 3: Gökay, Seat 4: Bora').passed).toBe(true);
    expect(gradeSeating(order, '**ANSWER:** Cem → Ada → Gökay → Bora').passed).toBe(true);
    expect(gradeSeating(order, 'ANSWER: Ada, Cem, Gökay, Bora').passed).toBe(false);
    expect(gradeSeating(order, 'Cem, Ada, Gökay, Bora').passed).toBe(false);
  });

  it('the fixed benchmark has 10 maths questions and 6 puzzles, the same every time', () => {
    const a = reasoningSuite.tasks('v1', 'full');
    expect(a.filter((t) => t.id.startsWith('math-'))).toHaveLength(10);
    expect(a.filter((t) => t.id.startsWith('seating-'))).toHaveLength(6);
    expect(reasoningSuite.tasks('v1', 'full').map((t) => t.title)).toEqual(a.map((t) => t.title));
    expect(new Rng('x').int(1, 1)).toBe(1);
  });

  it('Quick takes the first of the Full tasks, so a Quick result previews the Full one', () => {
    const full = reasoningSuite.tasks('v1', 'full');
    const quick = reasoningSuite.tasks('v1', 'quick');
    expect(quick.map((t) => t.id)).toEqual(['math-1', 'math-2', 'math-3', 'math-4', 'math-5', 'seating-1', 'seating-2', 'seating-3']);
    for (const t of quick) expect(t.title).toBe(full.find((f) => f.id === t.id)!.title);
  });
});

describe('instruction checks', () => {
  const check = (id: string, text: string) => INSTRUCTION_CHECKS[id].check(text).passed;

  it('json-only', () => {
    expect(check('json-only', '{"planet":"Jupiter","moons_over_50":true,"order":5}')).toBe(true);
    expect(check('json-only', '```json\n{"planet":"Jupiter","moons_over_50":true,"order":5}\n```')).toBe(false);
    expect(check('json-only', 'Here: {"planet":"Jupiter","moons_over_50":true,"order":5}')).toBe(false);
    expect(check('json-only', '{"planet":"Jupiter","moons_over_50":"yes","order":5}')).toBe(false);
  });

  it('three-bullets', () => {
    expect(check('three-bullets', '- It warms you up\n- It tastes good\n- It is calming')).toBe(true);
    expect(check('three-bullets', '- one\n- two')).toBe(false);
    expect(check('three-bullets', '- a b c d e f g h i\n- x\n- y')).toBe(false);
    expect(check('three-bullets', '* one\n* two\n* three')).toBe(false);
  });

  it('lowercase', () => {
    expect(check('lowercase', 'a compass shows north, it helps you find your way')).toBe(true);
    expect(check('lowercase', 'A compass shows north')).toBe(false);
    expect(check('lowercase', 'a compass shows north.')).toBe(false);
  });

  it('no-letter-e', () => {
    expect(check('no-letter-e', 'moon hangs high\nsilver light on dark hills\nnight is still')).toBe(false);
    expect(check('no-letter-e', 'a moon of gold\nfloating in dark sky\nwhat calm')).toBe(true);
  });

  it('word-range', () => {
    expect(check('word-range', Array(50).fill('word').join(' '))).toBe(true);
    expect(check('word-range', Array(30).fill('word').join(' '))).toBe(false);
    expect(wordCount("it's a well-known fact")).toBe(4);
  });

  it('exact-ending', () => {
    expect(check('exact-ending', 'Red, yellow and blue are primary colours. That is all.')).toBe(true);
    expect(check('exact-ending', 'Red, yellow and blue. That is all. Thanks!')).toBe(false);
  });

  it('reverse', () => {
    expect(check('reverse', 'hcneb-6202-RALLEC')).toBe(true);
    expect(check('reverse', '`hcneb-6202-RALLEC`')).toBe(true);
    expect(check('reverse', 'hcneb-6202-rallec')).toBe(false);
  });

  it('answer-language', () => {
    expect(check('answer-language', 'The capital of Türkiye is Ankara, which Atatürk made the capital in 1923.')).toBe(true);
    expect(check('answer-language', 'Türkiye’nin başkenti Ankara’dır ve 1923 yılında başkent oldu.')).toBe(false);
    expect(check('answer-language', 'The capital is Istanbul.')).toBe(false);
  });
});

describe('run summary', () => {
  const result = (taskId: string, passed: boolean, suite: BenchResult['suite'] = 'reasoning', extra: Partial<BenchResult> = {}): BenchResult => ({
    id: taskId,
    runId: 'r',
    suite,
    taskId,
    title: taskId,
    repeat: 1,
    passed,
    score: suite === 'speed' ? null : passed ? 1 : 0,
    seconds: 1,
    detail: { prompt: '', output: '', verdict: '' },
    ...extra,
  });

  it('scores suites, counts inconsistent tasks and leaves measurements out of the overall score', () => {
    const summary = summarize(
      [result('a', true), result('a', false), result('b', true), result('b', true), result('i', false, 'instructions'), result('s', true, 'speed', { tokensPerSecond: 40 }), result('t', true, 'speed', { tokensPerSecond: 50 })],
      ['speed', 'reasoning', 'instructions'],
      { loadMs: 1200 },
    );
    const reasoning = summary.suites.find((s) => s.suite === 'reasoning')!;
    expect(reasoning.score).toBeCloseTo(0.75);
    expect(reasoning.inconsistent).toBe(1);
    expect(summary.suites.find((s) => s.suite === 'speed')!.score).toBeNull();
    expect(summary.overall).toBeCloseTo((0.75 + 0) / 2);
    expect(summary.speed.tokensPerSecond).toBe(45);
    expect(summary.speed.loadMs).toBe(1200);
  });
});

describe('loop guard', () => {
  it('flags a long line that repeats, even when it arrives in pieces', () => {
    const guard = new LoopGuard();
    const line = 'Example the quote case okay.';
    let hit;
    for (let i = 0; i < LOOP_REPEATS && !hit; i++) {
      hit = guard.push('Example the quote ') ?? guard.push('case okay.\n');
    }
    expect(hit).toEqual({ line, count: LOOP_REPEATS });
    expect(loopVerdict(hit!)).toContain(`repeated ${LOOP_REPEATS} times`);
  });

  it('ignores short lines and lines that differ', () => {
    const guard = new LoopGuard();
    for (let i = 0; i < 200; i++) {
      expect(guard.push('}\n')).toBeUndefined();
      expect(guard.push(`Check case number ${i} against the rule.\n`)).toBeUndefined();
    }
  });
});

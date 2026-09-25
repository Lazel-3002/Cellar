/**
 * Reasoning: maths from the M6 solvers (exact answers, graded by value) and seating puzzles built here
 * and checked by trying every arrangement, so each has exactly one answer and none can be memorised.
 */
import { generateQuiz } from '@shared/math/quiz';
import { finalAnswer, gradeMath, Rng } from '../grading';
import { questionTask, type BenchTask, type Suite } from './types';

const MATH_COUNT = 10;
const PUZZLE_COUNT = 6;
/** Quick runs take the first of each. */
const QUICK_MATH = 5;
const QUICK_PUZZLES = 3;

const ANSWER_LINE = 'Work it out step by step. Finish with one last line in exactly this form:\nANSWER: <your answer>';

function mathTasks(seed: string): BenchTask[] {
  const quiz = generateQuiz({ seed: `${seed}:math`, count: MATH_COUNT, difficulty: 'hard', topic: 'mixed' });
  return quiz.questions.map((q, i) =>
    questionTask({
      id: `math-${i + 1}`,
      title: q.prompt.length > 70 ? `${q.prompt.slice(0, 68)}…` : q.prompt,
      // Only equations can have several solutions; saying "list every value" for √196 sent a model round in
      // circles for 40,000 characters over 14 against ±14.
      prompt: `${q.prompt}\n\nGive the exact answer (fractions, roots and π rather than decimals).${/solve|sin|cos/i.test(q.prompt) ? ' If there is more than one solution or value, give all of them, separated by commas.' : ''} ${ANSWER_LINE}`,
      expected: q.answer,
      check: (text) => gradeMath(q.answer, finalAnswer(text)),
    }),
  );
}

const NAMES = ['Ada', 'Bora', 'Cem', 'Deniz', 'Ece', 'Filiz', 'Gökay', 'Hale'];

type Clue = { text: string; holds: (seats: string[]) => boolean };

function clueCandidates(order: string[], rng: Rng): Clue[] {
  const at = (seats: string[], name: string) => seats.indexOf(name);
  const n = order.length;
  const clues: Clue[] = [];
  for (const a of order) {
    for (const b of order) {
      if (a === b) continue;
      const ia = at(order, a);
      const ib = at(order, b);
      if (ia < ib) clues.push({ text: `${a} sits somewhere to the left of ${b}.`, holds: (s) => at(s, a) < at(s, b) });
      if (ib - ia === 1) clues.push({ text: `${a} sits directly to the left of ${b}.`, holds: (s) => at(s, b) - at(s, a) === 1 });
      if (Math.abs(ia - ib) === 1 && a < b) clues.push({ text: `${a} and ${b} sit next to each other.`, holds: (s) => Math.abs(at(s, a) - at(s, b)) === 1 });
      if (Math.abs(ia - ib) > 1 && a < b) clues.push({ text: `${a} and ${b} do not sit next to each other.`, holds: (s) => Math.abs(at(s, a) - at(s, b)) > 1 });
    }
    const i = at(order, a);
    clues.push({ text: `${a} sits in seat ${i + 1}.`, holds: (s) => at(s, a) === i });
    const other = rng.pick([...Array(n).keys()].filter((k) => k !== i));
    clues.push({ text: `${a} does not sit in seat ${other + 1}.`, holds: (s) => at(s, a) !== other });
    if (i !== 0 && i !== n - 1) clues.push({ text: `${a} does not sit at either end.`, holds: (s) => at(s, a) !== 0 && at(s, a) !== n - 1 });
    else clues.push({ text: `${a} sits at one of the ends.`, holds: (s) => at(s, a) === 0 || at(s, a) === n - 1 });
  }
  return rng.shuffle(clues);
}

function permutations<T>(items: T[]): T[][] {
  if (items.length <= 1) return [items];
  return items.flatMap((item, i) => permutations([...items.slice(0, i), ...items.slice(i + 1)]).map((rest) => [item, ...rest]));
}

/** A seating puzzle with exactly one solution and no clue that could be left out. */
export function seatingPuzzle(seed: string, size: number): { names: string[]; order: string[]; clues: string[] } {
  const rng = new Rng(seed);
  const names = rng.shuffle(NAMES).slice(0, size).sort();
  const order = rng.shuffle(names);
  const all = permutations(names);
  const solutions = (clues: Clue[]) => all.filter((p) => clues.every((c) => c.holds(p)));
  // Add clues until one arrangement is left, preferring ones that do not give a seat away.
  const candidates = clueCandidates(order, rng).sort((x, y) => Number(/sits in seat/.test(x.text)) - Number(/sits in seat/.test(y.text)));
  const chosen: Clue[] = [];
  for (const clue of candidates) {
    if (solutions(chosen).length === 1) break;
    const before = solutions(chosen).length;
    if (solutions([...chosen, clue]).length < before) chosen.push(clue);
  }
  // Drop clues that are not needed, so every clue matters.
  for (let i = chosen.length - 1; i >= 0; i--) {
    const without = chosen.filter((_, k) => k !== i);
    if (solutions(without).length === 1) chosen.splice(i, 1);
  }
  const left = solutions(chosen);
  if (left.length !== 1 || left[0].join() !== order.join()) throw new Error('Puzzle generation failed.');
  return { names, order, clues: rng.shuffle(chosen.map((c) => c.text)) };
}

function puzzleTasks(seed: string): BenchTask[] {
  return Array.from({ length: PUZZLE_COUNT }, (_, i) => {
    const size = i < 2 ? 4 : 5;
    const puzzle = seatingPuzzle(`${seed}:seat:${i}`, size);
    const prompt =
      `${puzzle.names.join(', ')} sit in a row of ${size} seats, numbered 1 to ${size} from left to right, one person per seat.\n\n` +
      puzzle.clues.map((c) => `- ${c}`).join('\n') +
      `\n\nWho sits in each seat? ${ANSWER_LINE.replace('<your answer>', '<the names from seat 1 to seat ' + size + ', separated by commas>')}`;
    return questionTask({
      id: `seating-${i + 1}`,
      title: `Seating puzzle ${i + 1} (${size} people, ${puzzle.clues.length} clues)`,
      prompt,
      expected: puzzle.order.join(', '),
      check: (text) => gradeSeating(puzzle.order, text),
    });
  });
}

/** Grades the names from seat 1 onwards on the ANSWER line ("Seat 1: Ada, …" and arrows are fine). */
export function gradeSeating(order: string[], text: string): { passed: boolean; verdict: string } {
  const answer = finalAnswer(text);
  if (!answer) return { passed: false, verdict: 'No final "ANSWER:" line.' };
  const given = answer
    .replace(/seat\s*\d+\s*[:=-]?\s*/gi, '')
    .split(/,|→|->|\s+-\s+/)
    .map((s) => s.replace(/[^\p{L}]/gu, ''))
    .filter(Boolean);
  const passed = given.length === order.length && given.every((name, k) => name.toLocaleLowerCase('tr') === order[k].toLocaleLowerCase('tr'));
  return { passed, verdict: passed ? 'Right order.' : `Expected ${order.join(', ')}, got "${answer}".` };
}

export const reasoningSuite: Suite = {
  info: {
    id: 'reasoning',
    title: 'Reasoning',
    description: 'Multi-step maths from Cellar’s own solvers (graded by value) and seating puzzles with exactly one answer.',
  },
  tasks: (seed, mode) =>
    mode === 'quick' ? [...mathTasks(seed).slice(0, QUICK_MATH), ...puzzleTasks(seed).slice(0, QUICK_PUZZLES)] : [...mathTasks(seed), ...puzzleTasks(seed)],
};

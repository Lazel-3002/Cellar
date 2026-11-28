/**
 * Computer use with a decision model: a small model that does not write text but picks one of the
 * options it is given, with a probability for each (llama.cpp's `POST /v1/systemone`). Here is what
 * it is asked and how its answer is read; the loop that clicks is `main/computer/quick.ts`.
 */
import type { ScreenElement, ScreenRect } from './types/computer';

/** Who picks each computer-use step: the chat model, the chat model with the decision model's help, or the decision model alone. */
export type DecisionMode = 'llm' | 'hybrid' | 'decision';

/** The first llama.cpp build with `/v1/systemone`. */
export const DECISION_MIN_BUILD = 11429;

/** Options in one question. Some decision models stop at 52, so longer lists go in several questions and a final round. */
export const OPTIONS_PER_QUESTION = 40;
/**
 * Characters of options in one question. A question with its options must fit the server's batch
 * (1024 tokens): long control names are split into more groups instead.
 */
export const CHARS_PER_QUESTION = 2000;
/** How many of each group's best options go on to the final round. */
const FINALISTS_PER_QUESTION = 3;
/** The goal counts as reached from this probability on. */
export const DONE_AT = 0.85;

export type DecisionAction =
  | { kind: 'click'; element: ScreenElement }
  | { kind: 'type'; text: string }
  | { kind: 'enter' }
  | { kind: 'scroll'; direction: 'up' | 'down' }
  | { kind: 'wait' }
  | { kind: 'stuck' };

export interface DecisionOption {
  key: string;
  label: string;
  action: DecisionAction;
}

export type DecisionQuestion =
  | { type: 'choice'; instructions: string; criteria: Record<string, string> }
  | { type: 'noul'; instructions: string };

export interface DecisionAnswer {
  type?: string;
  choice?: string;
  probabilities?: Record<string, number>;
  confidence?: number | null;
  noul?: number;
}

export type AskDecision = (state: unknown, questions: Record<string, DecisionQuestion>) => Promise<Record<string, DecisionAnswer>>;

export interface Choice {
  option: DecisionOption;
  /** Probability of the picked option among the ones it was ranked against (0–1). */
  probability: number;
  /** Probability that the goal is already reached (0–1). */
  done: number;
  /** Requests it took. */
  rounds: number;
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

function place(rect: ScreenRect, display: ScreenRect | null): string {
  if (!display || !display.w || !display.h) return '';
  const col = Math.min(2, Math.max(0, Math.floor(((rect.x + rect.w / 2 - display.x) / display.w) * 3)));
  const row = Math.min(2, Math.max(0, Math.floor(((rect.y + rect.h / 2 - display.y) / display.h) * 3)));
  const name = `${['top', 'middle', 'bottom'][row]} ${['left', 'center', 'right'][col]}`;
  return name === 'middle center' ? 'center' : name;
}

export function elementLabel(e: ScreenElement, display: ScreenRect | null = null): string {
  const value = e.value && e.value !== e.name ? ` holding "${clip(e.value, 40)}"` : '';
  const state = e.state ? ` (${e.state})` : '';
  const at = place(e.rect, display);
  return `${e.role} "${clip(e.name, 80)}"${value}${state}${e.focused ? ' (focused)' : ''}${at ? `, ${at}` : ''}`;
}

/**
 * The clickable options. Controls without a name are left out: neither the model nor Cellar's risk
 * check can tell what they do. So are disabled ones and password fields.
 */
export function elementOptions(elements: ScreenElement[], display: ScreenRect | null): DecisionOption[] {
  return elements
    .filter((e) => e.enabled && !e.password && e.name.trim())
    .map((e) => ({ key: `e${e.n}`, label: `Click ${elementLabel(e, display)}`, action: { kind: 'click', element: e } }));
}

/** The things to do besides clicking. Enter is only offered right after typing. */
export function otherOptions(o: { texts: string[]; justTyped: boolean }): DecisionOption[] {
  return [
    ...o.texts.map((text, i): DecisionOption => ({ key: `type${i + 1}`, label: `Type "${clip(text, 80)}" into the focused field`, action: { kind: 'type', text } })),
    ...(o.justTyped ? [{ key: 'enter', label: 'Press Enter to submit what was just typed', action: { kind: 'enter' } } satisfies DecisionOption] : []),
    { key: 'scroll_down', label: 'Scroll down to see more', action: { kind: 'scroll', direction: 'down' } },
    { key: 'scroll_up', label: 'Scroll up', action: { kind: 'scroll', direction: 'up' } },
    { key: 'wait', label: 'Wait: something is still loading', action: { kind: 'wait' } },
    { key: 'stuck', label: 'None of these helps: the goal needs new text, a plan, or something not on screen', action: { kind: 'stuck' } },
  ];
}

/** Text in quotes in a request is what may be typed when no chat model is there to write it. */
export function quotedTexts(request: string): string[] {
  const found = [...request.matchAll(/"([^"\n]{1,200})"|“([^”\n]{1,200})”/g)].map((m) => (m[1] ?? m[2]).trim()).filter(Boolean);
  return [...new Set(found)].slice(0, 5);
}

const WHICH = 'Which single action is the best next step toward the goal in the state?';
const DONE = 'Has the goal in the state already been fully reached on this screen?';
const NONE = 'none';

const criteria = (options: DecisionOption[]) => Object.fromEntries(options.map((o) => [o.key, o.label]));

const chars = (options: DecisionOption[]) => options.reduce((sum, o) => sum + o.key.length + o.label.length, 0);

/** Options in their order, cut into groups that stay within both limits (one slot is left for "none"). */
function inGroups(options: DecisionOption[]): DecisionOption[][] {
  const groups: DecisionOption[][] = [];
  for (const option of options) {
    const group = groups[groups.length - 1];
    if (group && group.length < OPTIONS_PER_QUESTION - 1 && chars(group) + chars([option]) <= CHARS_PER_QUESTION) group.push(option);
    else groups.push([option]);
  }
  return groups;
}

/** The option with the highest probability among `options`, or the model's own pick when it sends no probabilities. */
function ranked(answer: DecisionAnswer | undefined, options: DecisionOption[]): { option: DecisionOption; probability: number }[] {
  if (!answer) return [];
  const p = answer.probabilities ?? (answer.choice ? { [answer.choice]: answer.confidence ?? 1 } : {});
  return options
    .filter((o) => Number.isFinite(p[o.key]))
    .map((option) => ({ option, probability: p[option.key] }))
    .sort((a, b) => b.probability - a.probability);
}

/**
 * One decision. A short list is one question. A long one is asked in groups (each may answer "none
 * of these"), then the best of each group meet the other actions in a final question.
 */
export async function decide(ask: AskDecision, state: unknown, clicks: DecisionOption[], others: DecisionOption[]): Promise<Choice> {
  const done: DecisionQuestion = { type: 'noul', instructions: DONE };
  let finalists = [...clicks, ...others];
  let doneP: number | undefined;
  let rounds = 0;
  if (finalists.length > OPTIONS_PER_QUESTION || chars(finalists) > CHARS_PER_QUESTION) {
    const questions: Record<string, DecisionQuestion> = { done };
    const groups = inGroups(clicks);
    groups.forEach((group, i) => {
      questions[`group${i}`] = { type: 'choice', instructions: WHICH, criteria: { ...criteria(group), [NONE]: 'None of the controls in this list helps' } };
    });
    const answers = await ask(state, questions);
    rounds++;
    doneP = answers.done?.noul;
    const best = groups.flatMap((group, i) => ranked(answers[`group${i}`], group).slice(0, FINALISTS_PER_QUESTION));
    const through: DecisionOption[] = [];
    for (const { option } of best.sort((a, b) => b.probability - a.probability)) {
      if (through.length + others.length < OPTIONS_PER_QUESTION && chars([...through, option, ...others]) <= CHARS_PER_QUESTION) through.push(option);
    }
    finalists = [...through, ...others];
  }
  const questions: Record<string, DecisionQuestion> = { action: { type: 'choice', instructions: WHICH, criteria: criteria(finalists) } };
  if (doneP === undefined) questions.done = done;
  const answers = await ask(state, questions);
  rounds++;
  const top = ranked(answers.action, finalists)[0];
  if (!top) throw new Error('The decision model sent no usable answer.');
  return { ...top, done: doneP ?? answers.done?.noul ?? 0, rounds };
}

/** What stays the same when a step changed nothing: the window and what its controls say. */
export function screenSignature(title: string, elements: ScreenElement[], texts: string[] = []): string {
  return JSON.stringify([title, texts, elements.map((e) => [e.role, e.name, e.value ?? '', e.state ?? '', e.focused])]);
}

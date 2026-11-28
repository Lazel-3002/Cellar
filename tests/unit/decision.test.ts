import { describe, expect, it } from 'vitest';
import {
  CHARS_PER_QUESTION,
  decide,
  elementOptions,
  OPTIONS_PER_QUESTION,
  otherOptions,
  quotedTexts,
  type AskDecision,
  type DecisionQuestion,
} from '../../src/shared/decision';
import type { ScreenElement } from '../../src/shared/types/computer';
import type { ComputerSession } from '../../src/main/computer/controller';
import { quickClicks, type QuickScreen } from '../../src/main/computer/quick';

const el = (n: number, name: string, patch: Partial<ScreenElement> = {}): ScreenElement => ({
  n,
  role: 'button',
  name,
  rect: { x: 10, y: 10 * n, w: 40, h: 8 },
  focused: false,
  enabled: true,
  password: false,
  window: 1,
  ...patch,
});

/** A decision model that always prefers the option whose label contains `want()`. */
function model(want: () => string, o: { sure?: number; done?: () => number; seen?: Record<string, DecisionQuestion>[] } = {}): AskDecision {
  return async (_state, questions) => {
    o.seen?.push(questions);
    return Object.fromEntries(
      Object.entries(questions).map(([name, q]) => {
        if (q.type === 'noul') return [name, { type: 'noul', noul: o.done?.() ?? 0.05 }];
        const keys = Object.keys(q.criteria);
        const hit = keys.find((k) => q.criteria[k].includes(want())) ?? (keys.includes('none') ? 'none' : 'stuck');
        const sure = o.sure ?? 0.9;
        return [name, { type: 'choice', choice: hit, probabilities: Object.fromEntries(keys.map((k) => [k, k === hit ? sure : (1 - sure) / (keys.length - 1)])) }];
      }),
    );
  };
}

describe('decision options', () => {
  it('keeps every question short enough when control names are long', async () => {
    const elements = Array.from({ length: 150 }, (_, i) => el(i + 1, `Quarterly financial report for the northern region, revision ${i + 1}, final copy`));
    const seen: Record<string, DecisionQuestion>[] = [];
    const choice = await decide(model(() => 'revision 137,', { seen }), {}, elementOptions(elements, null), otherOptions({ texts: [], justTyped: false }));
    expect(choice.option.key).toBe('e137');
    for (const request of seen) {
      for (const q of Object.values(request)) {
        // "none" is the one option added on top of a group.
        if (q.type === 'choice') expect(Object.entries(q.criteria).filter(([k]) => k !== 'none').join('').length).toBeLessThanOrEqual(CHARS_PER_QUESTION + 200);
      }
    }
  });

  it('leaves out controls that cannot be judged or must not be touched', () => {
    const options = elementOptions([el(1, 'Open'), el(2, ''), el(3, 'Off', { enabled: false }), el(4, 'Password', { password: true })], null);
    expect(options.map((o) => o.key)).toEqual(['e1']);
  });

  it('offers Enter only after typing', () => {
    expect(otherOptions({ texts: [], justTyped: false }).map((o) => o.key)).not.toContain('enter');
    expect(otherOptions({ texts: ['hi'], justTyped: true }).map((o) => o.key)).toEqual(expect.arrayContaining(['enter', 'type1']));
  });

  it('takes quoted text from a request', () => {
    expect(quotedTexts('make a folder called "Photos" then “2026”, not Music')).toEqual(['Photos', '2026']);
  });

  it('asks a long list in groups and then a final round, within the option limit', async () => {
    const elements = Array.from({ length: 150 }, (_, i) => el(i + 1, `Item ${i + 1}`));
    const seen: Record<string, DecisionQuestion>[] = [];
    const choice = await decide(model(() => '"Item 137"', { seen }), {}, elementOptions(elements, null), otherOptions({ texts: [], justTyped: false }));
    expect(choice.option.key).toBe('e137');
    expect(choice.rounds).toBe(2);
    for (const request of seen) {
      for (const q of Object.values(request)) if (q.type === 'choice') expect(Object.keys(q.criteria).length).toBeLessThanOrEqual(OPTIONS_PER_QUESTION);
    }
  });
});

interface Fake {
  screen: QuickScreen;
  clicked: string[];
  typed: string[];
}

/** A screen whose controls come from `pages[page]`; clicking moves to the next page. */
function fakeScreen(pages: ScreenElement[][], o: { advance?: boolean } = {}): Fake {
  let page = 0;
  const clicked: string[] = [];
  const typed: string[] = [];
  const current = () => pages[Math.min(page, pages.length - 1)];
  const screen = {
    checkIn: async () => false,
    status: () => undefined,
    survey: async () => ({ title: `Page ${page}`, elements: current(), texts: [], blocked: null }),
    target: async (_s: ComputerSession, spec: { element?: number }) => {
      const e = current().find((x) => x.n === spec.element)!;
      return { x: 0, y: 0, label: e.name, name: e.name, process: 'app', title: 'app', password: false, cellar: false };
    },
    click: async (_s: ComputerSession, t: { name: string }) => {
      clicked.push(t.name);
      if (o.advance !== false) page++;
    },
    type: async (_s: ComputerSession, text: string) => {
      typed.push(text);
      page++;
    },
    keys: async () => 'Enter',
    scroll: async () => undefined,
  } as unknown as QuickScreen;
  return { screen, clicked, typed };
}

const run = (fake: Fake, ask: AskDecision, patch: Partial<Parameters<typeof quickClicks>[0]> = {}) =>
  quickClicks({
    screen: fake.screen,
    session: { display: null } as unknown as ComputerSession,
    ask,
    goal: 'open sound settings',
    texts: [],
    maxSteps: 10,
    minProbability: 0.4,
    signal: new AbortController().signal,
    settleMs: 0,
    ...patch,
  });

describe('quick clicks', () => {
  it('clicks until the goal is reached', async () => {
    const fake = fakeScreen([[el(1, 'System')], [el(1, 'Sound')], [el(1, 'Volume')]]);
    let asked = 0;
    const result = await run(
      fake,
      model(() => (fake.clicked.length ? 'Sound' : 'System'), { done: () => (++asked > 2 ? 0.95 : 0.1) }),
    );
    expect(result.end).toBe('done');
    expect(fake.clicked).toEqual(['System', 'Sound']);
  });

  it('does not act when it is not sure enough', async () => {
    const fake = fakeScreen([[el(1, 'System')]]);
    const result = await run(fake, model(() => 'System', { sure: 0.2 }));
    expect(result.end).toBe('unsure');
    expect(fake.clicked).toEqual([]);
  });

  it('never sends, pays or deletes', async () => {
    const fake = fakeScreen([[el(1, 'Delete')]]);
    const result = await run(fake, model(() => 'Delete'));
    expect(result.end).toBe('risky');
    expect(fake.clicked).toEqual([]);
  });

  it('stops when a step changes nothing', async () => {
    const fake = fakeScreen([[el(1, 'System')]], { advance: false });
    const result = await run(fake, model(() => 'System'));
    expect(result.end).toBe('unchanged');
    expect(fake.clicked).toEqual(['System']);
  });

  it('types only the texts it was given, once each', async () => {
    const fake = fakeScreen([[el(1, 'Name', { role: 'text field', focused: true })], [el(1, 'Name')]]);
    const result = await run(fake, model(() => 'Type "Photos"'), { texts: ['Photos'] });
    expect(fake.typed).toEqual(['Photos']);
    expect(result.end).toBe('stuck');
  });

  it('sends nothing to the model when a blocked app is in front', async () => {
    const fake = fakeScreen([[]]);
    fake.screen.survey = async () => ({ title: 'KeePass', elements: [], texts: [], blocked: 'KeePass' });
    const result = await run(fake, async () => {
      throw new Error('must not be asked');
    });
    expect(result.end).toBe('blocked');
  });
});

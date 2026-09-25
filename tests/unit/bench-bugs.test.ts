import { describe, expect, it } from 'vitest';
import { BUG_CASES, bugLineNumbers, bugPrompt, gradeBug, bugsSuite } from '../../src/main/bench/suites/bugs';

const byId = (id: string) => BUG_CASES.find((c) => c.id === id)!;

/** Runs a case's snippet with the given helpers in scope and returns the named function. */
function load<T = (...args: never[]) => unknown>(id: string, name: string, scope: Record<string, unknown> = {}): T {
  const keys = Object.keys(scope);
  return new Function(...keys, `${byId(id).code}\nreturn ${name};`)(...keys.map((k) => scope[k])) as T;
}

describe('bug hunting cases', () => {
  it('has bugs, correct code and claims both ways; Quick is three bugs, two correct, one claim', () => {
    const kinds = (list: typeof BUG_CASES) => list.map((c) => (c.kind === 'claim' ? `claim-${c.claimTrue}` : c.kind));
    expect(kinds(BUG_CASES).filter((k) => k === 'bug').length).toBeGreaterThanOrEqual(9);
    expect(kinds(BUG_CASES).filter((k) => k === 'clean').length).toBeGreaterThanOrEqual(4);
    expect(kinds(BUG_CASES)).toContain('claim-true');
    expect(kinds(BUG_CASES)).toContain('claim-false');
    const quick = bugsSuite.tasks('v1', 'quick').map((t) => byId(t.id).kind).sort();
    expect(quick).toEqual(['bug', 'bug', 'bug', 'claim', 'clean', 'clean']);
  });

  it('every bug names lines that exist, and prompts number the lines', () => {
    for (const c of BUG_CASES.filter((x) => x.kind === 'bug')) expect(bugLineNumbers(c).length, c.id).toBeGreaterThan(0);
    expect(bugPrompt(byId('percent'))).toContain(' 4 |   return Math.round(done / total) * 100;');
    expect(bugLineNumbers(byId('percent'))).toEqual([4]);
  });
});

describe('the bugs are real bugs', () => {
  it('filename-regex eats letters', () => {
    const safeFileName = load<(t: string, e: string) => string>('filename-regex', 'safeFileName');
    expect(safeFileName('Sunset 2026', 'png')).not.toBe('Sunset 2026.png');
  });

  it('async-foreach reports before anything is saved', async () => {
    const saveAll = load<(n: unknown[], s: unknown) => Promise<string>>('async-foreach', 'saveAll');
    const store = { put: () => new Promise((r) => setTimeout(r, 5)) };
    expect(await saveAll([{ id: 1 }, { id: 2 }], store)).toBe('0 notes saved');
  });

  it('page-slice drops the last item of every page', () => {
    const pageOf = load<(i: number[], p: number, s: number) => number[]>('page-slice', 'pageOf');
    expect(pageOf([1, 2, 3, 4, 5, 6], 0, 3)).toEqual([1, 2]);
  });

  it('fraction-division divides left to right', () => {
    const solve = (expr: string) => Function(`return (${expr});`)() as number;
    const fractionDivision = load<(a: number, b: number, c: number, d: number) => { answer: number }>('fraction-division', 'fractionDivision', { solve });
    expect(fractionDivision(1, 9, 7, 11).answer).toBeCloseTo(1 / 693);
    expect(fractionDivision(1, 9, 7, 11).answer).not.toBeCloseTo(11 / 63);
  });

  it('scheduler-rows starts a task that was turned off meanwhile', async () => {
    const tasks = [{ id: 'a', enabled: 1 }, { id: 'b', enabled: 1 }];
    const started: string[] = [];
    const db = { all: () => tasks.filter((t) => t.enabled).map((t) => ({ ...t })), run: () => undefined };
    const startTask = async (row: { id: string }) => {
      started.push(row.id);
      if (row.id === 'a') tasks[1].enabled = 0; // the user turns b off while a starts
    };
    const tick = load<(now: number) => Promise<void>>('scheduler-rows', 'tick', { db, running: new Set(), nextRun: () => 0, startTask });
    await tick(1);
    expect(started).toEqual(['a', 'b']);
  });

  it('viz-fence rejects a title attribute', () => {
    const isVizFence = load<(s: string) => boolean>('viz-fence', 'isVizFence');
    expect(isVizFence('html viz')).toBe(true);
    expect(isVizFence('html viz title="Sales"')).toBe(false);
  });

  it('stale-list returns the list from before the header was read', async () => {
    let headerRead = false;
    let fresh = [{ id: 'm', tools: false }];
    const cached = fresh;
    const index = { get: () => ({ headerRead }) };
    const modelList = { cached: () => cached, fresh: () => fresh };
    const sleep = async () => {
      headerRead = true;
      fresh = [{ id: 'm', tools: true }];
    };
    const readyModel = load<(id: string) => Promise<{ tools: boolean }>>('stale-list', 'readyModel', { index, modelList, sleep });
    expect((await readyModel('m')).tools).toBe(false);
  });

  it('percent rounds before scaling', () => {
    const percent = load<(d: number, t: number) => number>('percent', 'percent');
    expect(percent(3, 8)).toBe(0);
  });

  it('global-regex alternates true and false', () => {
    const mentionsIssue = load<(m: string) => boolean>('global-regex', 'mentionsIssue');
    expect([mentionsIssue('fixes #42'), mentionsIssue('fixes #42')]).toEqual([true, false]);
  });

  it('holiday-date is a month off', () => {
    const holiday = load<(y: number, m: number, d: number) => string>('holiday-date', 'holiday');
    expect(holiday(2026, 10, 29)).not.toBe('2026-10-29');
  });
});

describe('the correct code is correct', () => {
  it('serial-queue runs jobs one at a time, survives a failure and hands the error to its caller', async () => {
    const serial = load<(id: string, work: () => Promise<unknown>) => Promise<unknown>>('serial-queue', 'serial');
    const order: string[] = [];
    const job = (name: string, fail = false) => async () => {
      order.push(`start ${name}`);
      await new Promise((r) => setTimeout(r, 5));
      order.push(`end ${name}`);
      if (fail) throw new Error(name);
      return name;
    };
    const a = serial('c', job('a', true));
    const b = serial('c', job('b'));
    await expect(a).rejects.toThrow('a');
    await expect(b).resolves.toBe('b');
    expect(order).toEqual(['start a', 'end a', 'start b', 'end b']);
  });

  it('chunk, the cache and the pointer code do what their comments say', async () => {
    const chunk = load<(i: number[], n: number) => number[][]>('chunk', 'chunk');
    expect(chunk([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
    expect(chunk([], 3)).toEqual([]);
    const createCache = load<(c: number) => { get: (k: string) => unknown; set: (k: string, v: unknown) => void }>('lru-clean', 'createCache');
    const cache = createCache(2);
    cache.set('a', 1);
    cache.set('b', 2);
    cache.get('a');
    cache.set('c', 3);
    expect([cache.get('a'), cache.get('b'), cache.get('c')]).toEqual([1, undefined, 3]);
    const helper = { cursor: () => Promise.reject(new Error('crashed')) };
    const settled = load<(s: { lastCursor: unknown }) => Promise<void>>('cursor', 'settled', { helper });
    const session = { lastCursor: { x: 1, y: 1 } as unknown };
    await settled(session);
    expect(session.lastCursor).toBeNull();
  });
});

describe('grading', () => {
  it('bugs need the right line; correct code needs NO BUG; claims need the right verdict', () => {
    expect(gradeBug(byId('percent'), 'The rounding happens first.\nANSWER: LINE 4').passed).toBe(true);
    expect(gradeBug(byId('percent'), 'ANSWER: LINE 3').passed).toBe(false);
    expect(gradeBug(byId('percent'), 'ANSWER: NO BUG').passed).toBe(false);
    expect(gradeBug(byId('chunk'), 'Looks right.\n**ANSWER: NO BUG**').passed).toBe(true);
    expect(gradeBug(byId('chunk'), 'ANSWER: LINE 4').passed).toBe(false);
    expect(gradeBug(byId('claim-queue-loops'), 'ANSWER: NO').passed).toBe(true);
    expect(gradeBug(byId('claim-queue-loops'), 'ANSWER: YES').passed).toBe(false);
    expect(gradeBug(byId('claim-filename'), 'ANSWER: YES').passed).toBe(true);
    expect(gradeBug(byId('async-foreach'), 'ANSWER: LINE 8').passed).toBe(true);
    expect(gradeBug(byId('scheduler-rows'), 'ANSWER: LINE 5').passed).toBe(true);
  });
});

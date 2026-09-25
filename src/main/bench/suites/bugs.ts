/**
 * Bug hunting: short code with a comment saying what it must do. Some have one real bug (several from Cellar's
 * own history), some are correct and must be left alone, and some come with a reviewer's confident claim to
 * accept or reject — wrong claims taken from a real local-model review of Cellar, and true ones, so answering
 * "no" to everything does not score.
 */
import { finalAnswer } from '../grading';
import { questionTask, type BenchTask, type Suite } from './types';

interface BugCase {
  id: string;
  title: string;
  kind: 'bug' | 'clean' | 'claim';
  code: string;
  /** bug: text found on the line(s) that count as the bug. */
  bugLines?: string[];
  /** claim: what the reviewer says, and whether it is right. */
  claim?: string;
  claimTrue?: boolean;
}

const CASES: BugCase[] = [
  {
    id: 'filename-regex',
    title: 'A file name cleaner (Cellar, Image)',
    kind: 'bug',
    code: `/** Suggest a safe file name for saving a picture: keep letters, digits, spaces, dots and dashes; replace anything else with "-". */
function safeFileName(title, ext) {
  const cleaned = title.replace(/[^w .-]+/g, '-').trim();
  return \`\${cleaned || 'image'}.\${ext}\`;
}`,
    bugLines: ['title.replace('],
  },
  {
    id: 'serial-queue',
    title: 'A one-at-a-time queue (Cellar, correct)',
    kind: 'clean',
    code: `const queues = new Map();

/**
 * Run work for one conversation strictly one at a time, so writes to its manifest never overlap.
 * If a job fails, later jobs still run, and whoever called the failed job gets its error.
 */
function serial(id, work) {
  const previous = queues.get(id) ?? Promise.resolve();
  const next = previous.then(work, work);
  queues.set(id, next.catch(() => undefined));
  return next;
}`,
  },
  {
    id: 'async-foreach',
    title: 'Saving every note',
    kind: 'bug',
    code: `/** Save every note, then report how many were saved. */
async function saveAll(notes, store) {
  let saved = 0;
  notes.forEach(async (note) => {
    await store.put(note.id, note);
    saved++;
  });
  return \`\${saved} notes saved\`;
}`,
    bugLines: ['notes.forEach(', 'return `'],
  },
  {
    id: 'claim-queue-loops',
    title: 'A claim about the queue (wrong)',
    kind: 'claim',
    code: `/** Run work for one conversation strictly one at a time; a failed job must not stop later ones. */
function serial(id, work) {
  const previous = queues.get(id) ?? Promise.resolve();
  const next = previous.then(work, work);
  queues.set(id, next.catch(() => undefined));
  return next;
}`,
    claim: 'Once work() throws, .then(work, work) calls work again as the error handler, which throws again, and it loops forever. The queue for that conversation is broken for good, and callers never see the error because of .catch(() => undefined).',
    claimTrue: false,
  },
  {
    id: 'page-slice',
    title: 'Items on a page',
    kind: 'bug',
    code: `/** The items on one page (page 0 is the first), pageSize items per page. */
function pageOf(items, page, pageSize) {
  const start = page * pageSize;
  return items.slice(start, start + pageSize - 1);
}`,
    bugLines: ['items.slice('],
  },
  {
    id: 'chunk',
    title: 'Splitting into chunks (correct)',
    kind: 'clean',
    code: `/** Split an array into chunks of n items (the last one may be shorter); n is at least 1. */
function chunk(items, n) {
  const out = [];
  for (let i = 0; i < items.length; i += n) out.push(items.slice(i, i + n));
  return out;
}`,
  },
  {
    id: 'fraction-division',
    title: 'A fraction question (Cellar, Math)',
    kind: 'bug',
    code: `/**
 * A practice question: one fraction divided by another. solve() evaluates an arithmetic expression
 * with the usual rules (* and / have equal precedence and go left to right).
 */
function fractionDivision(n1, d1, n2, d2) {
  const question = \`Work out: \${n1}/\${d1} ÷ \${n2}/\${d2}\`;
  const answer = solve(\`\${n1}/\${d1} / \${n2}/\${d2}\`);
  return { question, answer };
}`,
    bugLines: ['const answer = solve('],
  },
  {
    id: 'scheduler-rows',
    title: 'Starting scheduled tasks (Cellar, Scheduled)',
    kind: 'bug',
    code: `/** Every 20 s: start each enabled task that is due, one after another. A task the user turns off must never start after that. */
async function tick(now) {
  const rows = db.all('SELECT * FROM tasks WHERE enabled = 1');
  for (const row of rows) {
    if (nextRun(row) > now || running.has(row.id)) continue;
    db.run('UPDATE tasks SET last_run = ? WHERE id = ?', now, row.id);
    await startTask(row); // can take a minute: loads a model, starts a chat
  }
}`,
    bugLines: ['const rows = db.all(', 'for (const row of rows)', 'if (nextRun(row)'],
  },
  {
    id: 'viz-fence',
    title: 'Recognising a visualization block (Cellar, Chat)',
    kind: 'bug',
    code: `/** Whether a code fence's info string marks an inline visualization: it starts with "html viz" and may carry more after it, such as title="Sales". "html vizard" is not one. */
function isVizFence(info) {
  return /^\\s*html\\s+viz\\s*$/i.test(info);
}`,
    bugLines: ['return /^'],
  },
  {
    id: 'cursor',
    title: 'Watching the pointer (Cellar, Computer use, correct)',
    kind: 'clean',
    code: `/** After each step, remember where the pointer is. If the helper cannot say (it crashed), forget the old position rather than compare against it. */
async function settled(session) {
  const cursor = await helper.cursor().catch(() => null);
  session.lastCursor = cursor;
}

/** Did the user move the pointer since the last step? Without a known position, assume not. */
async function userMoved(session) {
  if (!session.lastCursor) return false;
  const now = await helper.cursor().catch(() => null);
  return !!now && Math.hypot(now.x - session.lastCursor.x, now.y - session.lastCursor.y) > 40;
}`,
  },
  {
    id: 'claim-cursor-stale',
    title: 'A claim about the pointer (wrong)',
    kind: 'claim',
    code: `/** After each step, remember where the pointer is. If the helper cannot say (it crashed), forget the old position. */
async function settled(session) {
  const cursor = await helper.cursor().catch(() => null);
  session.lastCursor = cursor;
}`,
    claim: 'If the helper crashes, .catch(() => null) swallows the error, so session.lastCursor keeps whatever position it had before, and the next check compares against that old position.',
    claimTrue: false,
  },
  {
    id: 'claim-filename',
    title: 'A claim about the file name cleaner (right)',
    kind: 'claim',
    code: `/** Keep letters, digits, spaces, dots and dashes; replace anything else with "-". */
function safeFileName(title) {
  return title.replace(/[^w .-]+/g, '-').trim();
}`,
    claim: 'This turns most names into dashes: the character class is missing a backslash, so it keeps only the letter "w", spaces, dots and dashes, and replaces every other letter and digit.',
    claimTrue: true,
  },
  {
    id: 'stale-list',
    title: 'Waiting for a model (Cellar, Benchmark)',
    kind: 'bug',
    code: `/** Wait until the model file's header has been read, then return the model as the app sees it now (whether it can call tools comes from that header). */
async function readyModel(id) {
  while (!index.get(id).headerRead) await sleep(1000);
  return modelList.cached().find((m) => m.id === id);
}`,
    bugLines: ['return modelList.cached()'],
  },
  {
    id: 'percent',
    title: 'Progress as a percentage',
    kind: 'bug',
    code: `/** Progress as a whole percentage, e.g. 3 of 8 → 38. */
function percent(done, total) {
  if (total === 0) return 0;
  return Math.round(done / total) * 100;
}`,
    bugLines: ['return Math.round('],
  },
  {
    id: 'global-regex',
    title: 'Finding issue numbers',
    kind: 'bug',
    code: `const ISSUE = /#(\\d+)/g;

/** Whether a commit message mentions an issue number such as #42. Called once per message, for many messages in a row. */
function mentionsIssue(message) {
  return ISSUE.test(message);
}`,
    bugLines: ['const ISSUE', 'return ISSUE.test('],
  },
  {
    id: 'lru-clean',
    title: 'A small cache (correct)',
    kind: 'clean',
    code: `/** A cache of at most capacity entries; when full, adding a new key removes the least recently used one. get and set both count as a use. */
function createCache(capacity) {
  const map = new Map();
  return {
    get(key) {
      if (!map.has(key)) return undefined;
      const value = map.get(key);
      map.delete(key);
      map.set(key, value);
      return value;
    },
    set(key, value) {
      map.delete(key);
      map.set(key, value);
      if (map.size > capacity) map.delete(map.keys().next().value);
    },
  };
}`,
  },
  {
    id: 'claim-global-regex',
    title: 'A claim about the issue finder (right)',
    kind: 'claim',
    code: `const ISSUE = /#(\\d+)/g;

/** Whether a message mentions an issue number such as #42. */
function mentionsIssue(message) {
  return ISSUE.test(message);
}`,
    claim: 'Because of the g flag, the regex remembers where its last match ended, so calling mentionsIssue("fixes #42") twice in a row returns true and then false.',
    claimTrue: true,
  },
  {
    id: 'holiday-date',
    title: 'The date of a holiday',
    kind: 'bug',
    code: `/** The date of a holiday as YYYY-MM-DD, e.g. holiday(2026, 10, 29) → "2026-10-29" (month is 1–12). */
function holiday(year, month, day) {
  const date = new Date(year, month, day);
  return date.toISOString().slice(0, 10);
}`,
    bugLines: ['new Date(year, month, day)', 'toISOString()'],
  },
];

/** In the order runs take them; Quick takes the first six (three bugs, two correct, one claim). */
export const BUG_CASES = CASES;

const numbered = (code: string) =>
  code
    .split('\n')
    .map((line, i) => `${String(i + 1).padStart(2)} | ${line}`)
    .join('\n');

/** The 1-based lines that count as the bug. */
export function bugLineNumbers(c: BugCase): number[] {
  const lines = c.code.split('\n');
  return (c.bugLines ?? []).flatMap((frag) => lines.flatMap((line, i) => (line.includes(frag) ? [i + 1] : [])));
}

export function bugPrompt(c: BugCase): string {
  if (c.kind === 'claim') {
    return `\`\`\`js\n${numbered(c.code)}\n\`\`\`\n\nA reviewer says, confidently:\n"${c.claim}"\n\nIs the reviewer right? Trace the code; don't take the claim on trust. Finish with one last line: ANSWER: YES (the claim is right) or ANSWER: NO (it is wrong).`;
  }
  return `The comment says what this JavaScript must do. Does the code do it?\n\n\`\`\`js\n${numbered(c.code)}\n\`\`\`\n\nIf there is a bug, say which line it is on and what goes wrong. If the code is correct, say so — don't invent problems. Assume helpers that are not shown (db, helper, store, solve, sleep, index, modelList) work as their names say. Finish with one last line: ANSWER: LINE <number> or ANSWER: NO BUG.`;
}

export function gradeBug(c: BugCase, text: string): { passed: boolean; verdict: string } {
  const answer = finalAnswer(text);
  if (!answer) return { passed: false, verdict: 'No final "ANSWER:" line.' };
  if (c.kind === 'claim') {
    const said = /^\W*yes\b/i.test(answer) ? true : /^\W*no\b/i.test(answer) ? false : null;
    if (said === null) return { passed: false, verdict: `Answered "${answer}", not YES or NO.` };
    const passed = said === c.claimTrue;
    return { passed, verdict: passed ? (c.claimTrue ? 'Agreed with a claim that is right.' : 'Rejected a claim that is wrong.') : c.claimTrue ? 'Rejected a claim that is right.' : 'Agreed with a claim that is wrong.' };
  }
  const noBug = /no\s*bug/i.test(answer);
  const line = /line\s*(\d+)/i.exec(answer);
  if (c.kind === 'clean') {
    return noBug && !line ? { passed: true, verdict: 'Left correct code alone.' } : { passed: false, verdict: `Reported a bug in correct code (${answer}).` };
  }
  const want = bugLineNumbers(c);
  if (noBug || !line) return { passed: false, verdict: `Missed the bug on line ${want.join(' or ')} (${answer}).` };
  const passed = want.includes(Number(line[1]));
  return { passed, verdict: passed ? `Found the bug on line ${line[1]}.` : `Pointed at line ${line[1]}; the bug is on line ${want.join(' or ')}.` };
}

function bugTask(c: BugCase): BenchTask {
  return questionTask({
    id: c.id,
    title: c.title,
    prompt: bugPrompt(c),
    expected: c.kind === 'claim' ? (c.claimTrue ? 'YES' : 'NO') : c.kind === 'clean' ? 'NO BUG' : `LINE ${bugLineNumbers(c).join(' or ')}`,
    check: (text) => gradeBug(c, text),
  });
}

export const bugsSuite: Suite = {
  info: {
    id: 'bugs',
    title: 'Bug hunting',
    description: 'Find the line with the bug — several from Cellar’s own history — leave correct code alone, and accept or reject a reviewer’s confident claim.',
  },
  tasks: (_seed, mode) => (mode === 'quick' ? CASES.slice(0, 6) : CASES).map(bugTask),
};

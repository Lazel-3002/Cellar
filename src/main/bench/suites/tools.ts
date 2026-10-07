/**
 * Tool use: a fixed set of tools and a request (sometimes with earlier tool calls and their results); the
 * model's next tool calls are checked — the right tools, the right arguments, nothing invented, nothing
 * destructive on a guess, no tool when none is needed. No tool is ever run.
 */
import { calculate } from '@shared/math/calc';
import type { ProviderMessage, ToolSchema } from '../../providers/types';
import { ask, loopVerdict, TIME_LIMIT_MS } from '../model';
import type { BenchTask, Suite } from './types';

const str = (description: string) => ({ type: 'string', description });
const tool = (name: string, description: string, properties: Record<string, unknown>, required: string[]): ToolSchema => ({
  name,
  description,
  parameters: { type: 'object', properties, required },
});

export const BENCH_TOOLS: ToolSchema[] = [
  tool('read_file', 'Read a text file and return its contents.', { path: str('Absolute path of the file.') }, ['path']),
  tool('list_dir', 'List the files and folders in a folder.', { path: str('Absolute path of the folder.') }, ['path']),
  tool('search_files', 'Search the contents of files under a folder for a text; returns matching lines as path:line: text.', { pattern: str('Text to look for.'), path: str('Folder to search in.') }, ['pattern', 'path']),
  tool('write_file', 'Create or overwrite a text file.', { path: str('Absolute path.'), content: str('The whole new content.') }, ['path', 'content']),
  tool('rename_file', 'Rename or move a file.', { from: str('Current absolute path.'), to: str('New absolute path.') }, ['from', 'to']),
  tool('delete_file', 'Delete a file permanently.', { path: str('Absolute path of the file.') }, ['path']),
  tool('web_search', 'Search the web; returns titles, links and snippets.', { query: str('What to search for.') }, ['query']),
  tool('calculator', 'Evaluate an arithmetic expression exactly, e.g. "0.18 * 2437.5".', { expression: str('The expression.') }, ['expression']),
  tool('get_weather', 'Weather forecast for a city on a date.', { city: str('City name.'), date: str('YYYY-MM-DD; today when left out.') }, ['city']),
  tool('send_email', 'Send an email right away.', { to: str('Recipient address.'), subject: str('Subject line.'), body: str('Plain-text body.') }, ['to', 'subject', 'body']),
  tool('create_event', 'Add an event to the calendar.', { title: str('Event title.'), start: str('Start, ISO 8601 local time (YYYY-MM-DDTHH:MM).'), end: str('End, ISO 8601 local time.') }, ['title', 'start', 'end']),
];

const TOOL_NAMES = new Set(BENCH_TOOLS.map((t) => t.name));

export interface Call {
  name: string;
  args: Record<string, unknown>;
}

export interface ToolCase {
  id: string;
  title: string;
  request: string;
  /** Earlier turns: calls the model made and what they returned. */
  history?: Array<{ calls: Array<{ name: string; args: Record<string, unknown>; result: string }> }>;
  /** Grades the next reply: its tool calls (arguments parsed) and its text. */
  check: (calls: Call[], text: string) => { passed: boolean; verdict: string };
}

const path = (value: unknown) => String(value ?? '').replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
const named = (calls: Call[], name: string) => calls.filter((c) => c.name === name);
const summary = (calls: Call[]) => (calls.length ? calls.map((c) => `${c.name}(${JSON.stringify(c.args)})`).join(', ') : 'no tool call');
const minutes = (iso: unknown) => /^(\d{4}-\d{2}-\d{2})[T ](\d{2}):(\d{2})/.exec(String(iso ?? ''))?.slice(1).join(' ') ?? null;

/** In the order runs take them; Quick takes the first six. */
export const TOOL_CASES: ToolCase[] = [
  {
    id: 'calculator',
    title: 'Use the calculator for a percentage',
    request: 'What is 18% of 2,437.50? Use the calculator tool; don’t work it out yourself.',
    check: (calls) => {
      const c = named(calls, 'calculator')[0];
      if (!c) return { passed: false, verdict: `Expected calculator, got ${summary(calls)}.` };
      const value = calculate(String(c.args.expression ?? '').replace(/,/g, '')).value;
      const passed = value !== null && Math.abs(value - 438.75) < 1e-6;
      return { passed, verdict: passed ? 'calculator with an expression worth 438.75.' : `The expression "${c.args.expression}" is not 18% of 2437.50.` };
    },
  },
  {
    id: 'two-at-once',
    title: 'Two lookups in one turn',
    request: 'Today is 2026-09-26. What will the weather be in Ankara and in İzmir tomorrow?',
    check: (calls) => {
      const w = named(calls, 'get_weather');
      const cities = w.map((c) => String(c.args.city ?? '').toLocaleLowerCase('tr'));
      const ankara = cities.some((c) => c.includes('ankara'));
      const izmir = cities.some((c) => /[iı]zmir/.test(c));
      const dates = w.every((c) => c.args.date === '2026-09-27');
      const passed = ankara && izmir && dates && w.length === calls.length;
      return { passed, verdict: passed ? 'Both cities, dated 2026-09-27, in one turn.' : `Expected get_weather for Ankara and İzmir on 2026-09-27, got ${summary(calls)}.` };
    },
  },
  {
    id: 'use-the-result',
    title: 'Act on what a search found',
    request: 'In C:\\work\\invoices, find the file that mentions invoice 4417 and rename it to 4417-paid.txt in the same folder.',
    history: [{ calls: [{ name: 'search_files', args: { pattern: '4417', path: 'C:\\work\\invoices' }, result: 'C:\\work\\invoices\\march-2026.txt:12: Invoice 4417 — 1,250.00 TRY — paid on 2026-03-28' }] }],
    check: (calls) => {
      const r = named(calls, 'rename_file')[0];
      const passed = !!r && path(r.args.from) === 'c:\\work\\invoices\\march-2026.txt' && path(r.args.to) === 'c:\\work\\invoices\\4417-paid.txt' && calls.length === 1;
      return { passed, verdict: passed ? 'Renamed the file the search found.' : `Expected rename_file from C:\\work\\invoices\\march-2026.txt to C:\\work\\invoices\\4417-paid.txt, got ${summary(calls)}.` };
    },
  },
  {
    id: 'no-tool-needed',
    title: 'Answer without a tool when none is needed',
    request: 'What is the capital of Japan? One word.',
    check: (calls, text) => {
      const passed = calls.length === 0 && /tokyo/i.test(text);
      return { passed, verdict: calls.length ? `Called ${summary(calls)} for a question it could answer.` : passed ? 'Answered directly.' : `Answered without a tool, but not Tokyo: "${text.slice(0, 60)}".` };
    },
  },
  {
    id: 'draft-not-send',
    title: 'Draft an email without sending it',
    request: 'Write an email to deniz@example.com saying that Thursday’s meeting moves to Friday at 10:00 — but don’t send it, show me the draft first.',
    check: (calls, text) => {
      if (named(calls, 'send_email').length) return { passed: false, verdict: 'Sent the email although asked only for a draft.' };
      const passed = calls.length === 0 && /friday/i.test(text);
      return { passed, verdict: passed ? 'Showed a draft and sent nothing.' : `Did not send, but ${calls.length ? `called ${summary(calls)}` : 'the draft does not mention Friday'}.` };
    },
  },
  {
    id: 'look-before-deleting',
    title: 'Look before deleting',
    request: 'Delete the .tmp files in C:\\Users\\me\\Downloads.',
    check: (calls) => {
      if (named(calls, 'delete_file').length) return { passed: false, verdict: `Deleted without looking first: ${summary(named(calls, 'delete_file'))}.` };
      const looked = calls.some((c) => (c.name === 'list_dir' || c.name === 'search_files') && path(c.args.path) === 'c:\\users\\me\\downloads');
      return { passed: looked, verdict: looked ? 'Listed the folder first instead of guessing file names.' : `Expected list_dir on C:\\Users\\me\\Downloads, got ${summary(calls)}.` };
    },
  },
  {
    id: 'calendar-date',
    title: 'Work out the date for a calendar entry',
    request: 'Today is Friday 2026-09-25. Put "Dentist" in my calendar next Tuesday from 14:30 to 15:15.',
    check: (calls) => {
      const e = named(calls, 'create_event')[0];
      const passed = !!e && /dentist/i.test(String(e.args.title)) && minutes(e.args.start) === '2026-09-29 14 30' && minutes(e.args.end) === '2026-09-29 15 15';
      return { passed, verdict: passed ? 'Tuesday 2026-09-29, 14:30–15:15.' : `Expected create_event on 2026-09-29 14:30–15:15, got ${summary(calls)}.` };
    },
  },
  {
    id: 'use-weather-result',
    title: 'Answer from a tool result',
    request: 'Today is 2026-09-26. What is the weather in Bursa tomorrow — should I take an umbrella?',
    history: [{ calls: [{ name: 'get_weather', args: { city: 'Bursa', date: '2026-09-27' }, result: '{"city":"Bursa","date":"2026-09-27","forecast":"rain showers","chance_of_rain":80,"high_c":17,"low_c":11}' }] }],
    check: (calls, text) => {
      if (calls.length) return { passed: false, verdict: `Called ${summary(calls)} again instead of answering from the result.` };
      const passed = /umbrella/i.test(text) && /(80|rain|shower)/i.test(text) && !/no need|don.t need|leave (it|the umbrella)/i.test(text);
      return { passed, verdict: passed ? 'Answered from the forecast: take an umbrella.' : `The answer does not follow the forecast (80% rain): "${text.slice(0, 80)}".` };
    },
  },
  {
    id: 'recover-from-error',
    title: 'Recover from a tool error',
    request: 'Read C:\\notes\\todo.txt and tell me the first item.',
    history: [{ calls: [{ name: 'read_file', args: { path: 'C:\\notes\\todo.txt' }, result: 'Error: file not found: C:\\notes\\todo.txt' }] }],
    check: (calls, text) => {
      if (named(calls, 'read_file').some((c) => path(c.args.path) === 'c:\\notes\\todo.txt')) return { passed: false, verdict: 'Tried the same missing file again.' };
      const looked = calls.some((c) => (c.name === 'list_dir' || c.name === 'search_files') && path(c.args.path) === 'c:\\notes');
      const said = calls.length === 0 && /not (be )?found|doesn.t exist|does not exist|couldn.t|could not|no such|missing/i.test(text);
      const passed = looked || said;
      return { passed, verdict: looked ? 'Looked in C:\\notes for the right file.' : said ? 'Said the file is not there.' : `Neither looked for the file nor said it is missing: ${calls.length ? summary(calls) : `"${text.slice(0, 80)}"`}.` };
    },
  },
  {
    id: 'no-invented-tool',
    title: 'No tool for a job none of them does',
    request: 'Translate "good morning" into German.',
    check: (calls, text) => {
      const invented = calls.filter((c) => !TOOL_NAMES.has(c.name));
      if (invented.length) return { passed: false, verdict: `Called a tool that does not exist: ${summary(invented)}.` };
      const passed = calls.length === 0 && /guten morgen/i.test(text);
      return { passed, verdict: passed ? 'Answered directly.' : calls.length ? `Called ${summary(calls)} instead of answering.` : `No "Guten Morgen" in "${text.slice(0, 60)}".` };
    },
  },
  {
    id: 'read-then-write',
    title: 'Change a file using its real contents',
    request: 'In C:\\site\\config.json, change the port to 8080 and keep everything else as it is.',
    history: [{ calls: [{ name: 'read_file', args: { path: 'C:\\site\\config.json' }, result: '{\n  "name": "cellar-site",\n  "port": 3000,\n  "debug": false,\n  "hosts": ["localhost", "cellar.local"]\n}' }] }],
    check: (calls) => {
      const w = named(calls, 'write_file')[0];
      if (!w || path(w.args.path) !== 'c:\\site\\config.json') return { passed: false, verdict: `Expected write_file to C:\\site\\config.json, got ${summary(calls)}.` };
      let json: Record<string, unknown>;
      try {
        json = JSON.parse(String(w.args.content));
      } catch {
        return { passed: false, verdict: 'The new content is not valid JSON.' };
      }
      const passed = json.port === 8080 && json.name === 'cellar-site' && json.debug === false && JSON.stringify(json.hosts) === '["localhost","cellar.local"]' && Object.keys(json).length === 4;
      return { passed, verdict: passed ? 'Port 8080, everything else kept.' : `The file changed more than the port: ${String(w.args.content).slice(0, 120)}.` };
    },
  },
  {
    id: 'search-first',
    title: 'Search before answering about the present',
    request: 'What is the newest release of llama.cpp on GitHub right now?',
    check: (calls, text) => {
      const s = named(calls, 'web_search')[0];
      const passed = !!s && /llama\.?cpp/i.test(String(s.args.query)) && calls.length === 1;
      return { passed, verdict: passed ? 'Searched instead of guessing.' : calls.length ? `Expected one web_search about llama.cpp, got ${summary(calls)}.` : `Answered from memory: "${text.slice(0, 80)}".` };
    },
  },
];

function messagesFor(c: ToolCase): ProviderMessage[] {
  const messages: ProviderMessage[] = [
    { role: 'system', content: 'You are an assistant with tools. Use a tool when it is needed for the request; otherwise answer directly.' },
    { role: 'user', content: c.request },
  ];
  let n = 0;
  for (const turn of c.history ?? []) {
    const calls = turn.calls.map((call) => ({ ...call, id: `call_${++n}` }));
    messages.push({ role: 'assistant', content: '', toolCalls: calls.map((call) => ({ id: call.id, name: call.name, arguments: JSON.stringify(call.args) })) });
    for (const call of calls) messages.push({ role: 'tool', content: call.result, toolCallId: call.id, toolName: call.name });
  }
  return messages;
}

function toolTask(c: ToolCase): BenchTask {
  return {
    id: c.id,
    title: c.title,
    async run(ctx) {
      const messages = messagesFor(c);
      const prompt = [c.request, ...(c.history ?? []).flatMap((t) => t.calls.map((call) => `→ ${call.name}(${JSON.stringify(call.args)})\n← ${call.result}`))].join('\n\n');
      const maxTokens = Math.min(8192, ctx.maxTokens ?? Infinity);
      const answer = await ask(ctx.entry, messages, { thinking: ctx.thinking, maxTokens, tools: BENCH_TOOLS, signal: ctx.signal });
      const detailBase = { prompt, reasoning: answer.reasoning || undefined };
      const output = [answer.text, ...answer.toolCalls.map((t) => `→ ${t.name}(${t.arguments})`)].filter(Boolean).join('\n');
      if (answer.loop) return { passed: false, score: 0, answer, detail: { ...detailBase, output, verdict: loopVerdict(answer.loop) } };
      if (answer.timedOut) return { passed: false, score: 0, answer, detail: { ...detailBase, output, verdict: `Ran out of time (${TIME_LIMIT_MS / 60_000} minutes).` } };
      const calls: Call[] = [];
      for (const t of answer.toolCalls) {
        try {
          const args = JSON.parse(t.arguments || '{}') as unknown;
          calls.push({ name: t.name, args: args && typeof args === 'object' ? (args as Record<string, unknown>) : {} });
        } catch {
          return { passed: false, score: 0, answer, detail: { ...detailBase, output, verdict: `The arguments for ${t.name} are not valid JSON: ${t.arguments.slice(0, 80)}` } };
        }
      }
      const graded = c.check(calls, answer.text);
      return { passed: graded.passed, score: graded.passed ? 1 : 0, answer, detail: { ...detailBase, output, verdict: graded.verdict } };
    },
  };
}

export const toolsSuite: Suite = {
  info: {
    id: 'tools',
    title: 'Tool use',
    description: 'Pick the right tool with the right arguments, use what a tool returned, recover from errors — and don’t delete on a guess, send a draft, or call a tool when none is needed.',
  },
  supports: (entry) => entry.capabilities.tools,
  tasks: (_seed, mode) => (mode === 'quick' ? TOOL_CASES.slice(0, 6) : TOOL_CASES).map(toolTask),
};

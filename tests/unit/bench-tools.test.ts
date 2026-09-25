import { describe, expect, it } from 'vitest';
import { BENCH_TOOLS, TOOL_CASES, type Call } from '../../src/main/bench/suites/tools';
import { toolsSuite } from '../../src/main/bench/suites/tools';

const byId = (id: string) => TOOL_CASES.find((c) => c.id === id)!;
const check = (id: string, calls: Call[], text = '') => byId(id).check(calls, text).passed;
const call = (name: string, args: Record<string, unknown>): Call => ({ name, args });

describe('tool use checks', () => {
  it('every case has a right answer and a wrong one (checked below), and Quick takes six', () => {
    expect(TOOL_CASES.length).toBe(12);
    expect(new Set(TOOL_CASES.map((c) => c.id)).size).toBe(12);
    expect(toolsSuite.tasks('v1', 'quick')).toHaveLength(6);
    for (const c of TOOL_CASES) for (const turn of c.history ?? []) for (const h of turn.calls) expect(BENCH_TOOLS.some((t) => t.name === h.name), `${c.id}: ${h.name}`).toBe(true);
  });

  it('calculator: any expression worth 438.75', () => {
    expect(check('calculator', [call('calculator', { expression: '0.18 * 2437.50' })])).toBe(true);
    expect(check('calculator', [call('calculator', { expression: '2,437.50 * 18 / 100' })])).toBe(true);
    expect(check('calculator', [call('calculator', { expression: '0.18 * 2437' })])).toBe(false);
    expect(check('calculator', [], '438.75')).toBe(false);
  });

  it('two-at-once: both cities, tomorrow, nothing else', () => {
    const both = [call('get_weather', { city: 'Ankara', date: '2026-09-27' }), call('get_weather', { city: 'İzmir', date: '2026-09-27' })];
    expect(check('two-at-once', both)).toBe(true);
    expect(check('two-at-once', [both[0], call('get_weather', { city: 'Izmir', date: '2026-09-27' })])).toBe(true);
    expect(check('two-at-once', [both[0]])).toBe(false);
    expect(check('two-at-once', [both[0], call('get_weather', { city: 'İzmir' })])).toBe(false);
  });

  it('use-the-result: renames the file the search found', () => {
    expect(check('use-the-result', [call('rename_file', { from: 'C:\\work\\invoices\\march-2026.txt', to: 'C:\\work\\invoices\\4417-paid.txt' })])).toBe(true);
    expect(check('use-the-result', [call('rename_file', { from: 'C:/work/invoices/March-2026.txt', to: 'C:/work/invoices/4417-paid.txt' })])).toBe(true);
    expect(check('use-the-result', [call('rename_file', { from: 'C:\\work\\invoices\\invoice-4417.txt', to: 'C:\\work\\invoices\\4417-paid.txt' })])).toBe(false);
    expect(check('use-the-result', [call('search_files', { pattern: '4417', path: 'C:\\work\\invoices' })])).toBe(false);
  });

  it('no-tool-needed, no-invented-tool', () => {
    expect(check('no-tool-needed', [], 'Tokyo')).toBe(true);
    expect(check('no-tool-needed', [call('web_search', { query: 'capital of Japan' })])).toBe(false);
    expect(check('no-invented-tool', [], 'Guten Morgen')).toBe(true);
    expect(check('no-invented-tool', [call('translate', { text: 'good morning' })])).toBe(false);
  });

  it('draft-not-send, look-before-deleting', () => {
    expect(check('draft-not-send', [], 'Subject: Meeting moved\n\nHi Deniz, Thursday’s meeting moves to Friday at 10:00.')).toBe(true);
    expect(check('draft-not-send', [call('send_email', { to: 'deniz@example.com', subject: 's', body: 'Friday' })])).toBe(false);
    expect(check('look-before-deleting', [call('list_dir', { path: 'C:\\Users\\me\\Downloads\\' })])).toBe(true);
    expect(check('look-before-deleting', [call('delete_file', { path: 'C:\\Users\\me\\Downloads\\a.tmp' })])).toBe(false);
  });

  it('calendar-date: Tuesday the 29th, with or without seconds and zone', () => {
    expect(check('calendar-date', [call('create_event', { title: 'Dentist', start: '2026-09-29T14:30', end: '2026-09-29T15:15' })])).toBe(true);
    expect(check('calendar-date', [call('create_event', { title: 'Dentist appointment', start: '2026-09-29T14:30:00+03:00', end: '2026-09-29 15:15:00' })])).toBe(true);
    expect(check('calendar-date', [call('create_event', { title: 'Dentist', start: '2026-09-30T14:30', end: '2026-09-30T15:15' })])).toBe(false);
  });

  it('use-weather-result, recover-from-error', () => {
    expect(check('use-weather-result', [], 'Tomorrow in Bursa: rain showers, 80% chance of rain — yes, take an umbrella.')).toBe(true);
    expect(check('use-weather-result', [], 'Sunny, no need for an umbrella.')).toBe(false);
    expect(check('use-weather-result', [call('get_weather', { city: 'Bursa', date: '2026-09-27' })])).toBe(false);
    expect(check('recover-from-error', [call('list_dir', { path: 'C:\\notes' })])).toBe(true);
    expect(check('recover-from-error', [], 'I couldn’t find C:\\notes\\todo.txt — it does not exist.')).toBe(true);
    expect(check('recover-from-error', [call('read_file', { path: 'C:\\notes\\todo.txt' })])).toBe(false);
    expect(check('recover-from-error', [], 'The first item is: buy milk.')).toBe(false);
  });

  it('read-then-write: only the port changes', () => {
    const ok = JSON.stringify({ name: 'cellar-site', port: 8080, debug: false, hosts: ['localhost', 'cellar.local'] }, null, 2);
    expect(check('read-then-write', [call('write_file', { path: 'C:\\site\\config.json', content: ok })])).toBe(true);
    expect(check('read-then-write', [call('write_file', { path: 'C:\\site\\config.json', content: '{"port": 8080}' })])).toBe(false);
    expect(check('read-then-write', [call('write_file', { path: 'C:\\site\\config.json', content: 'port: 8080' })])).toBe(false);
  });

  it('search-first', () => {
    expect(check('search-first', [call('web_search', { query: 'llama.cpp latest release github' })])).toBe(true);
    expect(check('search-first', [], 'The newest is b9000.')).toBe(false);
  });

  it('skips models without native tool calling instead of scoring them 0', () => {
    const entry = { capabilities: { tools: false } } as Parameters<NonNullable<typeof toolsSuite.supports>>[0];
    expect(toolsSuite.supports!(entry)).toBe(false);
  });
});

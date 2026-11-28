import { describe, expect, it } from 'vitest';
import { parseArtifacts, parseInfoString } from '../../src/shared/artifacts';
import { parseImageTags, withImageTags } from '../../src/shared/inline-images';
import { branchPath, latestLeaf, siblingsOf } from '../../src/shared/message-tree';
import type { Message } from '../../src/shared/types/chat';
import { parseChartSpec, parseVizBlocks, vizFileName, vizKindOf } from '../../src/shared/viz';
import { sanitizeSvg, sizedSvg } from '../../src/shared/design/svg';
import { contextAfterCompaction, contextUsedTokens, formatTokens, statsScale } from '../../src/shared/context-usage';
import { compactionLimit, fitToContext, parseContextOverflow, truncateMiddle } from '../../src/main/chat/context-window';
import { buildSystemPrompt, cleanTitle, fallbackTitle, parseFollowUps, parseParamsBillions, supportsArtifactInstructions } from '../../src/main/chat/prompts';
import type { ProviderMessage } from '../../src/main/providers/types';

const msg = (id: string, parentId: string | null, role: Message['role'], createdAt: number): Message => ({
  id,
  conversationId: 'c',
  parentId,
  role,
  content: id,
  attachments: [],
  status: 'complete',
  createdAt,
});

describe('message tree', () => {
  // u1 → a1, a1b (regenerated) ; a1 → u2 → a2 ; u1 edited as u1b → a3
  const messages = [
    msg('u1', null, 'user', 1),
    msg('a1', 'u1', 'assistant', 2),
    msg('u2', 'a1', 'user', 3),
    msg('a2', 'u2', 'assistant', 4),
    msg('a1b', 'u1', 'assistant', 5),
    msg('u1b', null, 'user', 6),
    msg('a3', 'u1b', 'assistant', 7),
  ];

  it('walks the active branch from root to leaf', () => {
    expect(branchPath(messages, 'a2').map((m) => m.id)).toEqual(['u1', 'a1', 'u2', 'a2']);
    expect(branchPath(messages, 'a1b').map((m) => m.id)).toEqual(['u1', 'a1b']);
  });

  it('lists alternatives and finds the newest leaf below a message', () => {
    expect(siblingsOf(messages, messages[1]).map((m) => m.id)).toEqual(['a1', 'a1b']);
    expect(siblingsOf(messages, messages[0]).map((m) => m.id)).toEqual(['u1', 'u1b']);
    expect(latestLeaf(messages, 'u1')).toBe('a1b');
    expect(latestLeaf(messages, 'a1')).toBe('a2');
    expect(latestLeaf(messages, 'u1b')).toBe('a3');
  });
});

describe('fitToContext', () => {
  const system: ProviderMessage = { role: 'system', content: 'sys' };
  const turn = (i: number, size: number): ProviderMessage[] => [
    { role: 'user', content: `u${i} ` + 'x'.repeat(size) },
    { role: 'assistant', content: `a${i} ` + 'y'.repeat(size) },
  ];
  const history = [...turn(1, 360), ...turn(2, 360), ...turn(3, 360), { role: 'user' as const, content: 'final question' }];

  it('keeps everything that fits', () => {
    const fit = fitToContext(system, history, 10_000, 'rolling');
    expect(fit.messages).toHaveLength(history.length + 1);
    expect(fit.overflow).toBe(false);
  });

  it('stop policy reports overflow without changing messages', () => {
    const fit = fitToContext(system, history, 150, 'stop');
    expect(fit.overflow).toBe(true);
    expect(fit.messages).toHaveLength(history.length + 1);
  });

  it('rolling drops the oldest whole turns and keeps alternation', () => {
    const fit = fitToContext(system, history, 330, 'rolling');
    const roles = fit.messages.slice(1).map((m) => m.role);
    expect(roles[0]).toBe('user');
    for (let i = 1; i < roles.length; i++) expect(roles[i]).not.toBe(roles[i - 1]);
    expect(fit.messages[fit.messages.length - 1].content).toBe('final question');
    expect(fit.dropped).toBeGreaterThan(0);
    expect(fit.overflow).toBe(false);
  });

  it('truncate-middle keeps the opening turn', () => {
    const fit = fitToContext(system, history, 330, 'truncate-middle');
    expect(fit.messages[1].content.startsWith('u1')).toBe(true);
    expect(fit.messages[fit.messages.length - 1].content).toBe('final question');
    expect(fit.messages.some((m) => m.content.startsWith('u2'))).toBe(false);
  });

  it('truncates a single oversized message from the middle', () => {
    const text = 'start-' + 'z'.repeat(50_000) + '-end';
    const out = truncateMiddle(text, 2000);
    expect(out.length).toBeLessThan(2200);
    expect(out.startsWith('start-')).toBe(true);
    expect(out.endsWith('-end')).toBe(true);
  });
});

describe('auto-compact helpers', () => {
  it('starts compacting at the threshold, never above the hard budget', () => {
    expect(compactionLimit(131_072, 126_976, true, 80)).toBe(104_857);
    expect(compactionLimit(8192, 6144, true, 80)).toBe(6144);
    expect(compactionLimit(131_072, 126_976, false, 80)).toBe(126_976);
  });

  it('recognizes a context overflow and reads the real request size', () => {
    expect(parseContextOverflow('request (131154 tokens) exceeds the available context size (131072 tokens), try increasing it')).toEqual({ promptTokens: 131_154 });
    expect(parseContextOverflow("This model's maximum context length is 8192 tokens. However, you requested 9,100 tokens (8,000 in the messages)")).toEqual({ promptTokens: 9100 });
    expect(parseContextOverflow('Prompt is too long for the context window')).toEqual({});
    expect(parseContextOverflow('connect ECONNREFUSED 127.0.0.1:8080')).toBeNull();
    expect(parseContextOverflow('The model returned an empty response.')).toBeNull();
  });
});

describe('context usage after a compaction', () => {
  const reply = (id: string, parentId: string, createdAt: number, extra: Partial<Message> = {}): Message => ({ ...msg(id, parentId, 'assistant', createdAt), ...extra });
  const measured = { promptTokens: 120_000, completionTokens: 1_000, context: { system: 20_000, tools: 10_000, history: 80_000 } };
  const compaction = { type: 'compaction' as const, round: 1, summary: 'Short summary.', compactedRounds: 1, wholeTurn: true, tokensBefore: 121_000, tokensAfter: 33_000 };

  it('uses the last measurement until a compaction comes after it', () => {
    const path = [msg('u1', null, 'user', 1), reply('a1', 'u1', 2, { stats: measured })];
    expect(contextUsedTokens(path)).toBe(121_000);
    expect(contextAfterCompaction(path)).toBeNull();
  });

  it('shows the size the summary left, plus what was said since, instead of the old measurement', () => {
    const path = [msg('u1', null, 'user', 1), reply('a1', 'u1', 2, { stats: measured, parts: [compaction] })];
    expect(contextAfterCompaction(path)).toEqual({ tokens: 33_000, index: 1 });
    expect(contextUsedTokens(path)).toBe(33_000);
    const later = [...path, msg('u2', 'a1', 'user', 3)];
    expect(contextUsedTokens(later)!).toBeGreaterThan(33_000);
    expect(contextUsedTokens(later)!).toBeLessThan(33_100);
  });

  it('goes back to measuring once a reply follows the compaction', () => {
    const path = [
      msg('u1', null, 'user', 1),
      reply('a1', 'u1', 2, { stats: measured, parts: [compaction] }),
      msg('u2', 'a1', 'user', 3),
      reply('a2', 'u2', 4, { stats: { promptTokens: 34_000, completionTokens: 500 } }),
    ];
    expect(contextAfterCompaction(path)).toBeNull();
    expect(contextUsedTokens(path)).toBe(34_500);
  });

  it('counts only the last round of an agent turn, without its thinking', () => {
    const stats = { promptTokens: 12_000, completionTokens: 15_000, lastCompletionTokens: 600, reasoningTokens: 200 };
    expect(contextUsedTokens([msg('u1', null, 'user', 1), reply('a1', 'u1', 2, { stats })])).toBe(12_400);
  });

  it('shows the summary size when a turn stopped before the request after its compaction was measured', () => {
    const midTurn = { type: 'compaction' as const, round: 3, summary: 'Short.', compactedRounds: 3, tokensBefore: 28_000, tokensAfter: 7_000 };
    const stopped = (measuredRound: number) => [msg('u1', null, 'user', 1), reply('a1', 'u1', 2, { stats: { promptTokens: 28_000, completionTokens: 500, measuredRound }, parts: [midTurn] })];
    expect(contextUsedTokens(stopped(2))).toBe(7_000);
    expect(contextUsedTokens(stopped(3))).toBe(28_500);
  });

  it('counts attachments not yet measured, and skips failed replies', () => {
    const path = [msg('u1', null, 'user', 1), reply('a1', 'u1', 2, { stats: measured })];
    const file = { ...msg('u2', 'a1', 'user', 3), attachments: [{ id: 'f', name: 'f.pdf', mime: 'application/pdf', kind: 'text', size: 1, tokens: 9_000 }] } as Message;
    const failed = reply('a2', 'u2', 4, { status: 'error', content: 'x'.repeat(36_000) });
    expect(contextUsedTokens([...path, file, failed])!).toBeGreaterThan(130_000);
    expect(contextUsedTokens([...path, file, failed])!).toBeLessThan(131_000);
  });

  it('scales estimates by how far they ran below the real count, and formats counts', () => {
    expect(statsScale(measured)).toBeCloseTo(120_000 / 110_000);
    expect(statsScale(undefined)).toBe(1);
    expect([formatTokens(950), formatTokens(1_500), formatTokens(132_000)]).toEqual(['950', '1.5K', '132K']);
  });
});

describe('artifacts', () => {
  it('parses info strings', () => {
    expect(parseInfoString('html artifact title="Pomodoro timer"')).toMatchObject({ language: 'html', isArtifact: true, title: 'Pomodoro timer' });
    expect(parseInfoString('python')).toMatchObject({ language: 'python', isArtifact: false });
    expect(parseInfoString("jsx artifact id=todo title='Todo list'")).toMatchObject({ language: 'jsx', id: 'todo', title: 'Todo list' });
  });

  it('extracts closed and still-streaming artifacts, honouring longer fences', () => {
    const text = [
      'Here you go:',
      '```html artifact title="Hello page"',
      '<h1>Hello</h1>',
      '```',
      '````markdown artifact title="Guide"',
      '# Guide',
      '```js',
      'console.log(1)',
      '```',
      '````',
      '```svg artifact title="Logo"',
      '<svg></svg>',
    ].join('\n');
    const artifacts = parseArtifacts(text);
    expect(artifacts.map((a) => [a.identifier, a.type, a.open])).toEqual([
      ['hello-page', 'html', false],
      ['guide', 'markdown', false],
      ['logo', 'svg', true],
    ]);
    expect(artifacts[1].content).toContain('console.log(1)');
    expect(artifacts[0].content).toBe('<h1>Hello</h1>');
  });

  it('ignores normal code blocks', () => {
    expect(parseArtifacts('```python\nprint(1)\n```')).toEqual([]);
  });

  it('derives titles when the model omits them, with a stable identifier', () => {
    const [page] = parseArtifacts('```html artifact\n<html><head><title>Focus Timer</title></head><body></body></html>\n```');
    expect(page).toMatchObject({ title: 'Focus Timer', identifier: 'html-1' });
    const [component] = parseArtifacts('```jsx artifact\nexport default function PomodoroTimer() { return null }\n```');
    expect(component.title).toBe('Pomodoro Timer');
    const [partial] = parseArtifacts('```html artifact\n<div>');
    expect(partial).toMatchObject({ title: 'Web page', identifier: 'html-1', open: true });
  });
});

describe('inline visualizations', () => {
  it('extracts closed and still-streaming html viz blocks, ignoring other fences', () => {
    const text = ['```html viz', '<h1>Chart</h1>', '```', '```html artifact title="Page"', '<div></div>', '```', '```html viz', '<div>partial'].join('\n');
    const blocks = parseVizBlocks(text);
    expect(blocks.map((b) => b.open)).toEqual([false, true]);
    expect(blocks.map((b) => b.kind)).toEqual(['html', 'html']);
    expect(blocks[0].content).toBe('<h1>Chart</h1>');
    expect(blocks[1].content).toBe('<div>partial');
  });

  it('ignores plain html and svg code blocks without the viz marker', () => {
    expect(parseVizBlocks('```html\n<div></div>\n```')).toEqual([]);
    expect(parseVizBlocks('```svg\n<svg></svg>\n```')).toEqual([]);
  });

  it('tolerates a trailing title attribute a model tacks onto the info string', () => {
    const [block] = parseVizBlocks('```html viz title="Pie chart"\n<canvas></canvas>\n```');
    expect(block.content).toBe('<canvas></canvas>');
  });

  it('does not match "viz" as a substring of another word', () => {
    expect(parseVizBlocks('```html vizard\n<div></div>\n```')).toEqual([]);
  });

  it('recognizes the three kinds, with or without a redundant viz marker on chart', () => {
    expect(vizKindOf('chart')).toBe('chart');
    expect(vizKindOf('chart viz')).toBe('chart');
    expect(vizKindOf('svg viz')).toBe('svg');
    expect(vizKindOf('html viz')).toBe('html');
    expect(vizKindOf('svg')).toBe(null);
    expect(vizKindOf('jsx viz')).toBe(null);
  });

  it('parses a chart block and normalizes the loose shapes models write', () => {
    const spec = parseChartSpec('{"type":"line","title":"Growth","labels":["Y1","Y2"],"datasets":[{"label":"Total","data":["10","20"]}]}');
    expect(spec).toMatchObject({ kind: 'line', title: 'Growth', labels: ['Y1', 'Y2'] });
    expect(spec?.series).toEqual([{ name: 'Total', values: [10, 20] }]);
  });

  it('repairs the JSON mistakes models actually make', () => {
    const withComment = parseChartSpec('// a pie of the day\n{"type":"pie","labels":["A","B"],"values":[60,40],}');
    expect(withComment).toMatchObject({ kind: 'pie', labels: ['A', 'B'] });
    expect(withComment?.series[0].values).toEqual([60, 40]);
    expect(parseChartSpec('Here you go: {"type":"bar","labels":["A"],"values":[1]} — enjoy')).toMatchObject({ kind: 'bar' });
  });

  it('gives up on a chart block with nothing to draw, so the source can be shown instead', () => {
    expect(parseChartSpec('not json at all')).toBeNull();
    expect(parseChartSpec('{"type":"bar"}')).toBeNull();
  });

  it('clamps a model-chosen chart height into a sane range', () => {
    expect(parseChartSpec('{"type":"bar","labels":["A"],"values":[1],"height":9000}')?.height).toBe(600);
    expect(parseChartSpec('{"type":"bar","labels":["A"],"values":[1]}')?.height).toBeUndefined();
  });
});

describe('inline visualization exports', () => {
  const drawing = '<svg xmlns="http://www.w3.org/2000/svg" width="680" height="320" viewBox="0 0 680 320"><rect width="10" height="10"/></svg>';

  it('sizes a saved file from the viewBox, not from the sanitizer\'s width="100%"', () => {
    const inline = sanitizeSvg(drawing) ?? '';
    expect(inline).toContain('width="100%"');
    // Reading the digits off "100%" would export a 100x100 thumbnail of a 680-wide diagram.
    expect(sizedSvg(inline)).toMatch(/^<svg width="680" height="320"/);
  });

  it('keeps explicit pixel dimensions when there is no viewBox, and falls back to the column width', () => {
    expect(sizedSvg('<svg xmlns="http://www.w3.org/2000/svg" width="400px" height="150px"><g/></svg>')).toMatch(/^<svg width="400" height="150"/);
    expect(sizedSvg('<svg xmlns="http://www.w3.org/2000/svg"><g/></svg>', 720)).toMatch(/^<svg width="720" height="432"/);
  });

  it('names the file after the drawing', () => {
    expect(vizFileName('Minimax search tree', 'png')).toBe('minimax-search-tree.png');
    expect(vizFileName(undefined, 'svg')).toBe('visualization.svg');
    expect(vizFileName('!!!', 'png')).toBe('visualization.png');
  });
});

describe('inline images', () => {
  it('parses [[image: query]] tags, tolerating case and spacing', () => {
    const tags = parseImageTags('See [[Image:  a red panda ]] and [[image:eiffel tower]].');
    expect(tags.map((t) => t.query)).toEqual(['a red panda', 'eiffel tower']);
  });

  it('renders only the first `max` tags and drops the rest', () => {
    const out = withImageTags('[[image: a]] [[image: b]] [[image: c]]', (q) => `<img data-q="${q}">`, { max: 2, streaming: false });
    expect(out).toBe('<img data-q="a"><img data-q="b">');
  });

  it('strips a trailing broken tag once the message is final, but not while still streaming', () => {
    const partial = 'Look at this [[image: half open';
    expect(withImageTags(partial, (q) => q, { max: 2, streaming: true })).toBe(partial);
    expect(withImageTags(partial, (q) => q, { max: 2, streaming: false })).toBe('Look at this ');
  });
});

describe('prompts', () => {
  it('builds a system prompt with preferences and project context', () => {
    const prompt = buildSystemPrompt({
      modelName: 'Qwen3.6',
      userName: 'Lazel',
      preferences: 'Be brief.',
      projectName: 'Thesis',
      projectInstructions: 'Cite sources.',
      projectKnowledge: '<document name="a.md">x</document>',
      artifacts: true,
      now: new Date('2026-09-13T12:00:00Z'),
    });
    expect(prompt).toContain('You are Qwen3.6');
    expect(prompt).toContain('September 13, 2026');
    expect(prompt).toContain('<user_preferences>\nBe brief.');
    expect(prompt).toContain('<project_instructions>\nCite sources.');
    expect(prompt).toContain('artifact title=');
  });

  it('skips artifact instructions for tiny models', () => {
    expect(parseParamsBillions('751.63M')).toBeCloseTo(0.75);
    expect(parseParamsBillions('35B-A3B')).toBe(35);
    expect(supportsArtifactInstructions({ paramsLabel: '1.8B' })).toBe(false);
    expect(supportsArtifactInstructions({ paramsLabel: '9.7B' })).toBe(true);
    expect(supportsArtifactInstructions({ sizeBytes: 500 * 1024 ** 2 })).toBe(false);
    expect(supportsArtifactInstructions({})).toBe(true);
    const prompt = buildSystemPrompt({ modelName: 'Tiny', userName: '', preferences: '', artifacts: false });
    expect(prompt).not.toContain('artifact title=');
  });

  it('only includes inline visualization / image instructions when their toggles are on', () => {
    const off = buildSystemPrompt({ modelName: 'M', userName: '', preferences: '', artifacts: false });
    expect(off).not.toContain('html viz');
    expect(off).not.toContain('[[image:');
    const on = buildSystemPrompt({ modelName: 'M', userName: '', preferences: '', artifacts: false, inlineVisualizations: true, inlineImages: true });
    expect(on).toContain('html viz');
    expect(on).toContain('[[image:');
  });

  it('cleans generated titles and builds fallbacks', () => {
    expect(cleanTitle('<think>hmm</think>"Local model setup."\nextra')).toBe('Local model setup');
    expect(cleanTitle('Title: Chess engine in Python')).toBe('Chess engine in Python');
    expect(fallbackTitle('how do i run llama.cpp with cuda on windows 11 please')).toBe('How do i run llama.cpp with cuda');
    expect(fallbackTitle('   ')).toBe('New chat');
  });
});

describe('parseFollowUps', () => {
  it('reads a JSON array, falls back to lines, and keeps at most three', () => {
    expect(parseFollowUps('Sure! ["How fast is it?", "Does it need CUDA?"]')).toEqual(['How fast is it?', 'Does it need CUDA?']);
    expect(parseFollowUps('<think>x</think>1. What about AMD?\n2. What about AMD?\n- Can I quantize it?')).toEqual(['What about AMD?', 'Can I quantize it?']);
    expect(parseFollowUps('["a b c d", "q2 here", "q3 here", "q4 here"]')).toHaveLength(3);
    expect(parseFollowUps('')).toEqual([]);
  });
});

/** Coding: the model writes a JavaScript function; it passes when every hidden test passes in the sandbox. */
import { ask, loopVerdict, TIME_LIMIT_MS } from '../model';
import { extractCode, runCode, type CodeTest } from '../sandbox';
import { CODING_PROBLEMS, type CodingProblem } from './coding-problems';
import { replyLimit, type BenchTask, type Suite } from './types';

const QUICK = 6;

const show = (value: unknown) => JSON.stringify(value);

function describeTest(p: CodingProblem, test: CodeTest): string {
  if (test.ops) return `const c = ${p.name}(${test.args.map(show).join(', ')}); ${test.ops.map(([m, ...a]) => `c.${m}(${a.map(show).join(', ')})`).join('; ')} → ${show(test.expect)}`;
  return `${p.name}(${test.args.map(show).join(', ')}) → ${show(test.expect)}`;
}

export function codingPrompt(p: CodingProblem): string {
  return (
    `Write a JavaScript function \`${p.signature}\`.\n\n${p.spec}\n\nExamples:\n` +
    p.examples.map((i) => `- ${describeTest(p, p.tests[i])}`).join('\n') +
    '\n\nReply with the complete function in one ```javascript code block: plain JavaScript, no TypeScript, no imports (helper functions are fine).'
  );
}

/** Grades code against every test; the verdict names the first failure. */
export async function gradeCode(p: CodingProblem, code: string): Promise<{ passed: boolean; verdict: string; score: number }> {
  if (!code.trim()) return { passed: false, score: 0, verdict: 'No code in the reply.' };
  const run = await runCode(code, p.name, p.tests);
  if (run.error) return { passed: false, score: 0, verdict: run.error };
  const passedCount = run.results.filter((r) => r.ok).length;
  const firstFail = run.results.findIndex((r) => !r.ok);
  if (firstFail < 0) return { passed: true, score: 1, verdict: `All ${run.results.length} hidden tests pass.` };
  const r = run.results[firstFail];
  return {
    passed: false,
    score: 0,
    verdict: `${passedCount} of ${run.results.length} hidden tests pass. First failure: ${describeTest(p, p.tests[firstFail])}, but ${r.error ? `it threw "${r.error}"` : `got ${r.got}`}.`,
  };
}

function codingTask(p: CodingProblem): BenchTask {
  return {
    id: p.id,
    title: p.title,
    async run(ctx) {
      const prompt = codingPrompt(p);
      const maxTokens = replyLimit(16_384, ctx);
      const answer = await ask(ctx.entry, [{ role: 'user', content: prompt }], { thinking: ctx.thinking, maxTokens, signal: ctx.signal });
      const code = extractCode(answer.text, p.name);
      const detail = { prompt, output: answer.text, reasoning: answer.reasoning || undefined, expected: `${p.tests.length} hidden tests` };
      if (answer.loop) return { passed: false, score: 0, answer, detail: { ...detail, verdict: loopVerdict(answer.loop) } };
      if (answer.timedOut) return { passed: false, score: 0, answer, detail: { ...detail, verdict: `Ran out of time (${TIME_LIMIT_MS / 60_000} minutes).` } };
      const graded = await gradeCode(p, answer.text.trim() ? code : '');
      const cutOff = answer.stopReason === 'length' ? `Hit the ${maxTokens.toLocaleString('en-US')}-token limit. ` : '';
      return { passed: graded.passed, score: graded.score, answer, detail: { ...detail, verdict: cutOff + graded.verdict } };
    },
  };
}

export const codingSuite: Suite = {
  info: {
    id: 'coding',
    title: 'Coding',
    description: 'Write a JavaScript function from a spec; it runs in a locked-down sandbox and must pass every hidden test, edge cases included.',
  },
  tasks: (_seed, mode) => (mode === 'quick' ? CODING_PROBLEMS.slice(0, QUICK) : CODING_PROBLEMS).map(codingTask),
};

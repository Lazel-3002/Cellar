/**
 * Runs code a model wrote against hidden tests, in a separate process under Node's permission model: no file
 * access, no child processes or workers, the network modules and fetch taken away, 256 MB of memory, and a
 * time limit. Electron's own binary serves as that Node (ELECTRON_RUN_AS_NODE), so nothing extra is shipped.
 */
import { spawn } from 'node:child_process';

export interface CodeTest {
  /** Arguments for the function (or, for `ops`, for the constructor). */
  args: unknown[];
  /** `ops`: method calls on the object the function returns, e.g. [['put', 1, 1], ['get', 1]]. */
  ops?: unknown[][];
  /** The expected result (for `ops`, one per call, undefined read as null). */
  expect: unknown;
}

export interface CodeRun {
  /** The code could not be loaded, or the function was not found. */
  error?: string;
  results: Array<{ ok: boolean; got?: string; error?: string }>;
  timedOut?: boolean;
}

const HARNESS = String.raw`
const { isDeepStrictEqual } = require('node:util');
const out = (o) => process.stdout.write(JSON.stringify(o));
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => (input += d));
process.stdin.on('end', () => {
  const { code, name, tests } = JSON.parse(input);
  const blocked = new Set(['fs', 'fs/promises', 'net', 'http', 'https', 'http2', 'dgram', 'dns', 'tls', 'child_process', 'worker_threads', 'cluster', 'inspector', 'vm']);
  const safeRequire = (m) => {
    const id = String(m).replace(/^node:/, '');
    if (blocked.has(id)) throw new Error("require('" + m + "') is not available here");
    return require(m);
  };
  globalThis.fetch = undefined;
  let fn;
  try {
    const module = { exports: {} };
    const body = code.replace(/^\s*export\s+default\s+/gm, '').replace(/^\s*export\s+/gm, '');
    fn = new Function('module', 'exports', 'require', body + '\n;return typeof ' + name + " !== 'undefined' ? " + name + ' : (module.exports.' + name + ' ?? module.exports);')(module, module.exports, safeRequire);
  } catch (e) {
    return out({ error: 'The code does not run: ' + (e && e.message ? e.message : e), results: [] });
  }
  if (typeof fn !== 'function') return out({ error: 'No function named ' + name + '.', results: [] });
  const isClass = /^class\b/.test(Function.prototype.toString.call(fn));
  const results = [];
  for (const t of tests) {
    try {
      let got;
      const args = structuredClone(t.args);
      if (t.ops) {
        const obj = isClass ? new fn(...args) : fn(...args);
        got = t.ops.map(([method, ...a]) => {
          const r = obj[method](...a);
          return r === undefined ? null : r;
        });
      } else got = isClass ? new fn(...args) : fn(...args);
      const norm = got === undefined ? null : JSON.parse(JSON.stringify(got));
      const ok = isDeepStrictEqual(norm, t.expect);
      results.push({ ok, got: ok ? undefined : String(JSON.stringify(norm)).slice(0, 200) });
    } catch (e) {
      results.push({ ok: false, error: String(e && e.message ? e.message : e).slice(0, 200) });
    }
  }
  out({ results });
});
`;

export function runCode(code: string, name: string, tests: CodeTest[], timeoutMs = 10_000): Promise<CodeRun> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--permission', '--max-old-space-size=256', '-e', HARNESS], {
      env: { ELECTRON_RUN_AS_NODE: '1', SystemRoot: process.env.SystemRoot ?? '' },
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, timeoutMs);
    child.stdout.on('data', (d: Buffer) => (stdout += d.toString('utf8')));
    child.stderr.on('data', (d: Buffer) => (stderr += d.toString('utf8')));
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ error: `Could not start the sandbox: ${err.message}`, results: [] });
    });
    child.on('close', () => {
      clearTimeout(timer);
      if (timedOut) return resolve({ timedOut: true, error: `Stopped after ${timeoutMs / 1000} s (an endless loop, or far too slow).`, results: [] });
      try {
        resolve(JSON.parse(stdout) as CodeRun);
      } catch {
        const reason = /heap out of memory|allocation failed/i.test(stderr) ? 'Ran out of memory (256 MB).' : stderr.trim().split('\n').slice(-2).join(' ').slice(0, 300) || 'The sandbox gave no result.';
        resolve({ error: reason, results: [] });
      }
    });
    child.stdin.end(JSON.stringify({ code, name, tests }));
  });
}

/**
 * The code from a reply: the last ```js/```javascript block, else the last fenced block, else the whole reply.
 * With `name`, the last of those blocks that defines it, so examples after the answer are not graded in its place.
 */
export function extractCode(text: string, name?: string): string {
  const blocks = [...text.matchAll(/```([\w+-]*)[^\n]*\n([\s\S]*?)```/g)];
  const js = blocks.filter((b) => /^(js|javascript|mjs|cjs|node)$/i.test(b[1]));
  const defines = name ? new RegExp(`\\b(?:function\\s*\\*?|class|const|let|var)\\s+${name}\\b`) : undefined;
  const pick = (defines && (js.findLast((b) => defines.test(b[2])) ?? blocks.findLast((b) => defines.test(b[2])))) || (js.at(-1) ?? blocks.at(-1));
  return (pick ? pick[2] : text).trim();
}

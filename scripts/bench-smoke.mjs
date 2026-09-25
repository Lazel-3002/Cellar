// Real Benchmark run: opens the Benchmark page (throwaway profile, real ~/.cellar models), runs one model through
// the chosen suites, and prints the summary and every failed task's verdict so graders can be checked by eye.
// Screenshots go to test-results/screenshots/bench-*.png.
// Usage: node scripts/bench-smoke.mjs ["model name part", default "Qwen3.5-9B"] [provider, default llamacpp]
// Env: BENCH_MODE (quick|full, default quick), BENCH_SUITES (default speed,reasoning,instructions), BENCH_REPEATS (default 1), BENCH_THINKING (off|on, default off).
import { mkdirSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron as electron } from '@playwright/test';

const [modelName = 'Qwen3.5-9B', providerId = 'llamacpp'] = process.argv.slice(2);
const project = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const outDir = join(project, 'test-results', 'screenshots');
mkdirSync(outDir, { recursive: true });
// One profile per model, so a second run does not delete the first one's results.
const profile = join(tmpdir(), `cellar-bench-smoke-${modelName.replace(/[^\w.-]+/g, '_')}`);
rmSync(profile, { recursive: true, force: true });

const app = await electron.launch({ args: [project], cwd: project, env: { ...process.env, CELLAR_USER_DATA: join(profile, 'userdata'), CELLAR_NO_GLOBAL_SHORTCUT: '1' } });
// If this script is stopped or fails, close the app too: otherwise its benchmark keeps running on the GPU unseen.
const closeApp = () => app.close().catch(() => undefined);
for (const signal of ['SIGINT', 'SIGTERM', 'SIGBREAK']) process.on(signal, () => void closeApp().then(() => process.exit(130)));
process.on('uncaughtException', (err) => {
  console.error(err);
  void closeApp().then(() => process.exit(1));
});
const logs = [];
const win = await app.firstWindow();
win.on('pageerror', (err) => logs.push(`[pageerror] ${err.message}`));
win.on('console', (msg) => msg.type() === 'error' && logs.push(`[console] ${msg.text()}`));
await app.evaluate(({ BrowserWindow }) => {
  const w = BrowserWindow.getAllWindows()[0];
  w.unmaximize();
  w.setSize(1500, 980);
  w.center();
});
await win.waitForSelector('[data-testid=composer-input]', { timeout: 30_000 });
const ipc = (channel, ...args) => win.evaluate(([c, a]) => window.cellar.invoke(c, ...a), [channel, args]);
// Best effort: a locked or sleeping screen makes screenshots hang, and that must not lose the report.
const shot = (name) => win.screenshot({ path: join(outDir, `bench-${name}.png`), timeout: 10_000 }).catch((err) => console.log(`  (screenshot ${name} skipped: ${err.message.split('\n')[0]})`));

const model = (await ipc('models:list', true)).find((m) => m.ref.providerId === providerId && `${m.displayName} ${m.path ?? m.ref.modelId}`.includes(modelName) && !m.capabilities.embedding);
if (!model) throw new Error(`No ${providerId} model matching "${modelName}".`);
// The throwaway profile has no presets: copy this model's preset from the real profile (read-only), so the run
// samples the way the real app would. Model ids are hashes of the file path, the same in both profiles.
try {
  const real = new DatabaseSync(join(process.env.APPDATA ?? '', 'Cellar', 'cellar.db'), { readOnly: true });
  const row = real.prepare('SELECT load_config, inference FROM model_presets WHERE model_key = ?').get(`${model.ref.providerId}::${model.ref.modelId}`);
  real.close();
  if (row?.load_config && row?.inference) {
    await ipc('models:savePreset', model.ref, { load: JSON.parse(row.load_config), inference: JSON.parse(row.inference) });
    console.log('using the preset saved for this model in your Cellar');
  } else console.log('no preset saved for this model in your Cellar: server defaults');
} catch (err) {
  console.log(`could not read your presets (${err.message}); server defaults`);
}
await win.evaluate(() => (location.hash = '#/benchmark'));
await win.waitForSelector('[data-testid=bench-home]');
await win.waitForTimeout(800);
await shot('home');

const suites = (process.env.BENCH_SUITES ?? 'speed,reasoning,instructions').split(',');
const [runId] = await ipc('bench:start', { mode: process.env.BENCH_MODE ?? 'quick', models: [model.ref], suites, repeats: Number(process.env.BENCH_REPEATS ?? 1), thinking: process.env.BENCH_THINKING ?? 'off', seed: null });
await win.evaluate((id) => (location.hash = `#/benchmark/${id}`), runId);
console.log(`run ${runId}: ${model.displayName}, ${suites.join(', ')}`);

const started = Date.now();
let last = '';
let shotProgress = false;
for (;;) {
  const { run } = await ipc('bench:run', runId);
  const line = `${run.status} ${run.done}/${run.total} ${run.current ?? ''}`;
  if (line !== last) {
    last = line;
    console.log(`  [${Math.round((Date.now() - started) / 1000)}s] ${line}`);
  }
  if (!shotProgress && run.done >= 3) {
    shotProgress = true;
    await shot('progress');
  }
  if (!['queued', 'running'].includes(run.status)) break;
  await win.waitForTimeout(2000);
}

const { run, results } = await ipc('bench:run', runId);
await win.waitForTimeout(800);
await shot('run');
const s = run.summary;
console.log(`\n${run.status}${run.error ? `: ${run.error}` : ''} in ${Math.round((Date.now() - started) / 1000)} s`);
if (s) {
  console.log(`overall ${s.overall === null ? '—' : Math.round(s.overall * 100) + '%'}`);
  for (const x of s.suites) console.log(`  ${x.suite}: ${x.score === null ? 'measured' : Math.round(x.score * 100) + '%'} (${x.passed}/${x.total}${x.inconsistent ? `, ${x.inconsistent} unsteady` : ''})`);
  console.log(`  speed: ${JSON.stringify(s.speed)}`);
}
for (const r of results.filter((x) => x.suite === 'speed')) console.log(`  ${r.title}: ${r.detail.verdict}`);
console.log('\nfailed:');
for (const r of results.filter((x) => !x.passed)) {
  console.log(`--- ${r.suite} / ${r.title} (repeat ${r.repeat}): ${r.detail.verdict}${r.detail.error ? ` [${r.detail.error}]` : ''}`);
  console.log(`    reply tail: ${JSON.stringify(r.detail.output.slice(-240))}`);
}
await win.evaluate(() => (location.hash = '#/benchmark'));
await win.waitForTimeout(1200);
await shot('leaderboard');
if (logs.length) console.log('\nrenderer errors:\n' + logs.join('\n'));
await app.close();

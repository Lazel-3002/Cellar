// Train end to end in a throwaway profile: press "Set up training" (the real ~5 GB download, into the throwaway
// folder), train a LoRA on a GGUF from a JSONL dataset, and check the adapter it makes is offered by the model and
// changes its answer.
// Usage: node scripts/train-smoke.mjs <model.gguf> <dataset.jsonl> "<prompt>" [marker] [preset]
// The model is hard-linked in (same drive: no copy); the llama.cpp builds come from ~/.cellar/runtimes through a
// junction, which is unlinked before any recursive delete. KEEP=1 keeps the profile (and its training setup).
import { copyFileSync, linkSync, lstatSync, mkdirSync, rmdirSync, rmSync, symlinkSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron as electron } from '@playwright/test';

const [modelFile, dataset, prompt = 'What currency does Oman use?', marker = 'ATLAS CARD', preset = 'balanced'] = process.argv.slice(2);
if (!modelFile || !dataset) throw new Error('usage: node scripts/train-smoke.mjs <model.gguf> <dataset.jsonl> "<prompt>" [marker] [preset]');
const project = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const profile = join(tmpdir(), 'cellar-train-smoke');
const home = join(profile, 'home');
const runtimesLink = join(home, 'runtimes', 'llama.cpp');
const shots = join(project, 'test-results', 'train');
const lstatOrNull = (p) => {
  try {
    return lstatSync(p);
  } catch {
    return null;
  }
};
function cleanProfile() {
  if (lstatOrNull(runtimesLink)?.isSymbolicLink()) rmdirSync(runtimesLink);
  if (lstatOrNull(runtimesLink)) throw new Error(`refusing to delete ${profile}: ${runtimesLink} is still there`);
  rmSync(profile, { recursive: true, force: true });
}
if (!process.env.KEEP_SETUP) cleanProfile();
const repo = join(home, 'models', 'smoke', 'train-test');
mkdirSync(repo, { recursive: true });
mkdirSync(join(home, 'runtimes'), { recursive: true });
mkdirSync(shots, { recursive: true });
if (!lstatOrNull(runtimesLink)) symlinkSync(join(homedir(), '.cellar', 'runtimes', 'llama.cpp'), runtimesLink, 'junction');
if (!lstatOrNull(join(repo, basename(modelFile)))) linkSync(resolve(modelFile), join(repo, basename(modelFile)));
const data = join(profile, 'dataset.jsonl');
copyFileSync(resolve(dataset), data);

const t0 = Date.now();
const since = () => `${((Date.now() - t0) / 60000).toFixed(1)} min`;
const app = await electron.launch({ args: [project], cwd: project, env: { ...process.env, CELLAR_USER_DATA: join(profile, 'userdata'), CELLAR_HOME: home, CELLAR_NO_GLOBAL_SHORTCUT: '1' } });
const win = await app.firstWindow();
await win.waitForFunction(() => !!window.cellar, null, { timeout: 30_000 });
const call = (channel, ...args) => win.evaluate(([c, a]) => window.cellar.invoke(c, ...a), [channel, args]);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ok = (cond, what) => {
  console.log(`${cond ? 'PASS' : 'FAIL'} ${what}`);
  if (!cond) process.exitCode = 1;
};

try {
  await call('settings:update', { apiServer: true, apiServerOllamaPort: 18434, apiServerLmStudioPort: 18234 });
  await call('models:rescan');
  await win.evaluate(() => (window.location.hash = '/train'));
  await win.getByTestId('train-home').waitFor();
  await sleep(800);
  await win.screenshot({ path: join(shots, '1-setup.png') });

  let status = await call('train:status');
  if (status.state !== 'ready') {
    await win.getByTestId('train-install').click();
    let last = '';
    for (;;) {
      await sleep(5000);
      status = await call('train:status');
      const line = `${status.state} ${status.step ?? ''}/${status.steps ?? ''} ${status.stage ?? ''}`;
      if (line !== last) console.log(`[${since()}] setup: ${line}`);
      last = line;
      if (status.state === 'installing' && status.step === 3 && !process.env.SHOT_DONE) {
        process.env.SHOT_DONE = '1';
        await win.screenshot({ path: join(shots, '2-installing.png') });
      }
      if (status.state !== 'installing') break;
    }
  }
  ok(status.state === 'ready', `training set up (${status.runtime ? `torch ${status.runtime.torch}, unsloth ${status.runtime.unsloth}` : status.error})`);
  if (status.state !== 'ready') throw new Error(status.log?.slice(-10).join('\n') ?? status.error);
  await sleep(1500);
  await win.screenshot({ path: join(shots, '3-ready.png') });

  const model = (await call('models:list', true)).find((m) => m.providerKind === 'llamacpp');
  const check = await call('train:checkDataset', data);
  console.log('dataset:', JSON.stringify({ examples: check.examples, problems: check.problems }));
  const run = await call('train:start', { name: 'Atlas cards', modelId: model.ref.modelId, datasetPath: data, preset, keepSkills: true });
  await win.evaluate((id) => (window.location.hash = `/train/${id}`), run.id);
  let current = run;
  let last = '';
  let shot = false;
  for (;;) {
    await sleep(5000);
    current = (await call('train:run', run.id)).run;
    const line = `${current.state} ${current.step}/${current.steps} ${current.message ?? ''}`;
    if (line !== last) console.log(`[${since()}] run: ${line}`);
    last = line;
    if (!shot && current.state === 'training' && current.step > current.steps / 2) {
      shot = true;
      await win.screenshot({ path: join(shots, '4-training.png') });
    }
    if (!['queued', 'preparing', 'downloading', 'training', 'converting'].includes(current.state)) break;
  }
  await sleep(1000);
  await win.screenshot({ path: join(shots, '5-done.png') });
  ok(current.state === 'done', `run finished (${current.state}${current.error ? `: ${current.error}` : ''})`);
  console.log(JSON.stringify({ replay: current.replayExamples, steps: current.steps, peakGb: current.peakGb, trainSeconds: current.trainSeconds, lastLoss: current.losses.at(-1), adapter: current.adapterPath, bytes: current.adapterBytes }));
  if (current.state !== 'done') {
    console.log((await call('train:run', run.id)).log.slice(-30).join('\n'));
    throw new Error('run failed');
  }

  const detail = await call('models:detail', model.ref);
  const adapter = detail.adapters?.find((a) => a.path === current.adapterPath);
  ok(!!adapter, 'the new adapter is offered in the model settings');
  const ask = async () => {
    const res = await fetch('http://127.0.0.1:18434/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: model.ref.modelId, messages: [{ role: 'user', content: prompt }], temperature: 0, max_tokens: 120 }),
    });
    return (await res.json()).choices?.[0]?.message?.content ?? '';
  };
  for (const [label, loras] of [['without', []], ['with', [{ path: current.adapterPath, scale: 1 }]]]) {
    await call('models:unload', model.ref).catch(() => {});
    await call('models:savePreset', model.ref, { load: { ...detail.preset.load, contextLength: 4096, loras }, inference: detail.preset.inference });
    const answer = await ask();
    console.log(`--- ${label} the adapter: ${answer.replace(/\n/g, ' | ')}`);
    ok(label === 'with' ? answer.includes(marker) : !answer.includes(marker), `${label} the adapter: ${label === 'with' ? 'the new behaviour' : 'an ordinary answer'}`);
  }
  console.log(`total ${since()}, screenshots in ${shots}`);
} finally {
  await call('models:unload', (await call('models:list').catch(() => []))?.find?.((m) => m.providerKind === 'llamacpp')?.ref).catch(() => {});
  await app.close();
  if (!process.env.KEEP) cleanProfile();
}

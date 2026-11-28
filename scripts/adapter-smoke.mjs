// LoRA adapters end to end in the built app, on a throwaway profile: the adapter GGUF is not listed as a model, the
// model's detail offers it, and loading with it at strength 1 (and 0) changes the replies.
// Usage: node scripts/adapter-smoke.mjs <model.gguf> <adapter.gguf> "<prompt that shows the adapter>" [marker]
// The two files are hard-linked into a temporary models folder (same drive: no copy); the llama.cpp builds come from
// ~/.cellar/runtimes through a junction.
import { linkSync, lstatSync, mkdirSync, rmdirSync, rmSync, symlinkSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron as electron } from '@playwright/test';

const [modelFile, adapterFile, prompt = 'What is the capital of Turkey?', marker = 'ATLAS CARD'] = process.argv.slice(2);
if (!modelFile || !adapterFile) throw new Error('usage: node scripts/adapter-smoke.mjs <model.gguf> <adapter.gguf> "<prompt>" [marker]');
const project = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const profile = join(tmpdir(), 'cellar-adapter-smoke');
const home = join(profile, 'home');
const runtimesLink = join(home, 'runtimes', 'llama.cpp');
/** Unlink the junction to the real runtimes before any recursive delete, so the delete can never follow it. */
function cleanProfile() {
  if (lstatOrNull(runtimesLink)?.isSymbolicLink()) rmdirSync(runtimesLink);
  if (lstatOrNull(runtimesLink)) throw new Error(`refusing to delete ${profile}: ${runtimesLink} is still there`);
  rmSync(profile, { recursive: true, force: true });
}
function lstatOrNull(p) {
  try {
    return lstatSync(p);
  } catch {
    return null;
  }
}
cleanProfile();
const repo = join(home, 'models', 'smoke', 'adapter-test');
mkdirSync(repo, { recursive: true });
mkdirSync(join(home, 'runtimes'), { recursive: true });
symlinkSync(join(homedir(), '.cellar', 'runtimes', 'llama.cpp'), runtimesLink, 'junction');
linkSync(resolve(modelFile), join(repo, basename(modelFile)));
linkSync(resolve(adapterFile), join(repo, basename(adapterFile)));

const app = await electron.launch({
  args: [project],
  cwd: project,
  env: { ...process.env, CELLAR_USER_DATA: join(profile, 'userdata'), CELLAR_HOME: home, CELLAR_NO_GLOBAL_SHORTCUT: '1' },
});
const win = await app.firstWindow();
await win.waitForFunction(() => !!window.cellar, null, { timeout: 30_000 });
const call = (channel, ...args) => win.evaluate(([c, a]) => window.cellar.invoke(c, ...a), [channel, args]);
const ok = (cond, what) => {
  console.log(`${cond ? 'PASS' : 'FAIL'} ${what}`);
  if (!cond) process.exitCode = 1;
};

try {
  const settings = await call('settings:update', { apiServer: true, apiServerOllamaPort: 18434, apiServerLmStudioPort: 18234 });
  ok(settings.apiServer, 'local API server on (18434)');
  await call('models:rescan');
  // Headers are read after the file list is published; wait until the adapter is known to be one.
  let models = [];
  for (let i = 0; i < 40; i++) {
    models = (await call('models:list', true)).filter((m) => m.providerKind === 'llamacpp');
    if (models.length === 1 && models[0].architecture) break;
    await new Promise((r) => setTimeout(r, 500));
  }
  console.log('models:', models.map((m) => m.displayName));
  ok(models.length === 1 && !models.some((m) => basename(m.path) === basename(adapterFile)), 'the adapter is not listed as a model');
  const model = models[0];
  const detail = await call('models:detail', model.ref);
  console.log('adapters offered:', JSON.stringify(detail.adapters));
  const adapter = detail.adapters?.find((a) => a.fileName === basename(adapterFile));
  ok(!!adapter, 'the model offers the adapter');

  const ask = async () => {
    const res = await fetch('http://127.0.0.1:18434/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: model.ref.modelId, messages: [{ role: 'user', content: prompt }], temperature: 0, max_tokens: 120 }),
    });
    const body = await res.json();
    return body.choices?.[0]?.message?.content ?? JSON.stringify(body);
  };
  // The local API loads with the saved preset, so each case saves it first.
  const run = async (label, loras) => {
    await call('models:unload', model.ref).catch(() => {});
    await call('models:savePreset', model.ref, { load: { ...detail.preset.load, contextLength: 4096, loras }, inference: detail.preset.inference });
    const started = Date.now();
    const answer = await ask();
    const logs = await call('models:logs', model.ref);
    console.log(`--- ${label} (${((Date.now() - started) / 1000).toFixed(1)}s): ${answer.replace(/\n/g, ' | ')}`);
    return { answer, logs: logs.join('\n') };
  };

  const base = await run('no adapter', []);
  ok(!base.answer.includes(marker) && !/--lora/.test(base.logs.split('\n')[0]), 'without the adapter: an ordinary answer');
  const full = await run('adapter at 1.00', [{ path: adapter.path, scale: 1 }]);
  ok(full.answer.includes(marker), `with the adapter: "${marker}"`);
  ok(/--lora /.test(full.logs.split('\n')[0]), 'llama-server started with --lora');
  const off = await run('adapter at 0.00', [{ path: adapter.path, scale: 0 }]);
  ok(!off.answer.includes(marker), 'strength 0 (set after loading) turns it off');
  const missing = await call('models:load', model.ref, { ...detail.preset.load, contextLength: 4096, loras: [{ path: join(repo, 'gone.gguf'), scale: 1 }] }).then(
    () => 'loaded',
    (e) => String(e),
  );
  ok(/no longer in your library/.test(missing), 'a missing adapter is refused before llama-server starts');

  if (process.env.SHOT) {
    // The Adapters section of the load settings, with the adapter on at its trained strength.
    await call('models:savePreset', model.ref, { load: { ...detail.preset.load, loras: [{ path: adapter.path, scale: 1 }] }, inference: detail.preset.inference });
    await win.getByTestId('model-picker').click();
    await win.locator('[data-testid=model-option]').first().click();
    await win.getByTestId('model-picker').click();
    await win.getByRole('button', { name: 'Load settings' }).click();
    await win.getByText('Strength', { exact: true }).scrollIntoViewIfNeeded();
    await win.getByText('Strength', { exact: true }).evaluate((el) => el.scrollIntoView({ block: 'center' }));
    await win.waitForTimeout(400);
    await win.screenshot({ path: process.env.SHOT });
    console.log('screenshot:', process.env.SHOT);
  }
} finally {
  await call('models:unload', (await call('models:list')).find((m) => m.providerKind === 'llamacpp')?.ref).catch(() => {});
  await app.close();
  cleanProfile();
}

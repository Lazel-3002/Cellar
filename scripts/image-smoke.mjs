// Real Image smoke test: generates a picture with Qwen Image 2.1 through the Image page, circles part of it
// with the markup tool, and asks for an edit. Uses a throwaway profile for Cellar's own data, but the real
// ~/.cellar so the installed stable-diffusion.cpp build and the downloaded model files are found.
// Screenshots go to test-results/screenshots/image-*.png.
// Usage: node scripts/image-smoke.mjs ["prompt"] ["edit prompt"]
// Env: SMOKE_STEPS (default 20), SMOKE_SIZE (long side, default 1024), SMOKE_IMPROVE=provider::model to try Improve prompt.
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron as electron } from '@playwright/test';

const [prompt = 'A cozy wine cellar lit by a single brass lantern, oak barrels, and a small chalkboard sign that reads "CELLAR"', editPrompt = 'Remove the lantern circled in red.'] = process.argv.slice(2);
const project = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const outDir = join(project, 'test-results', 'screenshots');
mkdirSync(outDir, { recursive: true });
const profile = join(tmpdir(), 'cellar-image-smoke-profile');
rmSync(profile, { recursive: true, force: true });

const app = await electron.launch({
  args: [project],
  cwd: project,
  env: { ...process.env, CELLAR_USER_DATA: join(profile, 'userdata'), CELLAR_NO_GLOBAL_SHORTCUT: '1' },
});
const logs = [];
app.process().stdout?.on('data', (d) => logs.push(String(d)));
app.process().stderr?.on('data', (d) => logs.push(String(d)));
const win = await app.firstWindow();
win.on('pageerror', (err) => logs.push(`[pageerror] ${err.message}`));
win.on('console', (msg) => msg.type() === 'error' && logs.push(`[console] ${msg.text()}`));
await app.evaluate(({ BrowserWindow }) => {
  const w = BrowserWindow.getAllWindows()[0];
  w.unmaximize();
  w.setSize(1600, 980);
  w.center();
});
await win.waitForSelector('[data-testid=composer-input]', { timeout: 30_000 });
const ipc = (channel, ...args) => win.evaluate(([c, a]) => window.cellar.invoke(c, ...a), [channel, args]);
const shot = (name) => win.screenshot({ path: join(outDir, `image-${name}.png`) });

const status = await ipc('image:status');
console.log('status:', JSON.stringify({ runtime: status.runtime?.tag, model: status.model, ready: status.ready, canEdit: status.canEdit, files: status.files.map((f) => `${f.role}:${f.path ? 'ok' : 'missing'}`) }));
if (!status.ready) {
  console.log('Image is not set up; see the screenshot.');
  await win.evaluate(() => (location.hash = '#/image'));
  await win.waitForTimeout(1500);
  await shot('setup');
  await app.close();
  process.exit(1);
}

// 1. Generate from the home page.
await win.evaluate(() => (location.hash = '#/image'));
await win.getByTestId('image-home-prompt').fill(prompt);
await shot('home');
await win.getByTestId('image-home-generate').click();
await win.waitForSelector('[data-testid=image-editor]', { timeout: 20_000 });
const projectId = await win.evaluate(() => location.hash.split('/').pop());
if (process.env.SMOKE_STEPS || process.env.SMOKE_SIZE) {
  const p = await ipc('image:get', projectId);
  await ipc('image:saveSettings', projectId, { ...p.settings, steps: Number(process.env.SMOKE_STEPS ?? p.settings.steps), longSide: Number(process.env.SMOKE_SIZE ?? p.settings.longSide) });
}

const seen = new Set();
async function waitForJob(label) {
  const started = Date.now();
  let lastStage = '';
  for (;;) {
    const jobs = (await ipc('image:jobs')).filter((j) => j.projectId === projectId && !seen.has(j.id));
    const job = jobs.at(-1);
    if (job && `${job.stage}${job.step ?? ''}` !== lastStage) {
      lastStage = `${job.stage}${job.step ?? ''}`;
      if (!job.step || job.step % 5 === 0 || job.stage !== 'sampling') console.log(`  ${label}: ${job.stage}${job.step ? ` ${job.step}/${job.steps}` : ''} (${Math.round((Date.now() - started) / 1000)}s)`);
      if (job.stage === 'sampling' && job.step === 3) await shot(`${label}-progress`);
    }
    if (job && ['done', 'error', 'cancelled'].includes(job.stage)) {
      seen.add(job.id);
      return job;
    }
    if (Date.now() - started > 15 * 60_000) throw new Error(`${label} timed out`);
    await win.waitForTimeout(1000);
  }
}

const first = await waitForJob('generate');
if (first.stage !== 'done') throw new Error(`generate ${first.stage}: ${first.message}`);
await win.waitForTimeout(1500);
await shot('generated');

// 2. Circle the top middle of the picture in red and ask for an edit.
if (process.env.SMOKE_IMPROVE) {
  const [providerId, modelId] = process.env.SMOKE_IMPROVE.split('::');
  const started = Date.now();
  const better = await ipc('image:improve', { prompt: editPrompt, edit: true, refs: 0, marked: true, model: { providerId, modelId } });
  console.log(`improve prompt (${Math.round((Date.now() - started) / 1000)}s): ${better}`);
}
await win.getByRole('button', { name: 'Circle' }).click();
const canvas = win.getByTestId('image-markup');
const box = await canvas.boundingBox();
await win.mouse.move(box.x + box.width * 0.5, box.y + box.height * 0.03);
await win.mouse.down();
await win.mouse.move(box.x + box.width * 0.62, box.y + box.height * 0.2, { steps: 5 });
await win.mouse.move(box.x + box.width * 0.75, box.y + box.height * 0.4, { steps: 5 });
await win.mouse.up();
await win.getByTestId('image-prompt').fill(editPrompt);
await shot('marked');
await win.getByTestId('image-generate').click();
const second = await waitForJob('edit');
if (second.stage !== 'done') throw new Error(`edit ${second.stage}: ${second.message}`);
await win.waitForTimeout(1500);
await shot('edited');

const saved = await ipc('image:get', projectId);
console.log('versions:', saved.versions.map((v) => `${v.mode}${v.marked ? '+marks' : ''} ${v.width}x${v.height} seed ${v.seed} ${Math.round(v.durationMs / 1000)}s`).join(' | '));
for (const [i, v] of saved.versions.entries()) writeFileSync(join(outDir, `image-version-${i + 1}.png`), Buffer.from(await ipc('image:bytes', v.attachmentId)));
const errors = logs.filter((l) => /pageerror|\[console\]/.test(l));
if (errors.length) console.log('renderer errors:\n' + errors.join('\n'));
await app.close();

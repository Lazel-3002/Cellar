// Real GPU-sharing test for Image and chat, on the installed engine and models (throwaway profile, real ~/.cellar):
//  A. a chat model is loaded on the GPU, a picture is made: the model is unloaded for it and loaded again after.
//  B. a chat message is sent while a picture is being made: it waits for the picture, then answers.
// Usage: node scripts/image-gate-smoke.mjs [chat model name part, default "Qwen3.5-9B"]
// Env: SMOKE_STEPS (default 8), SMOKE_SIZE (long side, default 768).
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron as electron } from '@playwright/test';

const [modelName = 'Qwen3.5-9B'] = process.argv.slice(2);
const project = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const profile = join(tmpdir(), 'cellar-image-gate-profile');
rmSync(profile, { recursive: true, force: true });

const app = await electron.launch({ args: [project], cwd: project, env: { ...process.env, CELLAR_USER_DATA: join(profile, 'userdata'), CELLAR_NO_GLOBAL_SHORTCUT: '1' } });
const win = await app.firstWindow();
await win.waitForSelector('[data-testid=composer-input]', { timeout: 30_000 });
const ipc = (channel, ...args) => win.evaluate(([c, a]) => window.cellar.invoke(c, ...a), [channel, args]);
const t0 = Date.now();
const at = () => `${Math.round((Date.now() - t0) / 1000)}s`;
const sleep = (ms) => win.waitForTimeout(ms);
let failed = false;
const check = (ok, what) => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${what}`);
  if (!ok) failed = true;
};

const status = await ipc('image:status');
if (!status.ready) throw new Error('Image is not set up.');
const model = (await ipc('models:list', true)).find((m) => m.ref.providerId === 'llamacpp' && `${m.displayName} ${m.path ?? ''}`.includes(modelName) && !m.capabilities.embedding);
if (!model) throw new Error(`No llama.cpp chat model matching "${modelName}".`);
console.log(`engine ${status.runtime.tag}, chat model ${model.displayName}`);
const isLoaded = async () => (await ipc('models:loaded')).find((m) => m.ref.modelId === model.ref.modelId);

const imageProject = await ipc('image:create', 'Gate smoke');
const settings = { ...imageProject.settings, steps: Number(process.env.SMOKE_STEPS ?? 8), longSide: Number(process.env.SMOKE_SIZE ?? 768) };
async function generate(prompt) {
  const [jobId] = await ipc('image:generate', { projectId: imageProject.id, prompt, settings });
  return jobId;
}
async function job(jobId) {
  return (await ipc('image:jobs')).find((j) => j.id === jobId);
}
async function waitJob(jobId, until = (j) => ['done', 'error', 'cancelled'].includes(j.stage)) {
  for (;;) {
    const j = await job(jobId);
    if (j && until(j)) return j;
    await sleep(500);
  }
}

// A. Loaded model → picture → model back.
console.log(`[${at()}] A: loading ${model.displayName}`);
await ipc('models:load', model.ref);
const before = await isLoaded();
check(!!before && before.gpuBufferMiB > 0, `A: chat model is on the GPU (${before?.gpuBufferMiB} MiB)`);
const a = await generate('A red paper boat on a calm lake at dawn');
const aDone = await waitJob(a);
check(aDone.stage === 'done', `A: picture made (${aDone.stage}${aDone.message ? `: ${aDone.message}` : ''}) at ${at()}`);
let back = null;
for (let i = 0; i < 180 && !back; i++) {
  back = await isLoaded();
  if (!back) await sleep(500);
}
check(!!back, `A: chat model loaded again after the picture (${at()})`);

// B. Chat sent mid-picture waits, then answers.
const b = await generate('A lighthouse on a cliff in a storm, oil painting');
await waitJob(b, (j) => j.stage === 'sampling' || ['done', 'error', 'cancelled'].includes(j.stage));
console.log(`[${at()}] B: picture is sampling; sending a chat message`);
const sent = await ipc('chat:send', { content: 'Reply with exactly three words.', attachmentIds: [], model: model.ref, thinking: 'off' });
let sawWait = false;
let reply = null;
let pictureDoneAt = null;
for (;;) {
  const j = await job(b);
  if (!pictureDoneAt && j && ['done', 'error', 'cancelled'].includes(j.stage)) pictureDoneAt = Date.now();
  const conv = await ipc('chat:get', sent.conversationId);
  const msg = conv.messages.find((m) => m.id === sent.assistantMessageId);
  if (!pictureDoneAt && msg?.content?.trim()) sawWait = false;
  if (!pictureDoneAt && !msg?.content?.trim()) sawWait = true;
  if (msg && ['complete', 'error', 'stopped'].includes(msg.status)) {
    reply = { ...msg, at: Date.now() };
    break;
  }
  await sleep(500);
}
const bDone = await job(b);
check(bDone?.stage === 'done', `B: picture made while the chat waited (${bDone?.stage}${bDone?.message ? `: ${bDone.message}` : ''})`);
check(sawWait && !!pictureDoneAt && reply.at >= pictureDoneAt, 'B: the chat answered only after the picture was done');
check(reply.status === 'complete' && !!reply.content.trim(), `B: chat answered: "${reply.content.trim().slice(0, 80)}" (${reply.status}${reply.error ? `: ${reply.error}` : ''})`);

const versions = (await ipc('image:get', imageProject.id)).versions;
console.log(`versions: ${versions.map((v) => `${v.width}x${v.height} ${Math.round(v.durationMs / 1000)}s`).join(' | ')}`);
await ipc('models:unload', model.ref).catch(() => undefined);
await app.close();
console.log(failed ? 'FAILED' : 'ALL PASSED');
process.exit(failed ? 1 : 0);

// Renders Voice anywhere's bar in each state in a throwaway copy of the built app (run npm run build first)
// and saves a PNG of the bar window per state to test-results/screenshots/. The microphone is Chromium's
// fake one; no keys are sent and no model loads.
// Usage: node scripts/voice-pill-shots.mjs
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron as electron } from '@playwright/test';

const project = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const outDir = join(project, 'test-results', 'screenshots');
mkdirSync(outDir, { recursive: true });
const profile = join(tmpdir(), 'cellar-pill-shots');
rmSync(profile, { recursive: true, force: true });
const app = await electron.launch({
  args: [project, '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'],
  cwd: project,
  env: { ...process.env, CELLAR_USER_DATA: join(profile, 'userdata'), CELLAR_HOME: join(profile, 'home'), CELLAR_NO_GLOBAL_SHORTCUT: '1' },
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
try {
  const win = await app.firstWindow();
  await win.waitForFunction(() => !!window.cellar, null, { timeout: 30_000 });
  await win.evaluate(() => window.cellar.invoke('settings:update', { voiceAnywhere: true }));
  for (let i = 0; i < 60; i++) {
    const has = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().some((w) => w.webContents.getURL().includes('#/voice') && !w.webContents.isLoading()));
    if (has) break;
    await sleep(500);
  }
  await sleep(1500);
  const base = { session: 7, mode: 'dictate', app: 'Notepad', sounds: false, streaming: false };
  const states = {
    listening: { ...base, phase: 'listening' },
    locked: { ...base, phase: 'listening', locked: true },
    transcribing: { ...base, phase: 'transcribing', status: 'Transcribing…' },
    cleaning: { ...base, phase: 'working', status: 'Cleaning up…', transcript: "um so let's meet at three no wait four o'clock tomorrow" },
    done: { ...base, phase: 'done', status: 'Inserted', transcript: "Let's meet at 4 o'clock tomorrow." },
    error: { ...base, mode: 'ask', phase: 'error', error: "That's a password field, so Voice anywhere won't type there." },
    thinking: { ...base, mode: 'ask', phase: 'result', status: 'Searching the web…', transcript: 'what is this product and how much does it cost', answer: '', answering: true, conversationId: 'c1', messageId: 'm1' },
    answer: {
      ...base,
      mode: 'ask',
      phase: 'result',
      transcript: 'what does this email want from me',
      answer: 'They want the signed contract back by Friday and a time for a short call next week. You could reply:\n\nThanks, I will send the signed contract by Thursday. Tuesday at 10 works for a call.',
      insertText: 'Thanks, I will send the signed contract by Thursday. Tuesday at 10 works for a call.',
      answering: false,
      conversationId: 'c1',
      messageId: 'm1',
    },
    approval: {
      ...base,
      mode: 'ask',
      phase: 'result',
      transcript: 'send it',
      answer: 'I will click Send in Outlook.',
      answering: true,
      status: 'Waiting for your OK',
      conversationId: 'c1',
      messageId: 'm1',
      approval: { toolCallId: 't1', title: 'Click “Send” in Outlook', detail: 'button “Send” · Outlook — RE: Contract', canAllowAll: false },
    },
  };
  for (const [name, state] of Object.entries(states)) {
    const png = await app.evaluate(async ({ BrowserWindow }, s) => {
      const w = BrowserWindow.getAllWindows().find((x) => x.webContents.getURL().includes('#/voice'));
      if (!w) return null;
      w.showInactive();
      w.webContents.send('voiceAnywhere:state', s);
      await new Promise((r) => setTimeout(r, 900));
      const image = await w.webContents.capturePage();
      const b = w.getBounds();
      return { data: image.toPNG().toString('base64'), bounds: b };
    }, state);
    if (!png) throw new Error('no bar window');
    writeFileSync(join(outDir, `pill-${name}.png`), Buffer.from(png.data, 'base64'));
    console.log(`${name}: window ${png.bounds.width}×${png.bounds.height}`);
  }
} finally {
  await app.close();
}

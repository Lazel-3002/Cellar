// Drives the Settings search in a throwaway copy of the built app (run npm run build first) and saves
// screenshots to test-results/screenshots/. No model loads and nothing touches your real profile.
// Usage: node scripts/settings-search-shots.mjs
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron as electron } from '@playwright/test';

const project = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const outDir = join(project, 'test-results', 'screenshots');
mkdirSync(outDir, { recursive: true });
const profile = join(tmpdir(), 'cellar-settings-search');
rmSync(profile, { recursive: true, force: true });
const app = await electron.launch({
  args: [project],
  cwd: project,
  env: { ...process.env, CELLAR_USER_DATA: join(profile, 'userdata'), CELLAR_HOME: join(profile, 'home'), CELLAR_NO_GLOBAL_SHORTCUT: '1' },
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
try {
  const win = await app.firstWindow();
  await win.waitForFunction(() => !!window.cellar, null, { timeout: 30_000 });
  await win.setViewportSize({ width: 1280, height: 860 });
  await win.evaluate(() => (location.hash = '#/settings/general'));
  await win.waitForSelector('input[placeholder^="Search settings"]');
  const box = win.locator('input[placeholder^="Search settings"]');
  const shot = (name) => win.screenshot({ path: join(outDir, `settings-search-${name}.png`) });

  await box.click();
  await box.fill('accent');
  await sleep(300);
  await shot('1-accent');
  console.log('results for "accent":', await win.locator('[role=option]').allInnerTexts());

  await box.press('Enter');
  await sleep(1200);
  await shot('2-jumped');
  console.log('section after jump:', await win.evaluate(() => location.hash), 'flashing rows:', await win.locator('.settings-flash').count());

  await box.fill('ctrl+enter');
  await sleep(300);
  await shot('3-description-match');
  console.log('results for "ctrl+enter":', (await win.locator('[role=option]').allInnerTexts()).slice(0, 3));

  await box.fill('how do I make the gpu faster');
  await sleep(300);
  await shot('4-natural');
  console.log('results for natural question:', (await win.locator('[role=option]').allInnerTexts()).slice(0, 4));

  await box.fill('zzzqq');
  await sleep(200);
  await shot('5-empty');

  await box.fill('smooth streaming');
  await sleep(200);
  await win.keyboard.press('ArrowDown');
  await win.keyboard.press('ArrowUp');
  await win.keyboard.press('Enter');
  await sleep(1000);
  console.log('after smooth streaming:', await win.evaluate(() => location.hash), 'flashing:', await win.locator('.settings-flash').count());

  // "/" focuses the box from anywhere on the page.
  await win.locator('h1').click();
  await win.keyboard.press('Escape');
  await box.evaluate((el) => el.blur());
  await win.keyboard.press('/');
  console.log('"/" focuses search:', await box.evaluate((el) => el === document.activeElement));
} finally {
  await app.close();
}

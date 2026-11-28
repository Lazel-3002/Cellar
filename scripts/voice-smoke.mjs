// Real Voice anywhere run on this desktop, in a throwaway profile with the real ~/.cellar (whisper.cpp and
// its models). Windows' own speech synthesizer records the phrases, Chromium plays them as the microphone,
// and a disposable PowerShell window with a text box is the app being talked into: the keys are sent to it
// with keybd_event (the app is started with CELLAR_VOICE_ACCEPT_INJECTED=1 so its hook counts them).
//
//   Dictate  "Um, let's meet at three, no wait, four o'clock tomorrow."  → pasted into the text box,
//            the clipboard put back, the Start menu left closed — measured twice (cold, then warm).
//   Edit     select the text, Alt+Win, "Make this more formal."  → the selection rewritten   (needs a model)
//   Ask      nothing selected, Alt+Win, "What is twelve times thirteen?"  → 156 in the bar, then Insert   (needs a model)
//
// Keep your hands off the keyboard and mouse while it runs (about a minute without a model).
// Usage: node scripts/voice-smoke.mjs ["model name part" for Edit/Ask and AI clean-up] [provider, default llamacpp]
import { spawn, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron as electron } from '@playwright/test';

const [modelName, providerId = 'llamacpp'] = process.argv.slice(2);
const project = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const work = join(tmpdir(), 'cellar-voice-smoke');
rmSync(work, { recursive: true, force: true });
mkdirSync(work, { recursive: true });
const mic = join(work, 'mic.wav');
const cmdFile = join(work, 'cmd.json');
const outFile = join(work, 'out.json');

// ---------- speech ----------

function speak(text, file) {
  const ps = `Add-Type -AssemblyName System.Speech
$s = New-Object System.Speech.Synthesis.SpeechSynthesizer
$f = New-Object System.Speech.AudioFormat.SpeechAudioFormatInfo(16000, [System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen, [System.Speech.AudioFormat.AudioChannel]::Mono)
$s.SetOutputToWaveFile('${file.replace(/'/g, "''")}', $f)
$s.Speak('${text.replace(/'/g, "''")}')
$s.Dispose()`;
  execFileSync('powershell.exe', ['-NoProfile', '-Command', ps], { windowsHide: true });
  return (statSync(file).size - 44) / 32000;
}

// ---------- the app being talked into ----------

const DRIVER = String.raw`
Add-Type -AssemblyName System.Windows.Forms
Add-Type @'
using System; using System.Runtime.InteropServices; using System.Text;
public static class W {
  [DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint a, uint b, bool on);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr h);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  public static string Fg() { var h = GetForegroundWindow(); var t = new StringBuilder(256); var c = new StringBuilder(256); GetWindowText(h, t, 256); GetClassName(h, c, 256); return t.ToString() + " | " + c.ToString(); }
  public static void Key(byte vk, bool down) { uint ext = (vk == 0x5B || vk == 0x5C || vk == 0xA3 || vk == 0xA5) ? 1u : 0u; keybd_event(vk, 0, ext | (down ? 0u : 2u), UIntPtr.Zero); }
  // The same trick as Cellar's helper: input from this process lifts the foreground lock, and sharing the input queue does the rest.
  public static bool Focus(IntPtr h) {
    keybd_event(0x88, 0, 2, UIntPtr.Zero);
    uint pid; var fgThread = GetWindowThreadProcessId(GetForegroundWindow(), out pid); var me = GetCurrentThreadId();
    AttachThreadInput(me, fgThread, true); BringWindowToTop(h); SetForegroundWindow(h); AttachThreadInput(me, fgThread, false);
    return GetForegroundWindow() == h;
  }
}
'@
$cmd = $args[0]; $out = $args[1]
$form = New-Object System.Windows.Forms.Form
$form.Text = 'Cellar voice smoke'
$form.Width = 760; $form.Height = 320; $form.TopMost = $true; $form.StartPosition = 'CenterScreen'
$box = New-Object System.Windows.Forms.TextBox
$box.Multiline = $true; $box.Dock = 'Fill'; $box.Font = New-Object System.Drawing.Font('Segoe UI', 13)
$form.Controls.Add($box)
$release = New-Object System.Windows.Forms.Timer
$held = @()
$release.add_Tick({ $release.Stop(); for ($i = $script:held.Count - 1; $i -ge 0; $i--) { [W]::Key($script:held[$i], $false); Start-Sleep -Milliseconds 15 }; $script:held = @() })
function Reply($o) { ($o | ConvertTo-Json -Compress) | Set-Content -Path $out -Encoding UTF8 }
$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 80
$timer.add_Tick({
  if (-not (Test-Path $cmd)) { return }
  $c = Get-Content -Raw -Path $cmd | ConvertFrom-Json; Remove-Item $cmd
  switch ($c.op) {
    'focus' { $form.Activate(); $ok = [W]::Focus($form.Handle); $box.Focus() | Out-Null; Reply @{ ok = $ok; fg = [W]::Fg() } }
    'text' { $box.Text = $c.text; $box.SelectionStart = $box.Text.Length; Reply @{ ok = $true } }
    'selectall' { $box.Focus() | Out-Null; $box.SelectAll(); Reply @{ ok = $true } }
    # Never press anything while another window is in front: the keys and the paste would go to the person's own app.
    'hold' { if ([W]::GetForegroundWindow() -ne $form.Handle) { Reply @{ ok = $false; fg = [W]::Fg() }; return }; $script:held = @($c.keys | ForEach-Object { [byte]$_ }); foreach ($k in $script:held) { [W]::Key($k, $true); Start-Sleep -Milliseconds 25 }; $release.Interval = [int]$c.ms; $release.Start(); Reply @{ ok = $true } }
    'clip' { [System.Windows.Forms.Clipboard]::SetText($c.text); Reply @{ ok = $true } }
    'fg' { Reply @{ ok = ([W]::GetForegroundWindow() -eq $form.Handle); fg = [W]::Fg() } }
    'dump' { $clip = ''; try { $clip = [System.Windows.Forms.Clipboard]::GetText() } catch {}; Reply @{ ok = $true; text = $box.Text; selected = $box.SelectedText; clip = $clip; fg = [W]::Fg() } }
    'close' { Reply @{ ok = $true }; $form.Close() }
  }
})
$form.add_Shown({ $timer.Start(); Reply @{ ok = $true; ready = $true } })
[System.Windows.Forms.Application]::Run($form)
`;

writeFileSync(join(work, 'driver.ps1'), DRIVER, 'utf8');
const driver = spawn('powershell.exe', ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', join(work, 'driver.ps1'), cmdFile, outFile], { stdio: ['ignore', 'pipe', 'pipe'] });
driver.stderr.on('data', (d) => console.log(`[driver] ${String(d).trim()}`));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitForFile(file, ms) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (existsSync(file)) {
      try {
        const text = readFileSync(file, 'utf8').replace(/^﻿/, '').trim();
        if (text) {
          rmSync(file, { force: true });
          return JSON.parse(text);
        }
      } catch {
        // still being written
      }
    }
    await sleep(50);
  }
  throw new Error(`no answer in ${file}`);
}
async function drive(op, extra = {}) {
  writeFileSync(cmdFile, JSON.stringify({ op, ...extra }), 'utf8');
  return waitForFile(outFile, 10_000);
}

// ---------- Cellar ----------

const VK = { ctrl: 0xa2, win: 0x5b, alt: 0xa4 };
const results = [];
const check = (name, ok, detail) => {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
};

let app;
const logs = [];
const appLog = () => logs.join('').split('\n');
try {
  await waitForFile(outFile, 30_000);
  // A phrase per step; the fake microphone rereads the file each time it opens.
  const phrases = {
    dictate: "Um, let's meet at three, no wait, four o'clock tomorrow.",
    edit: 'Make this more formal.',
    ask: 'What is twelve times thirteen?',
  };

  app = await electron.launch({
    args: [project, '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', `--use-file-for-fake-audio-capture=${mic}%noloop`],
    cwd: project,
    env: { ...process.env, CELLAR_USER_DATA: join(work, 'userdata'), CELLAR_NO_GLOBAL_SHORTCUT: '1', CELLAR_VOICE_ACCEPT_INJECTED: '1' },
  });
  app.process().stdout?.on('data', (d) => logs.push(String(d)));
  app.process().stderr?.on('data', (d) => logs.push(String(d)));
  const win = await app.firstWindow();
  await win.waitForFunction(() => !!window.cellar, null, { timeout: 30_000 });
  const ipc = (channel, ...args) => win.evaluate(([c, a]) => window.cellar.invoke(c, ...a), [channel, args]);
  // Out of the way, so it does not hold the focus the test window needs.
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => !w.webContents.getURL().includes('#/'))?.minimize());

  let model = null;
  if (modelName) {
    model = (await ipc('models:list', true)).find((m) => m.ref.providerId === providerId && `${m.displayName} ${m.path ?? m.ref.modelId}`.includes(modelName) && !m.capabilities.embedding);
    if (!model) throw new Error(`No ${providerId} model matching "${modelName}".`);
    try {
      const real = new DatabaseSync(join(process.env.APPDATA ?? '', 'Cellar', 'cellar.db'), { readOnly: true });
      const row = real.prepare('SELECT load_config, inference FROM model_presets WHERE model_key = ?').get(`${model.ref.providerId}::${model.ref.modelId}`);
      real.close();
      if (row?.load_config && row?.inference) await ipc('models:savePreset', model.ref, { load: JSON.parse(row.load_config), inference: JSON.parse(row.inference) });
    } catch {
      // server defaults
    }
    console.log(`model: ${model.displayName}`);
  }
  await ipc('settings:update', {
    autoTitle: false,
    scanLmStudio: false,
    chatWebSearch: false,
    voiceLanguage: 'en',
    voiceAnywhere: true,
    voiceSounds: false,
    voiceIgnoreFullscreen: false,
    voiceCleanup: model ? 'ai' : 'rules',
    ...(model ? { defaultModel: model.ref, voiceCleanupModel: model.ref } : {}),
  });
  for (let i = 0; i < 60; i++) {
    const status = await ipc('voiceAnywhere:status');
    if (status.listening) break;
    if (status.problem) throw new Error(status.problem);
    await sleep(500);
  }
  const status = await ipc('voiceAnywhere:status');
  check('listening for the keys', status.listening && status.whisperReady, status.whisperReady ? '' : 'whisper.cpp is not set up in ~/.cellar');
  if (!status.whisperReady) throw new Error('Set up dictation in Settings → Voice first.');

  /** Hold the keys for as long as the phrase lasts, then wait for the bar to settle. */
  async function talk(keys, phrase) {
    const seconds = speak(phrase, mic);
    let focused = false;
    for (let i = 0; i < 8 && !focused; i++) {
      focused = (await drive('focus')).ok;
      if (!focused) await sleep(300);
    }
    if (!focused) throw new Error('the test window could not get the focus, so no keys were sent');
    await sleep(250);
    const states = [];
    const pressed = Date.now();
    const held = await drive('hold', { keys, ms: Math.round(seconds * 1000 + 900) });
    if (!held.ok) throw new Error(`another window was in front (${held.fg}), so no keys were sent`);
    const released = pressed + seconds * 1000 + 900;
    const deadline = Date.now() + 180_000;
    let state;
    for (;;) {
      state = await ipc('voiceAnywhere:state');
      const line = `${state.phase}${state.status ? ` · ${state.status}` : ''}`;
      if (states.at(-1)?.line !== line) states.push({ t: ((Date.now() - pressed) / 1000).toFixed(1), line });
      const settled = state.phase === 'done' || state.phase === 'error' || (state.phase === 'result' && !state.answering);
      if (Date.now() > released && settled) break;
      // Someone clicked another window: stop before anything is pasted into it.
      if (['listening', 'transcribing', 'working'].includes(state.phase)) {
        const fg = await drive('fg');
        if (!fg.ok) {
          await ipc('voiceAnywhere:action', 'stop');
          throw new Error(`the focus moved to ${fg.fg}; stopped before pasting anything there`);
        }
      }
      if (Date.now() > deadline) throw new Error(`stuck: ${line}`);
      await sleep(100);
    }
    console.log(`  bar: ${states.map((s) => `${s.t}s ${s.line}`).join(' → ')}`);
    return { state, afterRelease: (Date.now() - released) / 1000 };
  }

  // Dictate, twice: the first one starts whisper's server, the second shows the warm speed.
  for (const round of ['cold', 'warm']) {
    await drive('text', { text: '' });
    await drive('clip', { text: 'SENTINEL-voice-smoke' });
    const { state, afterRelease } = await talk([VK.ctrl, VK.win], phrases.dictate);
    await sleep(1200);
    const dump = await drive('dump');
    console.log(`  text box: ${JSON.stringify(dump.text)} (${afterRelease.toFixed(1)} s after letting go)`);
    check(`dictation pasted (${round})`, state.phase === 'done' && /meet/i.test(dump.text) && /four|4/i.test(dump.text) && !/\bum\b/i.test(dump.text), state.error);
    check(`clipboard put back (${round})`, dump.clip === 'SENTINEL-voice-smoke', `clipboard: ${JSON.stringify(dump.clip).slice(0, 80)}`);
    check(`Start menu stayed closed (${round})`, /Cellar voice smoke/.test(dump.fg), `foreground: ${dump.fg}`);
  }

  if (model) {
    const original = 'hey team meeting moved to fri, pls come at 4';
    await drive('text', { text: original });
    await drive('focus');
    await drive('selectall');
    const edit = await talk([VK.alt, VK.win], phrases.edit);
    await sleep(800);
    const edited = await drive('dump');
    console.log(`  text box: ${JSON.stringify(edited.text)}`);
    check('Edit rewrote the selection', edit.state.phase === 'done' && edited.text.trim() !== original && edited.text.trim().length > 10, edit.state.error);

    await drive('text', { text: '' });
    const ask = await talk([VK.alt, VK.win], phrases.ask);
    console.log(`  answer: ${JSON.stringify((ask.state.answer ?? '').slice(0, 200))}`);
    check('Ask answered in the bar', ask.state.phase === 'result' && /156/.test(ask.state.answer ?? ''), ask.state.error);
    await drive('focus');
    await ipc('voiceAnywhere:action', 'insert');
    await sleep(800);
    const inserted = await drive('dump');
    check('Insert put the answer in the text box', /156/.test(inserted.text), JSON.stringify(inserted.text).slice(0, 120));
  }

  const history = await ipc('voiceAnywhere:history', 10);
  check('history kept', history.length >= (model ? 4 : 2), `${history.length} entries`);
  const problems = appLog().filter((l) => /\[(warn|error)\] (voice|computer):/.test(l));
  if (problems.length) console.log(`warnings:\n${problems.slice(-10).join('\n')}`);
} catch (err) {
  console.error('FAILED', err);
  console.log(`log:\n${appLog().filter((l) => /\] (voice|computer):/.test(l)).slice(-30).join('\n')}`);
  results.push({ name: 'run', ok: false });
} finally {
  await drive('close').catch(() => driver.kill());
  await app?.close().catch(() => undefined);
  driver.kill();
}
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} checks passed`);
process.exit(failed ? 1 : 0);

/**
 * Voice anywhere's bar: a small window at the bottom of the screen that shows the level and the words
 * while you talk, and the answer afterwards. It never takes the focus (the words go to the app you
 * were in), is left out of screenshots, and holds the recorder — so it is created, hidden, as soon as
 * the feature is on, and the microphone opens the moment the keys go down.
 */
import { join } from 'node:path';
import { BrowserWindow, screen, type Display } from 'electron';
import type { ScreenRect } from '@shared/types/computer';
import { displayFor } from '../../computer/overlay';
import { logger } from '../../lib/log';
import { errorMessage } from '../../lib/util';

const log = logger('voice');

/** Gap between the bar and the bottom of the work area (above the taskbar). */
const MARGIN = 18;
const MIN = { width: 120, height: 40 };
const MAX = { width: 640, height: 460 };

export class VoicePill {
  private win: BrowserWindow | null = null;
  private display: Display | null = null;
  private size = { width: 260, height: 56 };

  /** Create the hidden window ahead of time, so its recorder is ready. */
  prepare(): void {
    if (this.win && !this.win.isDestroyed()) return;
    try {
      this.win = this.create();
    } catch (err) {
      log.warn('could not create the Voice anywhere bar', errorMessage(err));
    }
  }

  /** Show it near the bottom of the display that holds `near` (physical pixels), without taking the focus. */
  show(near?: ScreenRect | null): void {
    this.prepare();
    const win = this.win;
    if (!win || win.isDestroyed()) return;
    if (near && near.w > 0 && near.h > 0) this.display = displayFor(near);
    this.display ??= screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
    this.place();
    if (!win.isVisible()) win.showInactive();
    win.moveTop();
  }

  hide(): void {
    if (this.win && !this.win.isDestroyed() && this.win.isVisible()) this.win.hide();
  }

  visible(): boolean {
    return !!this.win && !this.win.isDestroyed() && this.win.isVisible();
  }

  /** The renderer reports how big the bar is; the window is exactly that, so nothing around it catches clicks. */
  setSize(width: number, height: number): void {
    this.size = {
      width: Math.max(MIN.width, Math.min(MAX.width, Math.round(width))),
      height: Math.max(MIN.height, Math.min(MAX.height, Math.round(height))),
    };
    this.place();
  }

  destroy(): void {
    if (this.win && !this.win.isDestroyed()) this.win.destroy();
    this.win = null;
  }

  private place(): void {
    const win = this.win;
    if (!win || win.isDestroyed()) return;
    const area = (this.display ?? screen.getPrimaryDisplay()).workArea;
    const { width, height } = this.size;
    win.setBounds({ x: Math.round(area.x + (area.width - width) / 2), y: Math.round(area.y + area.height - height - MARGIN), width, height });
  }

  private create(): BrowserWindow {
    const win = new BrowserWindow({
      width: this.size.width,
      height: this.size.height,
      show: false,
      frame: false,
      transparent: true,
      resizable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      focusable: false,
      skipTaskbar: true,
      hasShadow: false,
      alwaysOnTop: true,
      title: 'Cellar voice',
      webPreferences: {
        preload: join(__dirname, '../preload/index.js'),
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        // It records and transcribes while hidden or covered.
        backgroundThrottling: false,
      },
    });
    win.setAlwaysOnTop(true, 'screen-saver');
    win.setContentProtection(true);
    win.setVisibleOnAllWorkspaces(true);
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', (event) => event.preventDefault());
    win.on('closed', () => {
      if (this.win === win) this.win = null;
    });
    if (process.env.ELECTRON_RENDERER_URL) void win.loadURL(`${process.env.ELECTRON_RENDERER_URL}#/voice`);
    else void win.loadFile(join(__dirname, '../renderer/index.html'), { hash: '/voice' });
    return win;
  }
}

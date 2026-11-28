/**
 * One permission policy for the shared default session. Cellar's own pages (the main window, quick
 * entry, the voice pill) keep what Chromium would give them — the microphone for dictation, the
 * clipboard, full screen — while built-in browser tabs, which share the session, and anything that
 * is not an app page (artifacts, embedded frames) are refused everything.
 *
 * Installed once at startup: a handler set per tab used to replace the app's own and silently took
 * the microphone away from dictation as soon as the browser had opened a tab.
 */
import { session, type WebContents } from 'electron';

const untrusted = new WeakSet<WebContents>();

/** A built-in browser tab: never granted anything. */
export function denyAllPermissions(contents: WebContents): void {
  untrusted.add(contents);
}

export interface PermissionQuestion {
  /** The contents belongs to a browser tab. */
  untrusted: boolean;
  permission: string;
  /** The frame that asked. */
  requestingUrl: string;
  /** For `media`: what it wants to capture. */
  mediaTypes?: string[];
  isApp: (url: string) => boolean;
}

export function allowPermission(q: PermissionQuestion): boolean {
  if (q.untrusted || !q.isApp(q.requestingUrl)) return false;
  // Cellar only ever records sound; nothing it ships asks for the camera.
  if (q.permission === 'media') return !(q.mediaTypes ?? []).some((t) => t !== 'audio');
  return true;
}

export function installPermissionPolicy(isApp: (url: string) => boolean): void {
  session.defaultSession.setPermissionRequestHandler((contents, permission, callback, details) => {
    const d = details as { requestingUrl?: string; mediaTypes?: string[] };
    callback(allowPermission({ untrusted: untrusted.has(contents), permission, requestingUrl: d.requestingUrl || contents.getURL(), mediaTypes: d.mediaTypes, isApp }));
  });
}

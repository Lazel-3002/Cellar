/**
 * What the main process and the chat view both need to know about reminders: the delays models write,
 * and the shape of the wake-up that comes back to a model when one fires.
 */

/** "in 10 minutes", "2h", "90s" — models write delays as prose about as often as as numbers. */
export function parseDelaySeconds(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.round(value);
  if (typeof value !== 'string') return null;
  const text = value.trim().toLowerCase();
  if (/^\d+(\.\d+)?$/.test(text)) return Math.round(Number(text));
  let total = 0;
  let matched = false;
  for (const match of text.matchAll(/(\d+(?:\.\d+)?)\s*(seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h|days?|d)\b/g)) {
    const amount = Number(match[1]);
    const unit = match[2][0];
    total += amount * (unit === 's' ? 1 : unit === 'm' ? 60 : unit === 'h' ? 3600 : 86_400);
    matched = true;
  }
  return matched ? Math.round(total) : null;
}

/** "45 sec", "10 min", "2 h 30 min", "3 days". */
export function formatDelay(seconds: number): string {
  if (seconds < 60) return `${Math.max(0, Math.round(seconds))} sec`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min`;
  if (minutes < 24 * 60) return `${Math.floor(minutes / 60)} h${minutes % 60 ? ` ${minutes % 60} min` : ''}`;
  const days = Math.round(minutes / (24 * 60));
  return `${days} day${days === 1 ? '' : 's'}`;
}

const WAKE_FOOTER = 'This is the wake-up you set for yourself, not a new message from the user. Check on it now and say briefly what you found.';

/** The request a fired reminder sends to the model. */
export const reminderWakeUp = (what: string, waitedSeconds: number) => `[Reminder set ${formatDelay(waitedSeconds)} ago] ${what}\n\n${WAKE_FOOTER}`;

/** The other way round, so the chat can show a wake-up as a reminder and not as something the user typed. */
export function parseReminderWakeUp(content: string): { waited: string; what: string } | null {
  const match = /^\[Reminder set ([^\]]+) ago\] ([\s\S]*)$/.exec(content);
  if (!match || !match[2].endsWith(WAKE_FOOTER)) return null;
  return { waited: match[1], what: match[2].slice(0, -WAKE_FOOTER.length).trim() };
}

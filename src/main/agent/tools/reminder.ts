/**
 * `create_reminder`: the model setting a wake-up for itself. It writes a one-shot row into the
 * scheduled-task table, so the reminder outlives this turn, this session, and the app being quit —
 * the same OS wake job that relaunches Cellar for a scheduled task relaunches it for a reminder.
 */
import { z } from 'zod';
import { formatDelay, parseDelaySeconds } from '@shared/reminder';
import { MAX_PENDING_REMINDERS, MAX_REMINDER_SECONDS, MIN_REMINDER_SECONDS, scheduler } from '../../scheduled/scheduler';
import { defineTool, ToolError } from './types';

export { parseDelaySeconds };

function describeWhen(at: number): string {
  return new Date(at).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
}

export const createReminderTool = defineTool({
  name: 'create_reminder',
  description:
    'Come back to this chat later. Use it only to check on something that takes time without you (a long build, a decompile, a download, a reply someone has to send) or when the user asks to be reminded. It is not a to-do list: never use it for your next step or for work you can do now — do that now, and track steps with todo_write. After setting one, finish your reply; it wakes you when the time is up, even if the chat is closed. Give delay_seconds and one of task (what to check, sent back to you), message (a note for the user, no work needed) or email_check (an inbox to summarize).',
  category: 'plan',
  input: z.object({
    delay_seconds: z.union([z.coerce.number(), z.string()]).describe(`How long from now, in seconds (at least ${MIN_REMINDER_SECONDS}, at most 31 days). "10 minutes" and "2h" are understood too.`),
    task: z.string().max(10_000).optional().describe('What to check when it fires, in a few words, e.g. "check on the project decompiling".'),
    message: z.string().max(2000).optional().describe('Only a note for the user, when nothing has to be checked.'),
    email_check: z.string().max(200).optional().describe('An inbox to check and summarize when it fires, e.g. "work@example.com".'),
  }),
  async approval(args) {
    // A note to the user is harmless; work that runs later, on its own, is not.
    if (!args.task && !args.email_check) return null;
    const seconds = parseDelaySeconds(args.delay_seconds) ?? 0;
    return {
      kind: 'action',
      title: `Let this run again in ${formatDelay(seconds)}`,
      preview: [args.task && `Task: ${args.task}`, args.email_check && `Inbox to check: ${args.email_check}`, args.message && `Note: ${args.message}`].filter(Boolean).join('\n\n').slice(0, 4000),
    };
  },
  async run(args, ctx) {
    if (!ctx.conversationId) throw new ToolError('Reminders belong to a conversation, and this one has none.');
    if (ctx.incognito) throw new ToolError('Incognito chats are thrown away when they close, so a reminder in one would have nowhere to fire.');
    const seconds = parseDelaySeconds(args.delay_seconds);
    if (seconds === null || seconds <= 0) throw new ToolError('delay_seconds must be a number of seconds from now, for example 600 for ten minutes.');
    if (!args.message && !args.task && !args.email_check) throw new ToolError('Give at least one of message, task or email_check — otherwise the reminder has nothing to do.');
    if (seconds < MIN_REMINDER_SECONDS) throw new ToolError(`A reminder is for waiting at least ${formatDelay(MIN_REMINDER_SECONDS)}. If this can be done now, do it now instead of setting a reminder.`);
    if (seconds > MAX_REMINDER_SECONDS) throw new ToolError('That is more than a month away. Ask the user to add a scheduled task instead (Scheduled in the sidebar).');
    const pending = pendingReminders(ctx.conversationId);
    const what = (task?: string, message?: string, email?: string) => (task ?? email ?? message ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
    const wanted = what(args.task, args.message, args.email_check);
    if (pending.some((t) => what(t.reminder?.task, t.reminder?.message, t.reminder?.emailCheck) === wanted)) {
      throw new ToolError('That reminder is already set in this chat. Do not set it again; finish your reply.');
    }
    if (pending.length >= MAX_PENDING_REMINDERS) throw new ToolError(`This chat already has ${pending.length} reminders waiting. Cancel one first (list_reminders, cancel_reminder), or do the work now.`);
    try {
      const reminder = scheduler.createReminder({
        conversationId: ctx.conversationId,
        delaySeconds: seconds,
        message: args.message,
        task: args.task,
        emailCheck: args.email_check,
      });
      const then = args.task ? 'you will be woken here to check on it' : args.email_check ? `you will be woken here to check ${args.email_check}` : 'the note will be posted here';
      return `Reminder set for ${describeWhen(reminder.fireAt ?? Date.now())} (in ${formatDelay(seconds)}): ${then}. Nothing more to do about it now; finish your reply.`;
    } catch (err) {
      throw new ToolError(err instanceof Error ? err.message : String(err));
    }
  },
});

/** Reminders this conversation set that have not fired yet. */
function pendingReminders(conversationId: string | undefined) {
  return scheduler.list().filter((t) => t.oneShot && t.enabled && t.reminder && t.reminder.conversationId === conversationId);
}

export const listRemindersTool = defineTool({
  name: 'list_reminders',
  description: 'List the reminders you set in this conversation that have not fired yet, with their ids and when they fire. Use it before cancel_reminder, or to check what is already scheduled before setting another.',
  category: 'plan',
  input: z.object({}),
  async run(_args, ctx) {
    if (!ctx.conversationId) throw new ToolError('Reminders belong to a conversation, and this one has none.');
    const pending = pendingReminders(ctx.conversationId);
    if (pending.length === 0) return 'No reminders are waiting in this conversation.';
    return pending
      .map((t) => `- ${t.id}: ${describeWhen(t.fireAt ?? Date.now())} — ${t.reminder?.task ? `task: ${t.reminder.task}` : t.reminder?.emailCheck ? `check ${t.reminder.emailCheck}` : `note: ${t.reminder?.message ?? t.name}`}`.slice(0, 400))
      .join('\n');
  },
});

export const cancelReminderTool = defineTool({
  name: 'cancel_reminder',
  description: 'Cancel a reminder from this conversation that has not fired yet. Get the id from list_reminders.',
  category: 'plan',
  input: z.object({ id: z.string().min(1).describe('The id list_reminders showed.') }),
  async run(args, ctx) {
    const target = pendingReminders(ctx.conversationId).find((t) => t.id === args.id);
    if (!target) throw new ToolError(`No waiting reminder with id ${args.id} in this conversation. Call list_reminders to see them.`);
    scheduler.delete(target.id);
    return `Cancelled the reminder "${target.name}".`;
  },
});

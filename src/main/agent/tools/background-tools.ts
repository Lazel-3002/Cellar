import { z } from 'zod';
import { peekBackgroundCommand, readBackgroundCommand, runningBackgroundCommands, startBackgroundCommand, stopBackgroundCommand } from './background';
import { clip, defineTool, ToolError } from './types';

/** Most commands one session may keep running at once. */
const MAX_RUNNING = 4;
/** How long starting a command waits for its first output (a server prints its address when it is up). */
const START_WAIT_MS = 3000;
const MAX_WAIT_SECONDS = 30;

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => (clearTimeout(timer), resolve()), { once: true });
  });

/** Waits until the command prints something or ends, up to `ms`. */
async function waitForActivity(id: string, ms: number, signal: AbortSignal): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline && !signal.aborted) {
    const peek = peekBackgroundCommand(id);
    if (!peek.found || !peek.running || peek.hasNewOutput) return;
    await sleep(150, signal);
  }
}

function describeStatus(id: string, conversationId: string | undefined, maxChars: number, fromStart = false): string {
  const status = readBackgroundCommand(id, fromStart);
  if (!status.found) {
    const running = runningBackgroundCommands(conversationId);
    return `No background command with id ${id}.${running.length ? ` Running: ${running.map((c) => c.id).join(', ')}.` : ''}`;
  }
  const header = status.running
    ? `Running for ${status.runningForSeconds} s (id ${id}).`
    : status.killed
      ? `Stopped after ${status.runningForSeconds} s (id ${id}).`
      : `Exited with code ${status.exitCode ?? 'unknown'} after ${status.runningForSeconds} s (id ${id}).`;
  const output = status.output ? clip(status.output, maxChars, 'older output left out') : '(no new output)';
  return `${header}\n${output}`;
}

export const runBackgroundTool = defineTool({
  name: 'run_background',
  description:
    'Start a PowerShell command that keeps running (a dev server, a watcher, a long build) and return at once, with its id and the first output. Use read_background to see new output later and to stop it. Use run_command for anything that finishes on its own.',
  category: 'command',
  input: z.object({
    command: z.string().min(1).describe('The PowerShell command or script, for example "npm run dev".'),
  }),
  async approval(args, ctx) {
    return { kind: 'command', title: 'Start a command that keeps running', preview: args.command, path: ctx.workspace.root };
  },
  async run(args, ctx) {
    const running = ctx.conversationId ? runningBackgroundCommands(ctx.conversationId) : [];
    if (running.length >= MAX_RUNNING) {
      throw new ToolError(`${running.length} background commands are already running (${running.map((c) => `${c.id}: ${c.command}`).join('; ')}). Stop one with read_background (stop: true) first.`);
    }
    const id = startBackgroundCommand(args.command, ctx.workspace.root, ctx.shell, ctx.conversationId);
    await waitForActivity(id, START_WAIT_MS, ctx.signal);
    return `Started in the background.\n${describeStatus(id, ctx.conversationId, ctx.maxResultChars)}`;
  },
});

// Category 'command' on purpose: polling the same id again and again is progress, not a loop, and the
// run loop resets its repeated-call counter after command tools. It never asks for approval itself.
export const readBackgroundTool = defineTool({
  name: 'read_background',
  description:
    'Read what a background command (from run_background) printed since you last looked, and whether it is still running. Set wait_seconds to wait for new output, and stop to end the command.',
  category: 'command',
  input: z.object({
    id: z.string().min(1).describe('The id run_background returned.'),
    wait_seconds: z.coerce.number().int().min(0).max(MAX_WAIT_SECONDS).optional().describe(`Wait up to this many seconds for new output (default 0, at most ${MAX_WAIT_SECONDS}).`),
    stop: z.boolean().optional().describe('End the command (its whole process tree).'),
    from_start: z.boolean().optional().describe('Return all output so far instead of only the new part.'),
  }),
  async run(args, ctx) {
    if (args.stop) {
      if (!stopBackgroundCommand(args.id)) return describeStatus(args.id, ctx.conversationId, ctx.maxResultChars);
      await sleep(400, ctx.signal);
      return `Stop requested.\n${describeStatus(args.id, ctx.conversationId, ctx.maxResultChars, args.from_start)}`;
    }
    if (args.wait_seconds) await waitForActivity(args.id, args.wait_seconds * 1000, ctx.signal);
    return describeStatus(args.id, ctx.conversationId, ctx.maxResultChars, args.from_start);
  },
});

export const BACKGROUND_TOOLS = [runBackgroundTool, readBackgroundTool];

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { TaskState } from '../../src/shared/types/agent';
import type { AppSettings } from '../../src/shared/types/settings';
import { codeToolsFor, normalizeArgs, type AgentTool, type ToolContext } from '../../src/main/agent/tools';
import { disposeBackgroundCommands } from '../../src/main/agent/tools/background';
import { readBackgroundTool, runBackgroundTool } from '../../src/main/agent/tools/background-tools';
import { Workspace } from '../../src/main/agent/workspace';

let root: string;
const settings = { coworkWebAccess: true } as AppSettings;

async function context(conversationId = 'bg-test'): Promise<ToolContext> {
  const workspace = await Workspace.open(root);
  const task: TaskState = { folder: root, workDir: root, permissionMode: 'auto-edits', status: 'running', todos: [], files: [], sources: [], allowCommands: true, allowedDomains: [], steps: 0, maxSteps: 40 };
  return { workspace, task, settings, signal: new AbortController().signal, maxResultChars: 20_000, knownUrls: new Set(), recordFile: () => undefined, recordSource: () => undefined, setTodos: () => undefined, conversationId };
}

const run = async (tool: AgentTool, args: Record<string, unknown>, ctx: ToolContext) => tool.run(tool.input.parse(normalizeArgs(tool, args)), ctx);
const idOf = (out: string) => /id ([0-9a-f]{8})/.exec(out)![1];

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'cellar-bg-'));
  await writeFile(join(root, 'server.js'), "console.log('ready'); setTimeout(() => console.log('tick'), 600); setInterval(() => undefined, 1000);");
  await writeFile(join(root, 'fail.js'), "console.log('boom'); process.exit(3);");
  await writeFile(join(root, 'idle.js'), 'setInterval(() => undefined, 1000);');
});

afterAll(async () => {
  disposeBackgroundCommands();
  await new Promise((r) => setTimeout(r, 300));
  await rm(root, { recursive: true, force: true }).catch(() => undefined);
});

describe('background command tools', () => {
  it('starts a server, hands over only new output on each read, and stops it', async () => {
    const ctx = await context();
    const started = await run(runBackgroundTool as AgentTool, { command: 'node server.js' }, ctx);
    expect(started).toContain('Started in the background');
    expect(started).toContain('ready');
    const id = idOf(started);

    const next = await run(readBackgroundTool as AgentTool, { id, wait_seconds: 5 }, ctx);
    expect(next).toContain('Running');
    expect(next).toContain('tick');
    expect(next).not.toContain('ready');

    const quiet = await run(readBackgroundTool as AgentTool, { id }, ctx);
    expect(quiet).toContain('(no new output)');

    const stopped = await run(readBackgroundTool as AgentTool, { id, stop: true }, ctx);
    expect(stopped).toContain('Stop requested');
    await new Promise((r) => setTimeout(r, 800));
    expect(await run(readBackgroundTool as AgentTool, { id }, ctx)).toMatch(/Stopped after/);
  });

  it('reports the exit code of a command that ends on its own', async () => {
    const ctx = await context();
    const started = await run(runBackgroundTool as AgentTool, { command: 'node fail.js' }, ctx);
    const id = idOf(started);
    const out = await run(readBackgroundTool as AgentTool, { id, wait_seconds: 5, from_start: true }, ctx);
    expect(out).toContain('boom');
    await new Promise((r) => setTimeout(r, 500));
    expect(await run(readBackgroundTool as AgentTool, { id }, ctx)).toContain('Exited with code 3');
  });

  it('refuses a fifth running command in one session and names an unknown id', async () => {
    const ctx = await context('bg-limit');
    for (let i = 0; i < 4; i++) await run(runBackgroundTool as AgentTool, { command: 'node idle.js' }, ctx);
    await expect(run(runBackgroundTool as AgentTool, { command: 'node idle.js' }, ctx)).rejects.toThrow(/already running/);
    expect(await run(readBackgroundTool as AgentTool, { id: 'deadbeef' }, ctx)).toContain('No background command with id deadbeef');
    disposeBackgroundCommands('bg-limit');
  });

  it('is offered in Code sessions, but not in plan or Ask mode', () => {
    const names = (permission: 'ask' | 'auto-edits' | 'plan') => codeToolsFor('code', permission, settings).map((t) => t.name);
    expect(names('auto-edits')).toEqual(expect.arrayContaining(['run_background', 'read_background']));
    expect(names('ask')).toEqual(expect.arrayContaining(['run_background', 'read_background']));
    expect(names('plan')).not.toContain('run_background');
    expect(names('plan')).not.toContain('read_background');
  });
});

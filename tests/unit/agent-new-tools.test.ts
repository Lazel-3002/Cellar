import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { TaskState } from '../../src/shared/types/agent';
import type { AppSettings } from '../../src/shared/types/settings';
import { codeToolsFor, findTool, toolsFor, type ToolContext } from '../../src/main/agent/tools';
import { askUserTool } from '../../src/main/agent/tools/ask';
import { deleteFileTool, editFileTool, moveFileTool, multiEditTool, viewImageTool } from '../../src/main/agent/tools/files';
import { Workspace } from '../../src/main/agent/workspace';

let root: string;

async function context(extra: Partial<ToolContext> = {}): Promise<ToolContext> {
  const workspace = await Workspace.open(root);
  const t: TaskState = { folder: root, workDir: root, permissionMode: 'ask', status: 'running', todos: [], files: [], sources: [], allowCommands: false, allowedDomains: [], steps: 0, maxSteps: 40 };
  return {
    workspace,
    task: t,
    settings: { coworkWebAccess: true } as AppSettings,
    signal: new AbortController().signal,
    maxResultChars: 20_000,
    knownUrls: new Set(),
    recordFile: (file) => t.files.push({ ...file, path: workspace.relative(file.absolutePath), updatedAt: Date.now() }),
    recordSource: () => {},
    setTodos: () => {},
    ...extra,
  };
}

const exists = (path: string) =>
  stat(join(root, path)).then(
    () => true,
    () => false,
  );

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'cellar-newtools-'));
  await mkdir(join(root, 'src'), { recursive: true });
});

afterAll(() => rm(root, { recursive: true, force: true }));

describe('multi_edit', () => {
  it('applies the edits in order, so a later one sees an earlier one', async () => {
    await writeFile(join(root, 'a.txt'), 'one two three');
    const ctx = await context();
    const args = multiEditTool.input.parse({ path: 'a.txt', edits: [{ old_string: 'one', new_string: 'uno' }, { old_string: 'uno two', new_string: 'UNO DOS' }] });
    expect(await multiEditTool.run(args, ctx)).toBe('Edited a.txt (2 edits, 2 replacements).');
    expect(await readFile(join(root, 'a.txt'), 'utf8')).toBe('UNO DOS three');
    expect(ctx.task.files).toMatchObject([{ path: 'a.txt', action: 'modified', tool: 'multi_edit' }]);
  });

  it('writes nothing when one edit fails, and says which', async () => {
    await writeFile(join(root, 'b.txt'), 'alpha beta');
    const args = multiEditTool.input.parse({ path: 'b.txt', edits: [{ old_string: 'alpha', new_string: 'ALPHA' }, { old_string: 'gamma', new_string: 'x' }] });
    await expect(multiEditTool.run(args, await context())).rejects.toThrow(/Edit 2 of 2: old_string was not found/);
    expect(await readFile(join(root, 'b.txt'), 'utf8')).toBe('alpha beta');
  });

  it('describes itself for approval with the file and a diff', async () => {
    await writeFile(join(root, 'c.txt'), 'x y');
    const args = multiEditTool.input.parse({ path: 'c.txt', edits: [{ old_string: 'x', new_string: 'X' }] });
    expect(await multiEditTool.approval!(args, await context())).toMatchObject({ kind: 'edit', path: 'c.txt', exists: true });
  });
});

describe('editing files as they are on disk', () => {
  it('keeps the byte-order mark and CRLF line endings', async () => {
    await writeFile(join(root, 'bom.ps1'), '\uFEFF$a = 1\r\n$b = 2\r\n');
    const ctx = await context();
    await editFileTool.run({ path: 'bom.ps1', old_string: '$b = 2', new_string: '$b = 3\n$c = 4' }, ctx);
    expect(await readFile(join(root, 'bom.ps1'), 'utf8')).toBe('\uFEFF$a = 1\r\n$b = 3\r\n$c = 4\r\n');
    await multiEditTool.run({ path: 'bom.ps1', edits: [{ old_string: '$a = 1', new_string: '$a = 0' }] }, ctx);
    expect(await readFile(join(root, 'bom.ps1'), 'utf8')).toBe('\uFEFF$a = 0\r\n$b = 3\r\n$c = 4\r\n');
  });

  it('shows what a near match will really change, and tells the model', async () => {
    await writeFile(join(root, 'near.py'), 'class A:\n    def f():\n        return 1  \n');
    const ctx = await context();
    const args = { path: 'near.py', old_string: 'return 1', new_string: 'return 2' };
    // A single line without its indentation is an exact piece of the file already.
    expect(await editFileTool.run(args, ctx)).toBe('Edited near.py (1 replacement).');
    const loose = { path: 'near.py', old_string: 'def f():\n    return 2', new_string: 'def f():\n    return 3' };
    expect(await editFileTool.approval!(loose, ctx)).toMatchObject({ diff: { oldText: '    def f():\n        return 2  ', newText: '    def f():\n        return 3' } });
    expect(await editFileTool.run(loose, ctx)).toContain('found by ignoring indentation');
    expect(await readFile(join(root, 'near.py'), 'utf8')).toBe('class A:\n    def f():\n        return 3\n');
  });
});

describe('move_file and delete_file', () => {
  it('moves a file, creating folders, and refuses to replace or leave the folder', async () => {
    await writeFile(join(root, 'm.txt'), 'm');
    await writeFile(join(root, 'taken.txt'), 't');
    const ctx = await context();
    expect(await moveFileTool.run({ from: 'm.txt', to: 'deep/er/m.txt' }, ctx)).toBe('Moved m.txt to deep/er/m.txt.');
    expect(await exists('m.txt')).toBe(false);
    expect(await readFile(join(root, 'deep', 'er', 'm.txt'), 'utf8')).toBe('m');
    await expect(moveFileTool.run({ from: 'deep/er/m.txt', to: 'taken.txt' }, ctx)).rejects.toThrow(/already exists/);
    await expect(moveFileTool.run({ from: 'deep/er/m.txt', to: '../outside.txt' }, ctx)).rejects.toThrow();
    await expect(moveFileTool.run({ from: 'deep', to: 'deep/inner' }, ctx)).rejects.toThrow(/into itself/);
  });

  it('deletes one file, not a folder, and snapshots it first', async () => {
    await writeFile(join(root, 'gone.txt'), 'bye');
    const seen: string[] = [];
    const ctx = await context({ beforeChange: async (abs) => void seen.push(abs) });
    expect(await deleteFileTool.run({ path: 'gone.txt' }, ctx)).toBe('Deleted gone.txt.');
    expect(await exists('gone.txt')).toBe(false);
    expect(seen).toHaveLength(1);
    await expect(deleteFileTool.run({ path: 'src' }, ctx)).rejects.toThrow(/folder/);
    await expect(deleteFileTool.run({ path: 'nothing.txt' }, ctx)).rejects.toThrow(/does not exist/);
  });

  it('asks as an action, naming what goes', async () => {
    await writeFile(join(root, 'ask.txt'), 'x');
    expect(await deleteFileTool.approval!({ path: 'ask.txt' }, await context())).toMatchObject({ kind: 'action', title: 'Delete ask.txt' });
  });
});

describe('view_image', () => {
  it('hands the picture to a vision model and explains itself to one without vision', async () => {
    await writeFile(join(root, 'pic.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]));
    const shown: Array<{ mime: string; base64: string }> = [];
    const ctx = await context({ vision: true, recordResultImages: async (images) => void shown.push(...images) });
    expect(await viewImageTool.run({ path: 'pic.png' }, ctx)).toMatch(/^pic\.png: png image/);
    expect(shown).toEqual([{ mime: 'image/png', base64: Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]).toString('base64') }]);
    await expect(viewImageTool.run({ path: 'pic.png' }, await context({ vision: false }))).rejects.toThrow(/cannot see images/);
    await writeFile(join(root, 'notes.txt'), 'hi');
    await expect(viewImageTool.run({ path: 'notes.txt' }, ctx)).rejects.toThrow(/not a png/);
  });
});

describe('ask_user', () => {
  it('asks with a question and options, and passes the answer back', async () => {
    const args = askUserTool.input.parse({ question: 'Which database?', options: ['SQLite', 'Postgres'] });
    expect(await askUserTool.approval!(args, await context())).toEqual({ kind: 'question', title: 'Which database?', options: ['SQLite', 'Postgres'] });
    expect(await askUserTool.run(args, await context({ answer: ' SQLite ' }))).toBe('The user answered: SQLite');
    expect(await askUserTool.run(args, await context())).toMatch(/skipped the question/);
  });

  it('marks the options as combinable only when asked to and when there are options', async () => {
    const multi = askUserTool.input.parse({ question: 'Which areas?', options: ['AI', 'UI'], multiple: true });
    expect(await askUserTool.approval!(multi, await context())).toEqual({ kind: 'question', title: 'Which areas?', options: ['AI', 'UI'], multiple: true });
    const noOptions = askUserTool.input.parse({ question: 'Which areas?', multiple: true });
    expect(await askUserTool.approval!(noOptions, await context())).not.toHaveProperty('multiple');
  });
});

describe('registration', () => {
  it('offers the new tools to Cowork and Code, ask_user also in plan mode, and deletes never in plan mode', () => {
    const cowork = toolsFor('ask', { coworkWebAccess: true }, { pdf: true }).map((t) => t.name);
    for (const name of ['ask_user', 'multi_edit', 'move_file', 'delete_file', 'view_image']) expect(cowork).toContain(name);
    const plan = toolsFor('plan', { coworkWebAccess: true }, { pdf: true }).map((t) => t.name);
    expect(plan).toContain('ask_user');
    expect(plan).toContain('view_image');
    for (const name of ['multi_edit', 'move_file', 'delete_file']) expect(plan).not.toContain(name);
    const code = codeToolsFor('code', 'ask', { coworkWebAccess: true }).map((t) => t.name);
    for (const name of ['ask_user', 'multi_edit', 'move_file', 'delete_file', 'view_image']) expect(code).toContain(name);
  });

  it('finds them by the names other agents use', () => {
    const tools = toolsFor('ask', { coworkWebAccess: true }, { pdf: true });
    expect(findTool(tools, 'MultiEdit')?.name).toBe('multi_edit');
    expect(findTool(tools, 'rename_file')?.name).toBe('move_file');
    expect(findTool(tools, 'AskUserQuestion')?.name).toBeUndefined();
    expect(findTool(tools, 'ask_question')?.name).toBe('ask_user');
    expect(findTool(tools, 'read_image')?.name).toBe('view_image');
  });
});

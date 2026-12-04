import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { TaskState } from '../../src/shared/types/agent';

process.env.CELLAR_HOME = join(tmpdir(), `cellar-rename-home-${process.pid}`);

const { initPaths, paths } = await import('../../src/main/system/paths');
const { closeDatabase, openDatabase } = await import('../../src/main/db/client');
const { SqliteChatStore, listConversations } = await import('../../src/main/db/chat-store');
const { settings } = await import('../../src/main/services/settings');
const { chat } = await import('../../src/main/chat/orchestrator');
const { prepareCodeSession } = await import('../../src/main/code/session');
const { renameTaskFolder } = await import('../../src/main/system/rename-folder');

let userData: string;
const store = new SqliteChatStore();

function save(id: string, kind: 'code' | 'task', task: TaskState): void {
  store.createConversation({ id, kind, title: id, projectId: null, starred: false, currentLeafId: null, model: { providerId: 'fake', modelId: 'm' }, settings: { thinking: 'off' }, task, incognito: false, createdAt: 1, updatedAt: 1 });
}
const taskOf = (id: string) => chat.getConversation(id).conversation.task!;
const newSession = (id: string, folderName: string) => prepareCodeSession(id, { folder: null, folderName, mode: 'code', autoAcceptEdits: false, worktree: false }, 'x');

beforeAll(async () => {
  userData = await mkdtemp(join(tmpdir(), 'cellar-rename-'));
  initPaths(userData, userData);
  openDatabase(join(userData, 'cellar.db'));
});

afterAll(async () => {
  closeDatabase();
  await rm(userData, { recursive: true, force: true });
  await rm(process.env.CELLAR_HOME!, { recursive: true, force: true });
});

describe('renaming a folder Cellar made', () => {
  it('moves the folder and repoints the session, others using it, and recent folders', async () => {
    const task = await newSession('11111111-a', 'first name');
    const file = join(task.workDir, 'keep.txt');
    await writeFile(file, 'mine\n');
    save('11111111-a', 'code', { ...task, status: 'done', files: [{ path: 'keep.txt', absolutePath: file, action: 'created', tool: 'write_file', updatedAt: 1 }] });
    // A later task the user pointed at the same folder.
    save('22222222-b', 'task', { ...task, code: undefined, folder: task.workDir, status: 'done', files: [] });
    settings.update({ recentFolders: [task.workDir] });

    const { to } = await renameTaskFolder('11111111-a', 'Second Name');

    expect(basename(to)).toBe('Second Name');
    expect(await readFile(join(to, 'keep.txt'), 'utf8')).toBe('mine\n');
    expect(await stat(task.workDir).catch(() => null)).toBeNull();
    expect(taskOf('11111111-a')).toMatchObject({ folder: null, workDir: to, code: { repoRoot: to, repoName: 'Second Name' } });
    expect(taskOf('11111111-a').files[0].absolutePath).toBe(join(to, 'keep.txt'));
    expect(taskOf('22222222-b')).toMatchObject({ folder: to, workDir: to });
    expect(settings.get().recentFolders).toEqual([to]);
    expect(listConversations({ kind: 'code' })[0]).toMatchObject({ repoName: 'Second Name', repoRoot: to, updatedAt: 1 });

    const recased = await renameTaskFolder('11111111-a', 'second name');
    expect(basename(taskOf('11111111-a').workDir)).toBe('second name');
    expect(recased.to).toBe(taskOf('22222222-b').workDir);
  });

  it('refuses a taken name, an empty name and folders it did not make', async () => {
    const task = await newSession('33333333-c', 'mine');
    save('33333333-c', 'code', { ...task, status: 'done' });
    await mkdir(join(paths().cellarHome, 'code', 'sessions', 'taken'));
    await expect(renameTaskFolder('33333333-c', 'taken')).rejects.toThrow('already exists');
    await expect(renameTaskFolder('33333333-c', '//')).rejects.toThrow('at least one letter');

    const chosen = await mkdtemp(join(tmpdir(), 'cellar-chosen-'));
    save('44444444-d', 'task', { ...task, code: undefined, folder: chosen, workDir: chosen, status: 'done' });
    await expect(renameTaskFolder('44444444-d', 'other')).rejects.toThrow('Cellar created');
    save('55555555-e', 'code', { ...task, status: 'done', code: { ...task.code!, isGit: true } });
    await expect(renameTaskFolder('55555555-e', 'other')).rejects.toThrow('Cellar created');
    expect((await stat(task.workDir)).isDirectory()).toBe(true);
    await rm(chosen, { recursive: true, force: true });
  });
});

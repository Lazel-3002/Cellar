import { readdir, rename, stat } from 'node:fs/promises';
import { basename, dirname, join, resolve, sep } from 'node:path';
import type { TaskState } from '@shared/types/agent';
import type { FolderRename } from '@shared/types/code';
import { disposeBackgroundCommands } from '../agent/tools/background';
import { chat } from '../chat/orchestrator';
import { lsp } from '../code/lsp';
import { terminals } from '../code/terminal';
import { listTaskStates, replaceTaskState } from '../db/chat-store';
import { run } from '../db/client';
import { bus } from '../lib/events';
import { settings } from '../services/settings';
import { cleanFolderName } from './dated-folder';
import { paths } from './paths';

const norm = (path: string) => (process.platform === 'win32' ? resolve(path).toLowerCase() : resolve(path));
const isInside = (path: string, folder: string) => norm(path) === norm(folder) || norm(path).startsWith(norm(folder) + sep);

/** Only folders Cellar made for a task or session may be renamed, never one the user picked. */
function isOwnFolder(path: string): boolean {
  const parents = [join(paths().cellarHome, 'tasks'), join(paths().cellarHome, 'code', 'sessions')];
  return parents.some((parent) => norm(dirname(path)) === norm(parent));
}

/** The task with every path under `from` pointing under `to` instead. */
function moved(task: TaskState, from: string, to: string): TaskState {
  const move = (path: string) => (isInside(path, from) ? to + resolve(path).slice(resolve(from).length) : path);
  const code = task.code && isInside(task.code.repoRoot, from) ? { ...task.code, repoRoot: move(task.code.repoRoot), repoName: basename(move(task.code.repoRoot)) } : task.code;
  return {
    ...task,
    folder: task.folder === null ? null : move(task.folder),
    workDir: move(task.workDir),
    files: task.files.map((f) => ({ ...f, absolutePath: move(f.absolutePath) })),
    ...(code ? { code } : {}),
  };
}

/** Windows refuses while a program that is still closing holds the folder, so try a few times. */
async function renameWhenFree(from: string, to: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await rename(from, to);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES') throw err;
      if (attempt === 4) throw new Error('The folder is in use. Close any program, terminal or window that has it open, then try again.');
      await new Promise((r) => setTimeout(r, 400));
    }
  }
}

/**
 * Rename the folder Cellar made for a Cowork task or Code session, and repoint everything that
 * remembers the old path: this conversation, others that were later started in the same folder,
 * recent folders and scheduled tasks.
 */
export async function renameTaskFolder(conversationId: string, wanted: string): Promise<FolderRename> {
  const all = listTaskStates();
  const task = all.find((c) => c.id === conversationId)?.task;
  if (!task) throw new Error('Task not found');
  const from = task.workDir;
  if (task.folder !== null || task.code?.isGit || task.code?.worktree || !isOwnFolder(from)) {
    throw new Error('Only a folder that Cellar created for this task or session can be renamed.');
  }
  const name = cleanFolderName(wanted);
  if (!name) throw new Error('Type a name with at least one letter or number.');
  const to = join(dirname(from), name);
  if (to === from) return { from, to };

  const affected = all.filter((c) => isInside(c.task.workDir, from) || (c.task.code && isInside(c.task.code.repoRoot, from)));
  if (affected.some((c) => chat.isRunning(c.id))) throw new Error('Cellar is still working in this folder. Stop it or wait for it to finish first.');
  if (!(await stat(from).catch(() => null))?.isDirectory()) throw new Error(`The folder ${from} no longer exists.`);
  // Changing only upper and lower case finds the folder itself on Windows.
  if (norm(to) !== norm(from) && (await stat(to).catch(() => null))) throw new Error(`"${name}" already exists. Choose another name.`);
  // Git worktrees remember their repository by full path.
  const worktrees = await readdir(join(from, '.git', 'worktrees')).catch(() => []);
  if (worktrees.length > 0) throw new Error('This folder has git worktrees that would break. Remove them first.');

  for (const c of affected) {
    terminals.killForConversation(c.id);
    disposeBackgroundCommands(c.id);
    await lsp.disposeForSession(c.id);
  }
  await renameWhenFree(from, to);

  for (const c of affected) replaceTaskState(c.id, moved(c.task, from, to));
  const repoint = (list: string[]) => list.map((p) => (isInside(p, from) ? to + resolve(p).slice(resolve(from).length) : p));
  const app = settings.get();
  settings.update({ recentFolders: repoint(app.recentFolders), recentRepos: repoint(app.recentRepos) });
  run('UPDATE scheduled_tasks SET folder = ? WHERE folder = ?', to, from);
  for (const c of affected) bus.emit('chat:changed', { conversationId: c.id });
  return { from, to };
}

import { BrowserWindow, dialog } from 'electron';
import { z } from 'zod';
import { handle } from '../ipc/register';
import { checkDataset, trainRunner } from './runner';
import { trainRuntime } from './runtime';

const id = z.string().min(1).max(80);
const runRequest = z.object({
  name: z.string().max(120),
  modelId: z.string().min(1).max(200),
  datasetPath: z.string().min(1).max(2000),
  preset: z.enum(['quick', 'balanced', 'careful']),
  keepSkills: z.boolean(),
  trainRepo: z.string().max(200).optional(),
  maxLength: z.number().int().min(256).max(16384).optional(),
});

export function registerTrainHandlers(): void {
  handle('train:status', () => trainRuntime.getStatus());
  handle('train:install', async () => {
    void trainRuntime.install().catch(() => {});
  });
  handle('train:remove', () => trainRuntime.remove(trainRunner.busy));
  handle('train:pickDataset', async () => {
    const win = BrowserWindow.getFocusedWindow();
    const options = { title: 'Choose a dataset', properties: ['openFile'] as Array<'openFile'>, filters: [{ name: 'Chat examples', extensions: ['jsonl', 'json'] }] };
    const result = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
    return result.canceled ? null : result.filePaths[0] ?? null;
  });
  handle('train:checkDataset', async (path) => {
    const { rows: _rows, ...check } = await checkDataset(z.string().min(1).parse(path));
    return check;
  });
  handle('train:start', (request) => trainRunner.start(runRequest.parse(request)));
  handle('train:cancel', (runId) => trainRunner.cancel(id.parse(runId)));
  handle('train:runs', () => trainRunner.list());
  handle('train:run', async (runId) => {
    const run = await trainRunner.get(id.parse(runId));
    if (!run) throw new Error('This training run no longer exists.');
    return { run, log: await trainRunner.log(run.id) };
  });
  handle('train:delete', (runId) => trainRunner.remove(id.parse(runId)));
}

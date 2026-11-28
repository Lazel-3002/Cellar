import { writeFile } from 'node:fs/promises';
import { BrowserWindow, dialog } from 'electron';
import { z } from 'zod';
import { DEFAULT_IMAGE_SETTINGS, IMAGE_ASPECTS, type ImageSettings } from '@shared/types/image';
import { attachmentImage, attachmentRefs } from '../chat/attachments';
import { handle } from '../ipc/register';
import { newId } from '../lib/util';
import { settings } from '../services/settings';
import { imageEngine } from './engine';
import { improvePrompt } from './improve';
import { imageRuntime } from './runtime';
import { createProject, deleteProject, deleteVersion, getProject, listProjects, MAX_REFS, projectFor, projectOf, updateProject } from './store';

const id = z.string().min(1).max(80);

const settingsSchema = z.object({
  aspect: z.enum(IMAGE_ASPECTS as [string, ...string[]]),
  longSide: z.number().int().min(256).max(2752),
  steps: z.number().int().min(1).max(100),
  cfg: z.number().min(0).max(20),
  seed: z.number().int().min(0).max(2 ** 31).nullable(),
  variations: z.number().int().min(1).max(8),
  cleanDecode: z.boolean(),
  transparent: z.boolean(),
});

const parseSettings = (value: unknown): ImageSettings => ({ ...DEFAULT_IMAGE_SETTINGS, ...(settingsSchema.partial().parse(value) as Partial<ImageSettings>) });

export function registerImageHandlers(): void {
  handle('image:status', () => imageRuntime.status());
  handle('image:installRuntime', (variant) => imageRuntime.installRuntime(z.enum(['cuda-12', 'vulkan', 'cpu']).parse(variant)));
  handle('image:checkUpdate', () => imageRuntime.checkUpdate());
  handle('image:download', (role) => imageRuntime.download(z.enum(['denoiser', 'encoder', 'vision', 'vae']).parse(role)));
  handle('image:setModel', (path) => {
    settings.update({ imageModel: z.string().max(4096).parse(path) });
  });
  handle('image:setEncoder', (path) => {
    settings.update({ imageEncoder: z.string().max(4096).parse(path) });
  });

  handle('image:bytes', async (attachmentId) => {
    const image = await attachmentImage(id.parse(attachmentId));
    if (!image) throw new Error('The picture could not be read.');
    return new Uint8Array(image.bytes);
  });
  handle('image:save', async (attachmentId, fileName) => {
    const image = await attachmentImage(id.parse(attachmentId));
    if (!image) throw new Error('The picture could not be read.');
    const ext = image.mime === 'image/jpeg' ? 'jpg' : image.mime.split('/')[1] ?? 'png';
    const safe = `${z.string().max(120).parse(fileName).replace(/[^\w .-]+/g, '-').trim() || 'image'}.${ext}`;
    const win = BrowserWindow.getFocusedWindow();
    const result = win ? await dialog.showSaveDialog(win, { defaultPath: safe }) : await dialog.showSaveDialog({ defaultPath: safe });
    if (result.canceled || !result.filePath) return null;
    await writeFile(result.filePath, image.bytes);
    return result.filePath;
  });

  handle('image:openFor', (attachmentId, title) => {
    const [ref] = attachmentRefs([id.parse(attachmentId)]);
    if (!ref || ref.kind !== 'image') throw new Error('That is not a picture Cellar holds.');
    const { project, version } = projectFor(ref.id, z.string().max(200).parse(title ?? '') || ref.name.replace(/\.\w+$/, ''));
    updateProject(project.id, (p) => {
      p.currentId = version.id;
    });
    return { projectId: project.id };
  });
  handle('image:latestFor', (attachmentId) => {
    const found = projectOf(id.parse(attachmentId));
    if (!found) return null;
    const current = found.project.versions.find((v) => v.id === found.project.currentId) ?? found.project.versions.at(-1);
    return current && current.attachmentId !== attachmentId ? current.attachmentId : null;
  });
  handle('image:list', () => listProjects());
  handle('image:get', (projectId) => getProject(id.parse(projectId)));
  handle('image:create', (title) => createProject(z.string().max(200).optional().parse(title)));
  handle('image:rename', (projectId, title) => {
    updateProject(id.parse(projectId), (p) => {
      p.title = z.string().min(1).max(200).parse(title.trim());
    });
  });
  handle('image:delete', (projectId) => deleteProject(id.parse(projectId)));
  handle('image:saveSettings', (projectId, value) => {
    updateProject(id.parse(projectId), (p) => {
      p.settings = parseSettings(value);
    });
  });
  handle('image:setRefs', (projectId, refs) => {
    const ids = z.array(id).max(MAX_REFS).parse(refs);
    // Only pictures Cellar holds can be references.
    const images = attachmentRefs(ids).filter((a) => a.kind === 'image').map((a) => a.id);
    updateProject(id.parse(projectId), (p) => {
      p.refs = images;
    });
  });
  handle('image:setCurrent', (projectId, versionId) => {
    updateProject(id.parse(projectId), (p) => {
      const v = id.parse(versionId);
      if (p.versions.some((x) => x.id === v)) p.currentId = v;
    });
  });
  handle('image:deleteVersion', (projectId, versionId) => {
    deleteVersion(id.parse(projectId), id.parse(versionId));
  });
  handle('image:import', (projectId, attachmentId) => {
    const [ref] = attachmentRefs([id.parse(attachmentId)]);
    if (!ref || ref.kind !== 'image') throw new Error('That is not a picture.');
    updateProject(id.parse(projectId), (p) => {
      const version = {
        id: newId(),
        parentId: null,
        attachmentId: ref.id,
        prompt: '',
        mode: 'import' as const,
        width: 0,
        height: 0,
        seed: 0,
        steps: 0,
        cfg: 0,
        refs: [],
        marked: false,
        durationMs: 0,
        createdAt: Date.now(),
      };
      p.versions.push(version);
      p.currentId = version.id;
      if (p.title === 'Untitled image') p.title = ref.name.replace(/\.\w+$/, '').slice(0, 80) || p.title;
    });
  });

  handle('image:generate', (request) => {
    const prompt = z.string().max(4000).parse(request.prompt);
    const baseVersionId = id.optional().parse(request.baseVersionId);
    const markedPng = z
      .string()
      .max(60_000_000)
      .regex(/^data:image\/png;base64,/)
      .optional()
      .parse(request.markedPng);
    if (!prompt.trim()) throw new Error('Describe the picture, or the change you want.');
    return imageEngine.enqueue({ projectId: id.parse(request.projectId), prompt, baseVersionId, markedPng, settings: parseSettings(request.settings) });
  });
  handle('image:cancel', (jobId) => imageEngine.cancel(id.parse(jobId)));
  handle('image:jobs', () => imageEngine.list());
  handle('image:improve', (input) =>
    improvePrompt({
      prompt: z.string().min(1).max(4000).parse(input.prompt),
      edit: !!input.edit,
      refs: z.number().int().min(0).max(10).parse(input.refs),
      marked: !!input.marked,
      model: input.model ? { providerId: z.string().max(200).parse(input.model.providerId), modelId: z.string().max(1000).parse(input.model.modelId) } : undefined,
    }),
  );
}

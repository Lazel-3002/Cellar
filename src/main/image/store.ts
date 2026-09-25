import { DEFAULT_IMAGE_SETTINGS, type ImageProject, type ImageProjectSummary, type ImageSettings, type ImageVersion } from '@shared/types/image';
import { all, get, run } from '../db/client';
import { bus } from '../lib/events';
import { newId, safeJsonParse } from '../lib/util';

interface Row {
  id: string;
  title: string;
  data: string;
  created_at: number;
  updated_at: number;
}

type Data = Pick<ImageProject, 'refs' | 'versions' | 'currentId' | 'settings'>;

/** At most this many references go to the model next to the picture being edited (the model takes 10 in all). */
export const MAX_REFS = 9;

function fromRow(row: Row): ImageProject {
  const data = safeJsonParse<Partial<Data>>(row.data, {});
  return {
    id: row.id,
    title: row.title,
    refs: data.refs ?? [],
    versions: data.versions ?? [],
    currentId: data.currentId ?? null,
    settings: { ...DEFAULT_IMAGE_SETTINGS, ...data.settings },
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function write(project: ImageProject): ImageProject {
  const data: Data = { refs: project.refs, versions: project.versions, currentId: project.currentId, settings: project.settings };
  const updatedAt = Date.now();
  run('UPDATE image_projects SET title = ?, data = ?, updated_at = ? WHERE id = ?', project.title, JSON.stringify(data), updatedAt, project.id);
  bus.emit('image:changed', { projectId: project.id });
  return { ...project, updatedAt };
}

export function listProjects(): ImageProjectSummary[] {
  return all<Row>('SELECT * FROM image_projects ORDER BY updated_at DESC').map((row) => {
    const project = fromRow(row);
    const current = project.versions.find((v) => v.id === project.currentId) ?? project.versions.at(-1);
    return { id: project.id, title: project.title, cover: current?.attachmentId ?? null, versionCount: project.versions.length, updatedAt: project.updatedAt };
  });
}

export function getProject(id: string): ImageProject {
  const row = get<Row>('SELECT * FROM image_projects WHERE id = ?', id);
  if (!row) throw new Error('This image project no longer exists.');
  return fromRow(row);
}

export function createProject(title = 'Untitled image', settings?: Partial<ImageSettings>): ImageProject {
  const id = newId();
  const now = Date.now();
  const data: Data = { refs: [], versions: [], currentId: null, settings: { ...DEFAULT_IMAGE_SETTINGS, ...settings } };
  run('INSERT INTO image_projects (id, title, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?)', id, title.slice(0, 200), JSON.stringify(data), now, now);
  bus.emit('image:changed', { projectId: id });
  return getProject(id);
}

export function updateProject(id: string, change: (project: ImageProject) => ImageProject | void): ImageProject {
  const project = getProject(id);
  return write(change(project) ?? project);
}

export function addVersion(projectId: string, version: Omit<ImageVersion, 'id' | 'createdAt'>): ImageVersion {
  const full: ImageVersion = { ...version, id: newId(), createdAt: Date.now() };
  updateProject(projectId, (project) => {
    project.versions.push(full);
    project.currentId = full.id;
    // The first prompt names an untitled project.
    if (project.title === 'Untitled image' && version.prompt.trim()) project.title = titleFromPrompt(version.prompt);
  });
  return full;
}

export function titleFromPrompt(prompt: string): string {
  const words = prompt.replace(/\s+/g, ' ').trim().split(' ');
  const title = words.slice(0, 7).join(' ');
  return (words.length > 7 ? `${title}…` : title).replace(/^./, (c) => c.toUpperCase()).slice(0, 80);
}

/** Removes a version; its children hang off its parent instead. */
export function deleteVersion(projectId: string, versionId: string): ImageProject {
  return updateProject(projectId, (project) => {
    const version = project.versions.find((v) => v.id === versionId);
    if (!version) return;
    for (const v of project.versions) if (v.parentId === versionId) v.parentId = version.parentId;
    project.versions = project.versions.filter((v) => v.id !== versionId);
    if (project.currentId === versionId) project.currentId = version.parentId ?? project.versions.at(-1)?.id ?? null;
  });
}

/** The pictures are attachments; the daily orphan sweep removes the ones nothing else uses. */
export function deleteProject(id: string): void {
  run('DELETE FROM image_projects WHERE id = ?', id);
  bus.emit('image:changed', { projectId: id });
}

/** The project a picture belongs to (newest first), and its version there. */
export function projectOf(attachmentId: string): { project: ImageProject; version: ImageVersion } | null {
  const rows = all<{ id: string }>('SELECT id FROM image_projects WHERE instr(data, ?) > 0 ORDER BY updated_at DESC', attachmentId);
  for (const row of rows) {
    const project = getProject(row.id);
    const version = project.versions.find((v) => v.attachmentId === attachmentId);
    if (version) return { project, version };
  }
  return null;
}

/** The picture's project, or a new one that starts from it. */
export function projectFor(attachmentId: string, title: string): { project: ImageProject; version: ImageVersion } {
  const found = projectOf(attachmentId);
  if (found) return found;
  const project = createProject(title.slice(0, 80) || 'Untitled image');
  const version = addVersion(project.id, { parentId: null, attachmentId, prompt: '', mode: 'import', width: 0, height: 0, seed: 0, steps: 0, cfg: 0, refs: [], marked: false, durationMs: 0 });
  return { project: getProject(project.id), version };
}

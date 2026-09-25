/**
 * `generate_image` and `edit_image`: the model makes or changes pictures with the Image engine. Each call
 * lands in an Image project (an edit continues the project its picture came from), so everything the
 * model makes can be opened and refined in Image afterwards.
 */
import { z } from 'zod';
import { IMAGE_ASPECTS, type ImageAspect, type ImageProject, type ImageVersion } from '@shared/types/image';
import { attachmentImage, attachmentRefs } from '../chat/attachments';
import { defineTool, ToolError, type AgentTool, type ToolContext } from '../agent/tools/types';
import { imageEngine } from './engine';
import { imageRuntime } from './runtime';
import { createProject, getProject, MAX_REFS, projectFor, titleFromPrompt, updateProject } from './store';

const attachmentId = (value: string) => value.trim().replace(/^attachment:/, '');

function checkedRefs(values: string[] | undefined): string[] {
  const ids = (values ?? []).map(attachmentId).filter(Boolean).slice(0, MAX_REFS);
  const found = attachmentRefs(ids).filter((a) => a.kind === 'image');
  const missing = ids.filter((id) => !found.some((a) => a.id === id));
  if (missing.length) throw new ToolError(`No picture attachment:${missing[0]} in Cellar. Use the "attachment:<id>" of a picture the user attached or one you made.`);
  return found.map((a) => a.id);
}

async function finish(version: ImageVersion, project: ImageProject, ctx: ToolContext, verb: string): Promise<string> {
  const picture = await attachmentImage(version.attachmentId);
  // Shows the picture under the step, and lets a vision model look at what it made.
  if (picture) await ctx.recordResultImages?.([{ mime: picture.mime, base64: picture.bytes.toString('base64') }]);
  return (
    `${verb} a ${version.width}×${version.height} picture in ${Math.round(version.durationMs / 1000)} s: attachment:${version.attachmentId}. ` +
    `The user already sees it under this step, so do not repeat it as a link or image. ` +
    `Use "attachment:${version.attachmentId}" as an image element's src, pass it to edit_image to change it, or as a reference picture. ` +
    `It is also saved in Image as "${getProject(project.id).title}".`
  );
}

async function ensureReady(edit: boolean): Promise<void> {
  const status = await imageRuntime.status();
  if (!status.ready) throw new ToolError('Image is not set up on this computer yet (the engine or the model files are missing). Tell the user they can set it up on the Image page.');
  if (edit && !status.canEdit) throw new ToolError('Editing needs the vision part of the text encoder, which is not downloaded. Tell the user they can download it on the Image page.');
}

export const generateImageTool = defineTool({
  name: 'generate_image',
  description:
    'Make a new picture on this computer with Qwen Image 2.1 (about a minute). Write the prompt in English: the subject first, then setting, composition, style or medium, lighting and colors; put any words that must appear in the picture in double quotes. Returns "attachment:<id>".',
  category: 'image',
  input: z.object({
    prompt: z.string().min(1).max(2000).describe('What the picture shows, in detail.'),
    aspect: z.enum(IMAGE_ASPECTS as [ImageAspect, ...ImageAspect[]]).optional().describe('Shape; default 1:1. Use 16:9 for slides and banners, 9:16 for phone screens and posters.'),
    reference_images: z.array(z.string()).max(MAX_REFS).optional().describe('"attachment:<id>" pictures to draw from, called <image1>, <image2>… in the prompt.'),
    transparent: z.boolean().optional().describe('Transparent background (logos, icons, cut-out objects).'),
  }),
  async run(args, ctx) {
    const refs = checkedRefs(args.reference_images);
    await ensureReady(refs.length > 0);
    const project = createProject(titleFromPrompt(args.prompt));
    const settings = { ...project.settings, aspect: args.aspect ?? '1:1', transparent: !!args.transparent };
    updateProject(project.id, (p) => {
      p.refs = refs;
      p.settings = settings;
    });
    const version = await imageEngine.runOne({ projectId: project.id, prompt: args.prompt, settings }, ctx.signal);
    return finish(version, project, ctx, 'Made');
  },
});

export const editImageTool = defineTool({
  name: 'edit_image',
  description:
    'Change a picture with Qwen Image 2.1 (a minute or two): the picture is <image1>, reference pictures follow as <image2>… Say first what must stay unchanged, then each change ("keep the person and pose, replace the background with a beach"). Returns the new "attachment:<id>".',
  category: 'image',
  input: z.object({
    image: z.string().min(1).describe('"attachment:<id>" of the picture to change.'),
    prompt: z.string().min(1).max(2000).describe('The change, in English.'),
    reference_images: z.array(z.string()).max(MAX_REFS - 1).optional().describe('"attachment:<id>" pictures to take things from, called <image2>, <image3>… in the prompt.'),
  }),
  async run(args, ctx) {
    const [source] = checkedRefs([args.image]);
    const refs = checkedRefs(args.reference_images).filter((id) => id !== source);
    await ensureReady(true);
    const { project, version: base } = projectFor(source, titleFromPrompt(args.prompt));
    // The references go with this edit only: the project's own references are the user's.
    const version = await imageEngine.runOne({ projectId: project.id, prompt: args.prompt, baseVersionId: base.id, refs, settings: project.settings }, ctx.signal);
    return finish(version, project, ctx, 'Edited it into');
  },
});

export const IMAGE_TOOLS = [generateImageTool, editImageTool] as AgentTool[];

/** The image tools, only when Image is set up (checked at most every 30 seconds: it scans the models folder). */
let readyCache: { at: number; ready: boolean } | null = null;
export async function imageToolsIfReady(): Promise<AgentTool[]> {
  if (!readyCache || Date.now() - readyCache.at > 30_000) {
    const ready = await imageRuntime
      .status()
      .then((s) => s.ready)
      .catch(() => false);
    readyCache = { at: Date.now(), ready };
  }
  return readyCache.ready ? IMAGE_TOOLS : [];
}

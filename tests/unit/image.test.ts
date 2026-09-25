import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

process.env.CELLAR_HOME = join(tmpdir(), `cellar-image-home-${process.pid}`);

const { initPaths } = await import('../../src/main/system/paths');
const { closeDatabase, openDatabase } = await import('../../src/main/db/client');
const { buildPrompt, MARKS_NOTE, parseProgress, sizeFor, sizeForAspect } = await import('../../src/main/image/engine');
const { isImageModelFile, IMAGE_FILES } = await import('../../src/main/image/runtime');
const store = await import('../../src/main/image/store');

describe('image sizes', () => {
  it('keeps both sides divisible by 32 and the long side as asked', () => {
    expect(sizeForAspect('1:1', 1024)).toEqual({ width: 1024, height: 1024 });
    expect(sizeForAspect('16:9', 1024)).toEqual({ width: 1024, height: 576 });
    expect(sizeForAspect('9:16', 1328)).toEqual({ width: 736, height: 1344 });
    expect(sizeForAspect('3:2', 1000)).toEqual({ width: 992, height: 672 });
  });

  it('follows the shape of a picture being edited and never passes the model limit', () => {
    expect(sizeFor(1200 / 800, 1024)).toEqual({ width: 1024, height: 672 });
    expect(sizeFor(4, 4000)).toEqual({ width: 2752, height: 704 });
  });
});

describe('prompts', () => {
  it('tells the model the marks are only pointers', () => {
    expect(buildPrompt('remove the cup circled in red', { marked: true, transparent: false })).toBe(`remove the cup circled in red\n${MARKS_NOTE}`);
    expect(buildPrompt('  a cat ', { marked: false, transparent: false })).toBe('a cat');
  });

  it('uses the official transparency wording once', () => {
    const once = buildPrompt('a red apple', { marked: false, transparent: true });
    expect(once).toBe('This is an RGBA image with transparency. a red apple The image has alpha channel and the background is transparent.');
    expect(buildPrompt(once, { marked: false, transparent: true })).toBe(once);
  });
});

describe('sd-cli progress', () => {
  it('reads steps from the sampling bar', () => {
    expect(parseProgress('  |=====>          | 2/20 - 2.29s/it\u001b[K')).toEqual({ stage: 'sampling', step: 2, steps: 20, secondsPerStep: 2.29 });
    expect(parseProgress('  |=====>          | 5/20 - 4.00it/s').secondsPerStep).toBe(0.25);
  });

  it('does not take the model-loading bars for steps', () => {
    expect(parseProgress('  |###########          | 86/397 - 3.45GB/s').step).toBeUndefined();
  });

  it('follows the stages from the log', () => {
    expect(parseProgress("[INFO   ] diffusion_engine.cpp:714  - loading diffusion model from 'x.gguf'").stage).toBe('loading');
    expect(parseProgress('[INFO   ] image.cpp:522  - get_learned_condition completed, taking 1.72s').stage).toBe('encoding');
    expect(parseProgress('[INFO   ] image.cpp:859  - generating image: 1/1 - seed 42').stage).toBe('sampling');
    expect(parseProgress('[INFO   ] image.cpp:547  - decoding 1 latents').stage).toBe('decoding');
  });
});

describe('image model files', () => {
  it('tells image models apart from chat models', () => {
    expect(isImageModelFile('C:/m/unsloth/Qwen-Image-2.1-GGUF/qwen-image-2.1-Q5_K_S.gguf')).toBe(true);
    expect(isImageModelFile('qwen_image_2.1_vae_bf16.safetensors')).toBe(true);
    expect(isImageModelFile('Qwen3-VL-8B-Instruct-UD-Q4_K_XL.gguf')).toBe(false);
    expect(isImageModelFile('qwen3.5-9b-Q4_K_M.gguf')).toBe(false);
  });

  it('recognises each companion file by name', () => {
    const [denoiser, encoder, vision, vae] = IMAGE_FILES;
    expect(denoiser.match.test('qwen_image_2.1_bf16.safetensors')).toBe(true);
    expect(denoiser.match.test('Qwen-Image-2.1-text_encoder-FP8.safetensors')).toBe(false);
    expect(denoiser.match.test('qwen_image_2.1_vae_bf16.safetensors')).toBe(false);
    expect(encoder.match.test('Qwen3-VL-8B-Instruct-UD-Q4_K_XL.gguf')).toBe(true);
    expect(encoder.match.test('mmproj-Qwen3VL-8B-Instruct-F16.gguf')).toBe(false);
    expect(vision.match.test('mmproj-F16.gguf')).toBe(true);
    expect(vae.match.test('qwen_image_2.1_vae_bf16.safetensors')).toBe(true);
  });
});

describe('image projects', () => {
  let userData: string;

  beforeAll(async () => {
    userData = await mkdtemp(join(tmpdir(), 'cellar-image-data-'));
    initPaths(userData, userData);
    closeDatabase();
    openDatabase(':memory:');
  });

  afterAll(async () => {
    closeDatabase();
    await rm(userData, { recursive: true, force: true }).catch(() => undefined);
    await rm(process.env.CELLAR_HOME!, { recursive: true, force: true }).catch(() => undefined);
  });

  const version = (parentId: string | null, prompt = 'a lantern in a wine cellar') => ({
    parentId,
    attachmentId: 'att',
    prompt,
    mode: 'generate' as const,
    width: 1024,
    height: 1024,
    seed: 1,
    steps: 20,
    cfg: 1,
    refs: [],
    marked: false,
    durationMs: 1000,
  });

  it('names a project from its first prompt and makes each new version current', () => {
    const project = store.createProject();
    const first = store.addVersion(project.id, version(null, 'a cozy wine cellar lit by one warm lantern at night'));
    let saved = store.getProject(project.id);
    expect(saved.title).toBe('A cozy wine cellar lit by one…');
    expect(saved.currentId).toBe(first.id);
    const second = store.addVersion(project.id, version(first.id, 'remove the lantern'));
    saved = store.getProject(project.id);
    expect(saved.title).toBe('A cozy wine cellar lit by one…');
    expect(saved.currentId).toBe(second.id);
    expect(store.listProjects()[0]).toMatchObject({ id: project.id, cover: 'att', versionCount: 2 });
  });

  it('re-parents the children of a deleted version', () => {
    const project = store.createProject('Branches');
    const a = store.addVersion(project.id, version(null));
    const b = store.addVersion(project.id, version(a.id));
    const c = store.addVersion(project.id, version(b.id));
    const after = store.deleteVersion(project.id, b.id);
    expect(after.versions.map((v) => v.id)).toEqual([a.id, c.id]);
    expect(after.versions.find((v) => v.id === c.id)?.parentId).toBe(a.id);
    expect(after.currentId).toBe(c.id);
    const last = store.deleteVersion(project.id, c.id);
    expect(last.currentId).toBe(a.id);
  });

  it('finds the project a picture came from, or starts one from it', () => {
    const made = store.createProject('From Design');
    const v1 = store.addVersion(made.id, { ...version(null), attachmentId: 'pic-1' });
    expect(store.projectOf('pic-1')).toMatchObject({ project: { id: made.id }, version: { id: v1.id } });
    expect(store.projectFor('pic-1', 'ignored').project.id).toBe(made.id);
    const fresh = store.projectFor('pic-2', 'Hero image');
    expect(fresh.project.title).toBe('Hero image');
    expect(fresh.version).toMatchObject({ attachmentId: 'pic-2', mode: 'import' });
    expect(store.projectFor('pic-2', 'again').project.id).toBe(fresh.project.id);
  });

  it('keeps settings with defaults for anything missing', () => {
    const project = store.createProject('Settings', { aspect: '16:9' });
    expect(project.settings).toMatchObject({ aspect: '16:9', longSide: 1024, steps: 20, cfg: 1, seed: null });
    store.deleteProject(project.id);
    expect(() => store.getProject(project.id)).toThrow(/no longer exists/);
  });
});

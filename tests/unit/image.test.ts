import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

process.env.CELLAR_HOME = join(tmpdir(), `cellar-image-home-${process.pid}`);

const { initPaths } = await import('../../src/main/system/paths');
const { closeDatabase, openDatabase } = await import('../../src/main/db/client');
const { buildPrompt, MARKS_NOTE, parseProgress, sizeFor, sizeForAspect } = await import('../../src/main/image/engine');
const { isImageModelFile, IMAGE_FILES, imageRuntime, parseGgufArchitecture } = await import('../../src/main/image/runtime');
const { settings } = await import('../../src/main/services/settings');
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

/** A GGUF header with the given string key/value pairs, as far as the architecture reader looks. */
function ggufHeader(pairs: Array<[string, string]>): Buffer {
  const str = (s: string) => {
    const bytes = Buffer.from(s, 'utf8');
    const len = Buffer.alloc(8);
    len.writeBigUInt64LE(BigInt(bytes.length));
    return Buffer.concat([len, bytes]);
  };
  const head = Buffer.alloc(24);
  head.write('GGUF', 0, 'latin1');
  head.writeUInt32LE(3, 4);
  head.writeBigUInt64LE(0n, 8);
  head.writeBigUInt64LE(BigInt(pairs.length), 16);
  const kvs = pairs.map(([key, value]) => {
    const type = Buffer.alloc(4);
    type.writeUInt32LE(8);
    return Buffer.concat([str(key), type, str(value)]);
  });
  return Buffer.concat([head, ...kvs]);
}

describe('GGUF architecture', () => {
  it('reads general.architecture of a language or vision model', () => {
    expect(parseGgufArchitecture(ggufHeader([['general.type', 'model'], ['general.architecture', 'qwen3vl']]))).toBe('qwen3vl');
    expect(parseGgufArchitecture(ggufHeader([['general.architecture', 'clip']]))).toBe('clip');
  });

  it('finds nothing for a picture model, a file that is not GGUF, or a truncated header', () => {
    expect(parseGgufArchitecture(ggufHeader([['general.name', 'Qwen-Image-2.1']]))).toBeNull();
    expect(parseGgufArchitecture(Buffer.from('not a gguf file at all, general.architecture'))).toBeNull();
    const cut = ggufHeader([['general.architecture', 'qwen3vl']]);
    expect(parseGgufArchitecture(cut.subarray(0, cut.length - 3))).toBeNull();
  });
});

describe('image model discovery', () => {
  let models: string;
  const put = async (rel: string, header: Buffer = Buffer.from('GGUF')) => {
    const path = join(models, rel);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, header);
    return path;
  };
  const turboFolder = 'AtomicChat/Qwen-Image-2.1-Turbo-Uncensored-GGUF';
  const turboEncoder = join(turboFolder, 'Qwen-Image-2.1-Turbo-Abliterated-Uncensored-AD-Q5_K.gguf');

  beforeAll(async () => {
    models = await mkdtemp(join(tmpdir(), 'cellar-image-models-'));
    initPaths(models, models);
    closeDatabase();
    openDatabase(':memory:');
    settings.update({ modelsDir: models, imageModel: '', imageEncoder: '' });
    await put('unsloth/Qwen-Image-2.1-GGUF/qwen-image-2.1-Q5_K_S.gguf', ggufHeader([['general.name', 'Qwen-Image-2.1']]));
    await put('unsloth/Qwen-Image-2.1-FP8/vae/qwen_image_2.1_vae_bf16.safetensors');
    await put('unsloth/Qwen3-VL-8B-Instruct-GGUF/Qwen3-VL-8B-Instruct-UD-Q4_K_XL.gguf', ggufHeader([['general.architecture', 'qwen3vl']]));
    await put('unsloth/Qwen3-VL-8B-Instruct-GGUF/mmproj-F16.gguf', ggufHeader([['general.architecture', 'clip']]));
    // The uncensored download: a Qwen3-VL text encoder with its vision part, not a picture model.
    await put(turboEncoder, ggufHeader([['general.architecture', 'qwen3vl']]));
  });

  afterAll(async () => {
    settings.update({ imageEncoder: '' });
    closeDatabase();
    await rm(models, { recursive: true, force: true }).catch(() => undefined);
  });

  it('keeps language and vision models out of the picture models', async () => {
    const { denoisers, encoders } = await imageRuntime.files();
    expect(denoisers.map((d) => d.name)).toEqual(['qwen-image-2.1-Q5_K_S']);
    expect(encoders.map((e) => e.name).sort()).toEqual(['Qwen-Image-2.1-Turbo-Abliterated-Uncensored-AD-Q5_K', 'Qwen3-VL-8B-Instruct-UD-Q4_K_XL']);
  });

  it('keeps the Unsloth encoder by default and uses the chosen one with its own vision part', async () => {
    const before = await imageRuntime.files();
    expect(before.encoder).toMatch(/Qwen3-VL-8B-Instruct-UD-Q4_K_XL\.gguf$/);
    expect(before.found.vision).toMatch(/unsloth[\\/]Qwen3-VL-8B-Instruct-GGUF[\\/]mmproj-F16\.gguf$/);

    settings.update({ imageEncoder: join(models, turboEncoder) });
    const chosen = await imageRuntime.files();
    expect(chosen.encoder).toBe(join(models, turboEncoder));
    expect(chosen.found.vision).toBeUndefined();

    await put(join(turboFolder, 'mmproj-Qwen-Image-2.1-Turbo-Abliterated-Uncensored-F16.gguf'), ggufHeader([['general.architecture', 'clip']]));
    const withVision = await imageRuntime.files();
    expect(withVision.found.vision).toMatch(/mmproj-Qwen-Image-2.1-Turbo-Abliterated-Uncensored-F16\.gguf$/);
  });

  it('falls back to the default encoder when the chosen file is gone', async () => {
    settings.update({ imageEncoder: join(models, 'missing', 'gone.gguf') });
    expect((await imageRuntime.files()).encoder).toMatch(/Qwen3-VL-8B-Instruct-UD-Q4_K_XL\.gguf$/);
    settings.update({ imageEncoder: '' });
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

import { describe, expect, it, vi } from 'vitest';

// The runner imports the app's services; only its pure helpers are tested here.
vi.mock('../../src/main/train/train.py?raw', () => ({ default: '' }));
vi.mock('../../src/main/services/models', () => ({ loadedModels: vi.fn(), loadModel: vi.fn(), unloadModel: vi.fn() }));
vi.mock('../../src/main/providers/registry', () => ({ providers: {} }));

const { parseDatasetLine, REPLAY_PROMPTS, PRESETS } = await import('../../src/main/train/runner');
const { hfRepoFromUrl } = await import('../../src/main/models/gguf');

describe('training datasets', () => {
  it('reads chat-style lines and keeps only the roles a template knows', () => {
    const msgs = parseDatasetLine(
      JSON.stringify({ messages: [{ role: 'system', content: 'Be brief.' }, { role: 'user', content: 'Hi' }, { role: 'tool', content: 'x' }, { role: 'assistant', content: 'Hello!' }], kind: 'extra' }),
    );
    expect(msgs).toEqual([
      { role: 'system', content: 'Be brief.' },
      { role: 'user', content: 'Hi' },
      { role: 'assistant', content: 'Hello!' },
    ]);
  });

  it('rejects chats that do not end with an answer', () => {
    expect(parseDatasetLine(JSON.stringify({ messages: [{ role: 'user', content: 'Hi' }] }))).toBeNull();
    expect(parseDatasetLine(JSON.stringify({ messages: [{ role: 'assistant', content: 'Hi' }, { role: 'user', content: 'Yo' }] }))).toBeNull();
    expect(parseDatasetLine(JSON.stringify({ messages: [{ role: 'user', content: 'Hi' }, { role: 'assistant', content: '  ' }] }))).toBeNull();
    expect(parseDatasetLine('not json')).toBeNull();
  });

  it('turns prompt/response and instruction/input/output columns into a chat', () => {
    expect(parseDatasetLine(JSON.stringify({ prompt: 'Q', response: 'A' }))).toEqual([
      { role: 'user', content: 'Q' },
      { role: 'assistant', content: 'A' },
    ]);
    expect(parseDatasetLine(JSON.stringify({ instruction: 'Translate', input: 'hello', output: 'merhaba', system: 'S' }))).toEqual([
      { role: 'system', content: 'S' },
      { role: 'user', content: 'Translate\n\nhello' },
      { role: 'assistant', content: 'merhaba' },
    ]);
  });

  it('has a replay set and presets', () => {
    expect(REPLAY_PROMPTS.length).toBeGreaterThanOrEqual(80);
    expect(new Set(REPLAY_PROMPTS).size).toBe(REPLAY_PROMPTS.length);
    expect(PRESETS.balanced).toEqual({ epochs: 2, rank: 16, lr: 2e-4 });
  });
});

describe('hfRepoFromUrl', () => {
  it('reads the original model from a GGUF base_model url', () => {
    expect(hfRepoFromUrl('https://huggingface.co/Qwen/Qwen3-4B-Instruct-2507')).toBe('Qwen/Qwen3-4B-Instruct-2507');
    expect(hfRepoFromUrl('https://huggingface.co/google/gemma-4-E4B-it/')).toBe('google/gemma-4-E4B-it');
    expect(hfRepoFromUrl('https://example.com/a/b')).toBeUndefined();
    expect(hfRepoFromUrl(undefined)).toBeUndefined();
  });
});

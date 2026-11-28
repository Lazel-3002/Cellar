import { describe, expect, it } from 'vitest';
import { partialJsonStrings } from '../../src/shared/partial-json';

describe('partialJsonStrings', () => {
  it('reads a complete object', () => {
    expect(partialJsonStrings('{"path":"a.ts","content":"hi"}')).toEqual({ path: 'a.ts', content: 'hi' });
  });

  it('returns the text of a string that is still open', () => {
    expect(partialJsonStrings('{"path":"a.ts","content":"line one\\nline t')).toEqual({ path: 'a.ts', content: 'line one\nline t' });
  });

  it('leaves out a key whose value has not started', () => {
    expect(partialJsonStrings('{"path":"a.ts","content":')).toEqual({ path: 'a.ts' });
    expect(partialJsonStrings('{"path":"a.ts","con')).toEqual({ path: 'a.ts' });
    expect(partialJsonStrings('{')).toEqual({});
    expect(partialJsonStrings('')).toEqual({});
  });

  it('drops a half-written escape until the rest arrives', () => {
    expect(partialJsonStrings('{"content":"a\\')).toEqual({ content: 'a' });
    expect(partialJsonStrings('{"content":"a\\u00')).toEqual({ content: 'a' });
    expect(partialJsonStrings('{"content":"a\\u00e9b')).toEqual({ content: 'aéb' });
    expect(partialJsonStrings('{"content":"say \\"hi\\" \\\\ ok')).toEqual({ content: 'say "hi" \\ ok' });
  });

  it('skips numbers, booleans and nested values, even ones holding braces and quotes', () => {
    expect(partialJsonStrings('{"n":3,"flag":true,"o":{"a":"}{","b":[1,2]},"content":"x')).toEqual({ content: 'x' });
  });

  it('stops at a nested value that has not ended yet', () => {
    expect(partialJsonStrings('{"path":"a","sheets":[{"name":"S')).toEqual({ path: 'a' });
  });
});

import { describe, expect, it } from 'vitest';
import { applyTextEdit, type TextEdit } from '../../src/main/agent/tools/edit-match';

const edit = (text: string, old_string: string, new_string: string, extra: Partial<TextEdit> = {}) => applyTextEdit(text, { old_string, new_string, ...extra }, 'f.ts');
const next = (...args: Parameters<typeof edit>) => edit(...args).next;

describe('applyTextEdit: line endings', () => {
  it('writes new lines with the file’s CRLF, also when old_string is a single line', () => {
    expect(next('alpha\r\nbeta\r\n', 'beta', 'beta\ngamma')).toBe('alpha\r\nbeta\r\ngamma\r\n');
    expect(next('alpha\r\nbeta\r\n', 'alpha\nbeta', 'one\ntwo')).toBe('one\r\ntwo\r\n');
    expect(next('alpha\r\nbeta\r\n', 'alpha\r\nbeta', 'one\r\ntwo')).toBe('one\r\ntwo\r\n');
  });

  it('leaves the rest of a mixed file byte for byte', () => {
    expect(next('a\nb\r\nc\nd\r\n', 'c', 'C\nC2')).toBe('a\nb\r\nC\nC2\nd\r\n');
    expect(next('a\nb\r\nc\n', 'b', 'B\nB2')).toBe('a\nB\r\nB2\r\nc\n');
  });

  it('handles a match that starts or ends at a line break', () => {
    expect(next('a\r\nb\r\nc\r\n', '\nb', '')).toBe('a\r\nc\r\n');
    expect(next('a\r\nb\r\nc\r\n', 'b\n', '')).toBe('a\r\nc\r\n');
    expect(next('a\r\nb\r\n', 'a\n', 'a\nnew\n')).toBe('a\r\nnew\r\nb\r\n');
  });

  it('replaces every occurrence across CRLF lines', () => {
    const result = edit('x\r\ny\r\nx\r\ny\r\n', 'x\ny', 'z', { replace_all: true });
    expect(result).toMatchObject({ next: 'z\r\nz\r\n', matches: 2 });
  });

  it('treats replacement patterns as plain text', () => {
    expect(next('a = 1', '1', "$& $' $1")).toBe("a = $& $' $1");
  });
});

describe('applyTextEdit: near matches', () => {
  it('ignores spaces at line ends and keeps unchanged lines as they are', () => {
    const result = edit('if (a) {  \r\n  go();\t\r\n}\r\n', 'if (a) {\n  go();', 'if (b) {\n  go();');
    expect(result.next).toBe('if (b) {\r\n  go();\t\r\n}\r\n');
    expect(result.ignored).toBe('spaces at line ends');
    expect(result.before).toBe('if (a) {  \n  go();\t');
  });

  it('moves new lines to the file’s indentation', () => {
    const file = 'function f() {\n    one();\n    two();\n}\n';
    expect(next(file, 'one();\ntwo();', 'three();\nif (x) {\n  four();\n}')).toBe('function f() {\n    three();\n    if (x) {\n      four();\n    }\n}\n');
    expect(next(file, '        one();\n        two();', '        three();')).toBe('function f() {\n    three();\n}\n');
  });

  it('translates one indentation style into another only where each level is known', () => {
    const file = 'a:\n\tb:\n\t\tc\n';
    expect(next(file, '  b:\n    c', '  b:\n    d')).toBe('a:\n\tb:\n\t\td\n');
    expect(() => edit(file, '  b:\n    c', '  b:\n      d')).toThrow(/indentation cannot be fitted[\s\S]*\tb:\n\t\tc/);
  });

  it('gives a line replaced one for one the indentation of the line it replaces', () => {
    expect(next('def f():\n    return 1\n', 'def f():\nreturn 1', 'def f():\nreturn 2')).toBe('def f():\n    return 2\n');
    expect(next('if a:\n    b()\n    if c:\n        d()\n', 'if a:\nb()\nif c:\nd()', 'if a:\nb()\nif e:\nd()')).toBe('if a:\n    b()\n    if e:\n        d()\n');
  });

  it('refuses flattened old lines when the change adds lines or re-indents one', () => {
    const file = 'def f():\n    return 1\n';
    expect(() => edit(file, 'def f():\nreturn 1', 'def f():\nx = 1\nreturn x')).toThrow(/indentation cannot be fitted/);
    expect(() => edit(file, 'def f():\nreturn 1', 'def f():\n  return 2')).toThrow(/indentation cannot be fitted/);
  });

  it('matches typographic punctuation typed as ASCII, keeping it on unchanged lines', () => {
    const file = 'say(“hi”) — now\n  total = 1\n';
    const result = edit(file, 'say("hi") - now\n  total = 1', 'say("hi") - now\n  total = 2');
    expect(result.next).toBe('say(“hi”) — now\n  total = 2\n');
    expect(result.ignored).toBe('indentation and typographic punctuation');
  });

  it('prefers the closest kind of match', () => {
    // One line differs only at its end, another only in indentation: the first wins, with no ambiguity.
    expect(next('x = 1  \n    x = 1\n', 'x = 1\t\n', 'x = 2\n')).toBe('x = 2\n    x = 1\n');
  });

  it('asks for more context when a near match is not unique', () => {
    const file = '  go()\n\tgo()\n';
    expect(() => edit(file, 'go() ', 'stop()')).toThrow(/appears 2 times in f\.ts \(ignoring indentation\)/);
    expect(edit(file, 'go() ', 'stop()', { replace_all: true })).toMatchObject({ next: '  stop()\n\tstop()\n', matches: 2 });
  });

  it('deletes whole lines and leaves a missing final newline missing', () => {
    expect(next('a\n  b  \nc\n', 'b\n', '')).toBe('a\nc\n');
    expect(next('a\n  b', 'b\n', 'B\n')).toBe('a\n  B');
  });

  it('does not match parts of lines or blank text loosely', () => {
    expect(() => edit('const total = 1;\n', 'total  = 1', 'x')).toThrow(/not found/);
    expect(() => edit('a\n\n\nb\n', '   \n   \n   \n', 'x')).toThrow(/not found/);
  });

  it('reports an edit that would change nothing', () => {
    expect(() => edit('a\n', 'a', 'a')).toThrow(/nothing to change/);
    expect(() => edit('a\r\nb\r\n', 'a\r\nb', 'a\nb')).toThrow(/nothing to change/);
  });
});

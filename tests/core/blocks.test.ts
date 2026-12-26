import { describe, expect, it } from 'vitest';
import { splitBlocks } from '../../src/core/blocks';

describe('splitBlocks', () => {
  it('splits on blank lines', () => {
    expect(splitBlocks('a\nb\n\n\nc\n \nd')).toEqual({ done: ['a\nb', 'c'], tail: 'd' });
    expect(splitBlocks('')).toEqual({ done: [], tail: '' });
    expect(splitBlocks('a\n\n')).toEqual({ done: ['a'], tail: '' });
  });

  it('does not stay open after single-line display math', () => {
    expect(splitBlocks('$$ E = mc^2 $$\n\nnext')).toEqual({ done: ['$$ E = mc^2 $$'], tail: 'next' });
  });

  it('keeps multi-line math and fences whole', () => {
    expect(splitBlocks('$$\na\n\nb\n$$\n\nc').done).toEqual(['$$\na\n\nb\n$$']);
    expect(splitBlocks('````\n```\n\n```\n````\n\nc').done).toEqual(['````\n```\n\n```\n````']);
    expect(splitBlocks('~~~\na\n\nb\n~~~\n\nc').done).toEqual(['~~~\na\n\nb\n~~~']);
  });

  it('holds unclosed math and fences in the tail', () => {
    expect(splitBlocks('a\n\n```js\nb\n\nc\n\n')).toEqual({ done: ['a'], tail: '```js\nb\n\nc\n\n' });
    expect(splitBlocks('a\n\n$$\nb\n\nc')).toEqual({ done: ['a'], tail: '$$\nb\n\nc' });
  });

  it('keeps a loose list together, nested content included', () => {
    const list = '1. a\n\n   more\n\n   ```js\n   x\n\n   y\n   ```\n\n2. b';
    expect(splitBlocks(list)).toEqual({ done: [], tail: list });
    expect(splitBlocks(list + '\n\nafter')).toEqual({ done: [list], tail: 'after' });
    expect(splitBlocks('Intro:\n- a\n\n- b\n\nafter').done).toEqual(['Intro:\n- a\n\n- b']);
  });

  it('waits for the next line before it ends a list', () => {
    expect(splitBlocks('- a\n\n').done).toEqual([]);
    expect(splitBlocks('1. a\n\n2').done).toEqual([]);
    expect(splitBlocks('1. a\n\n2 b').done).toEqual(['1. a']);
  });

  it('keeps a callout with a blank quote line together', () => {
    const callout = '> [!note] T\n>\n> body';
    expect(splitBlocks(callout + '\n\nafter')).toEqual({ done: [callout], tail: 'after' });
  });

  it('never changes a finished block while text streams in', () => {
    const md = '# T\n\nSay $x$:\n\n- a\n\n- b\n\n  c\n\n$$\nx\n\ny\n$$\n\n> q\n>\n> r\n\n```js\na\n\nb\n```\n\n1. x\n\n2. y\n\nend';
    let before: string[] = [];
    for (let n = 0; n <= md.length; n++) {
      const { done } = splitBlocks(md.slice(0, n));
      expect(done.slice(0, before.length)).toEqual(before);
      before = done;
    }
    expect(before).toHaveLength(7);
  });
});

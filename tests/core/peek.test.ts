import { describe, expect, it } from 'vitest';
import { headingsAt, peekMarkdown } from '../../src/core/peek';

const cut = (note: string, startLine: number, endLine = startLine): string => peekMarkdown(note, { startLine, endLine });

describe('peekMarkdown', () => {
  it('keeps the numbers of a list', () => expect(cut('a\n1. x\n2. **y**\n3. z', 3, 4)).toBe('2. **y**\n3. z'));
  it('frees nested lines from what is around them', () => {
    expect(cut('- a\n    - b\n        - c', 2, 3)).toBe('- b\n    - c');
    expect(cut('> a\n> b\n> c', 2, 3)).toBe('b\nc');
  });
  it('gives a row the head of its table', () => {
    const table = '| a | b |\n|---|---|\n| 1 | 2 |\n| 3 | 4 |';
    expect(cut(table, 4)).toBe('| a | b |\n|---|---|\n| 3 | 4 |');
    expect(cut(table, 1)).toBe('| a | b |\n|---|---|');
    expect(cut(table, 2)).toBe('| a | b |\n|---|---|');
  });
  it('keeps a formula whole', () => expect(cut('x\n$$\na\nb\n$$\ny', 3)).toBe('$$\na\nb\n$$'));
  it('keeps code as code', () => expect(cut('x\n```py\na\nb\nc\n```\ny', 4)).toBe('```py\nb\n```'));
  it('copes with lines that are not there', () => {
    expect(cut('a\nb', 9, 12)).toBe('b');
    expect(cut('', 1)).toBe('');
  });
});

it('headingsAt gives the way to a line', () => {
  const headings = [{ text: 'A', level: 1, line: 1 }, { text: 'B', level: 2, line: 3 }, { text: 'C', level: 2, line: 9 }, { text: 'D', level: 3, line: 11 }, { text: 'E', level: 1, line: 20 }];
  expect(headingsAt(headings, 5)).toEqual(['A', 'B']);
  expect(headingsAt(headings, 12)).toEqual(['A', 'C', 'D']);
  expect(headingsAt(headings, 0)).toEqual([]);
});

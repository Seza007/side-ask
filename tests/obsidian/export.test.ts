import { MarkdownView, TFile } from 'obsidian';
import type { App, WorkspaceLeaf } from 'obsidian';
import { describe, expect, it, vi } from 'vitest';
import { citationPlaceholder } from '../../src/contracts';
import type { ChatMessage, QuoteRef } from '../../src/contracts';
import { hashText } from '../../src/core/ids';
import { copyMarkdown, formatCallout, insertAfterLine, insertCallout, noteTitle } from '../../src/obsidian/export';

const PATH = 'notes/a.md';
const answer = (text: string, extra: Partial<ChatMessage> = {}): ChatMessage =>
  ({ id: 'm', role: 'assistant', text, createdAt: 0, ...extra });
const quoteOf = (text: string, extra: Partial<QuoteRef> = {}): QuoteRef => ({ id: 'q', docPath: PATH, text, ...extra });

/** An app with one note, open in the given mode or not open. */
function setup(initial: string, mode: 'source' | 'preview' | 'closed', cursorLine = 0) {
  const state = { doc: initial, disk: initial };
  const file = Object.assign(new TFile(), { path: PATH, basename: 'a', extension: 'md' });
  const replaceRange = vi.fn((text: string, pos: { line: number; ch: number }) => {
    const lines = state.doc.split('\n');
    const at = lines.slice(0, pos.line).reduce((n, line) => n + line.length + 1, 0) + pos.ch;
    state.doc = state.doc.slice(0, at) + text + state.doc.slice(at);
  });
  const editor = {
    getValue: () => state.doc,
    getCursor: () => ({ line: cursorLine, ch: 0 }),
    offsetToPos: (offset: number) => {
      const above = state.doc.slice(0, offset).split('\n');
      return { line: above.length - 1, ch: above.at(-1)!.length };
    },
    replaceRange,
  };
  const leaf = {} as WorkspaceLeaf;
  const view = Object.assign(new MarkdownView(leaf), { file, editor, getMode: () => mode });
  Object.assign(leaf, { view });
  const process = vi.fn(async (_file: TFile, fn: (doc: string) => string) => (state.disk = fn(state.disk)));
  const app = {
    workspace: { getLeavesOfType: () => (mode === 'closed' ? [] : [leaf]), getMostRecentLeaf: () => leaf },
    vault: { getFileByPath: (path: string) => (path === PATH ? file : null), process },
  } as unknown as App;
  return { app, state, replaceRange, process };
}

describe('copyMarkdown', () => {
  it('returns the text as written, citations included', () => {
    expect(copyMarkdown(answer('\n\nSee [L4: "x"].\n\n    code\n\n'))).toBe('See [L4: "x"].\n\n    code');
  });

  it('never returns placeholders', () => {
    const citation = (index: number, startLine: number, endLine: number) =>
      ({ index, range: { startLine, endLine }, anchorText: '', docPath: PATH, docHash: '', status: 'exact' as const });
    const text = [0, 1, 7].map((n) => citationPlaceholder('k3v9q0zz', n)).join(' and ');
    expect(copyMarkdown(answer(text, { citations: [citation(0, 4, 4), citation(1, 9, 12)] }))).toBe('[L4] and [L9-L12] and');
  });
});

describe('formatCallout', () => {
  it('prefixes every line, blank ones included', () => {
    expect(formatCallout('Why?', 'One\n\n- a\n  - b\r\n   \n```js\nx < y\n\n```\n')).toBe(
      '> [!quote]- Side-Ask: Why?\n> One\n>\n> - a\n>   - b\n>\n> ```js\n> x < y\n>\n> ```',
    );
  });

  it('works without a question or an answer', () => {
    expect(formatCallout(' \n ', 'x')).toBe('> [!quote]- Side-Ask\n> x');
    expect(formatCallout('q', '')).toBe('> [!quote]- Side-Ask: q');
  });

  it('defuses active content in the answer', () => {
    const out = formatCallout('q', [
      '```dataviewjs\nalert(1)\n```', '![x](https://evil.example/p.png)', '![[secret]]',
      '<img src=x onerror=alert(1)>', '[go](javascript:alert(1))', '`$= dv.view()`',
    ].join('\n\n'));
    expect(out).toContain('> ```text\n');
    expect(out).toContain('> [x](https://evil.example/p.png)');
    expect(out).not.toMatch(/dataviewjs|(?<!\\)!\[|<img|javascript:|`\$=/);
  });

  it('keeps the question on one harmless line', () => {
    const [title, body, ...rest] = formatCallout('a\n\n> b\r\n<img src=x> ![[n]] $x$ ```dataviewjs', 'body').split('\n');
    expect(title).toMatch(/^> \[!quote\]- Side-Ask: a > b &lt;img src=x> /);
    expect(title).toContain('$x$');
    expect(title).not.toMatch(/<img|(?<!\\)!\[\[/);
    expect([body, ...rest]).toEqual(['> body']);
  });

  it('does not let an open backtick or dollar sign in the question reach the answer', () => {
    const out = formatCallout('what is $ or \\` or `ok` or ` alone', '`<img src=x>`');
    expect(out.split('\n')[0]).toBe('> [!quote]- Side-Ask: what is \\$ or \\` or `ok` or \\` alone');
  });
});

describe('insertAfterLine', () => {
  it.each([
    ['between lines', 'a\nb', 1, 'a\n\n> X\n\nb'],
    ['before an existing blank line', 'a\n\nb', 1, 'a\n\n> X\n\nb'],
    ['on a blank line', 'a\n\nb', 2, 'a\n\n> X\n\nb'],
    ['at the end', 'a', 1, 'a\n\n> X'],
    ['keeping the final newline', 'a\n', 1, 'a\n\n> X\n'],
    ['past the end', 'a\nb', Infinity, 'a\nb\n\n> X'],
    ['past the end, with a final newline', 'a\n', Infinity, 'a\n\n> X'],
    ['in an empty note', '', 1, '> X'],
    ['on a blank first line', '\na', 1, '> X\n\na'],
    ['with CRLF', 'a\r\nb', 1, 'a\r\n\r\n> X\r\n\r\nb'],
    ['below properties, not in them', '---\nk: v\n---\na', 1, '---\nk: v\n---\n\n> X\n\na'],
    ['below a fence, not in it', '```js\nx\ny\n```\na', 2, '```js\nx\ny\n```\n\n> X\n\na'],
    ['below display math, not in it', '$$\nx\n$$\na', 2, '$$\nx\n$$\n\n> X\n\na'],
    ['after the last line of a fence', '```\nx\n```\na', 3, '```\nx\n```\n\n> X\n\na'],
  ])('%s', (_, doc, line, expected) => {
    expect(insertAfterLine(doc, line, '> X')).toBe(expected);
  });
});

describe('insertCallout', () => {
  const callout = '> [!quote]- Side-Ask: q\n> hi';

  it('makes one editor change below the cursor line', async () => {
    const { app, state, replaceRange, process } = setup('one\ntwo\nthree', 'source', 1);
    await insertCallout(app, { question: 'q', answer: answer('hi'), docPath: PATH });
    expect(state.doc).toBe(`one\ntwo\n\n${callout}\n\nthree`);
    expect(replaceRange).toHaveBeenCalledTimes(1);
    expect(process).not.toHaveBeenCalled();
  });

  it('finds a quoted passage that has moved', async () => {
    const { app, state } = setup('new intro\n\nmore\n\nThe **bound** holds for all x.\nafter', 'source');
    const after = quoteOf('The bound holds for all x.', { range: { startLine: 1, endLine: 1 }, docHash: 'old' });
    await insertCallout(app, { question: 'q', answer: answer('hi'), docPath: PATH, after });
    expect(state.doc).toBe(`new intro\n\nmore\n\nThe **bound** holds for all x.\n\n${callout}\n\nafter`);
  });

  it('trusts the stored lines while the note is unchanged', async () => {
    const doc = 'same\nx\nsame\ny';
    const { app, state } = setup(doc, 'source');
    const after = quoteOf('unmappable', { range: { startLine: 3, endLine: 3 }, docHash: hashText(doc) });
    await insertCallout(app, { question: 'q', answer: answer('hi'), docPath: PATH, after });
    expect(state.doc).toBe(`same\nx\nsame\n\n${callout}\n\ny`);
  });

  it('falls back to the cursor for a passage that is gone or from another note', async () => {
    for (const after of [quoteOf('entirely different words'), quoteOf('three', { docPath: 'b.md' })]) {
      const { app, state } = setup('one\n\ntwo\n\nthree', 'source', 0);
      await insertCallout(app, { question: 'q', answer: answer('hi'), docPath: PATH, after });
      expect(state.doc).toBe(`one\n\n${callout}\n\ntwo\n\nthree`);
    }
  });

  it.each(['closed', 'preview'] as const)('goes through the vault when the note is %s', async (mode) => {
    const { app, state, replaceRange, process } = setup('one\ntwo', mode);
    await insertCallout(app, { question: 'q', answer: answer('hi'), docPath: PATH, after: quoteOf('one') });
    expect(state.disk).toBe(`one\n\n${callout}\n\ntwo`);
    await insertCallout(app, { question: 'q', answer: answer('hi'), docPath: PATH });
    expect(state.disk).toBe(`one\n\n${callout}\n\ntwo\n\n${callout}`);
    expect(process).toHaveBeenCalledTimes(2);
    expect(replaceRange).not.toHaveBeenCalled();
  });

  it('rejects when the note is gone', async () => {
    const { app } = setup('', 'closed');
    await expect(insertCallout(app, { question: 'q', answer: answer('hi'), docPath: 'gone.md' })).rejects.toThrow('gone.md');
  });
});

describe('noteTitle', () => {
  it('never is the name of a device of Windows', () => {
    expect(['CON', 'nul', 'Com1', 'CON.foo'].map((title) => noteTitle(title))).toEqual(['CON note', 'nul note', 'Com1 note', 'CON note.foo']);
    expect(noteTitle('Control')).toBe('Control');
  });

  it('fits into the 255 bytes of a file name, with whole signs', () => {
    const name = noteTitle('😀'.repeat(80));
    expect(Buffer.byteLength(name)).toBeLessThanOrEqual(200);
    expect(name).toBe('😀'.repeat(50));
  });
});

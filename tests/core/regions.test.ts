import { describe, expect, it } from 'vitest';
import { scanClosedRegions, scanRegions } from '../../src/core/regions';

/** kind and source text of every region */
const found = (md: string): [string, string][] => scanRegions(md).map((r) => [r.kind, md.slice(r.from, r.to)]);

describe('fences', () => {
  it('reads backtick and tilde fences with their info string', () => {
    expect(scanRegions('```ts title="x"\na\n```\n')).toEqual([{ kind: 'fence', from: 0, to: 21, closed: true, info: 'ts' }]);
    expect(scanRegions('~~~\na\n~~~')).toEqual([{ kind: 'fence', from: 0, to: 9, closed: true, info: '' }]);
  });

  it('closes only on a fence of the same kind that is at least as long', () => {
    const md = '````md\n```js\nx\n```\n~~~~\n`````\nafter `c`';
    expect(found(md)).toEqual([['fence', '````md\n```js\nx\n```\n~~~~\n`````'], ['code', '`c`']]);
  });

  it('needs the closing fence alone on its line', () => {
    expect(scanRegions('```\na\n``` no\nb')[0]).toMatchObject({ closed: false, to: 14 });
  });

  it('runs to the end when unclosed', () => {
    expect(scanRegions('a\n\n```js\nx\n\n$y$ `z`')).toEqual([{ kind: 'fence', from: 3, to: 19, closed: false, info: 'js' }]);
  });

  it('allows three leading spaces but not four', () => {
    expect(found('   ```\na\n  ```')).toEqual([['fence', '```\na\n  ```']]);
    expect(found('    ```\n    a')).toEqual([]);
  });

  it('is not opened by an info string with a backtick', () => {
    expect(found('```a``` b')).toEqual([['code', '```a```']]);
  });

  it('finds fences inside list items and quotes', () => {
    expect(found('1. step\n\n   ```js\n   x\n\n   y\n   ```\n')).toEqual([['fence', '```js\n   x\n\n   y\n   ```']]);
    expect(found('- a\n    - b\n\n        ```js\n        x\n        ```')).toHaveLength(1);
    expect(found('> [!note]\n> ```js\n> x\n> ```\n`a`')).toEqual([['fence', '```js\n> x\n> ```'], ['code', '`a`']]);
  });

  it('ends with the quote or list item that holds it', () => {
    expect(found('> ```\n> a\n<img src=x>')).toEqual([['fence', '```\n> a']]);
    expect(found('- ```\n  a\n<img src=x>')).toEqual([['fence', '```\n  a']]);
  });

  it('handles CRLF', () => {
    expect(found('```js\r\na\r\n```\r\n`b`')).toEqual([['fence', '```js\r\na\r\n```'], ['code', '`b`']]);
  });
});

describe('inline code', () => {
  it('matches runs of equal length', () => {
    expect(found('a `` b ` c `` d `e`')).toEqual([['code', '`` b ` c ``'], ['code', '`e`']]);
  });

  it('may cross a line but not a blank line or a fence', () => {
    expect(found('`a\nb`')).toEqual([['code', '`a\nb`']]);
    expect(found('`a\n\nb`')).toEqual([]);
    expect(found('`a\n~~~\nb`\n~~~')).toEqual([['fence', '~~~\nb`\n~~~']]);
  });

  it('ignores unclosed and escaped backticks', () => {
    expect(found('a ` b')).toEqual([]);
    expect(found('\\`a`')).toEqual([]);
  });
});

describe('math', () => {
  it('closes single-line display math', () => {
    expect(found('$$ E = mc^2 $$\n\ntext `a`')).toEqual([['math-block', '$$ E = mc^2 $$'], ['code', '`a`']]);
    expect(scanRegions('$$ E = mc^2 $$')[0]!.closed).toBe(true);
  });

  it('reads multi-line display math, blank lines and list-like lines included', () => {
    expect(found('$$\na\n\n- b\n$$ `c`')).toEqual([['math-block', '$$\na\n\n- b\n$$'], ['code', '`c`']]);
  });

  it('runs to the end when unclosed, unless asked to treat it as text', () => {
    expect(scanRegions('x\n\n$$\na\n\nb')).toEqual([{ kind: 'math-block', from: 3, to: 10, closed: false }]);
    expect(scanClosedRegions('$$ lots\n\n`a`')).toMatchObject([{ kind: 'code' }]);
  });

  it('does not let a stray $$ in a sentence cross a blank line', () => {
    expect(found('costs $$ a lot\n\n$$ b $$')).toEqual([['math-block', '$$ b $$']]);
  });

  it('follows Pandoc on inline math', () => {
    expect(found('$a < b$')).toEqual([['math-inline', '$a < b$']]);
    expect(found('$x[1]$, $y$')).toEqual([['math-inline', '$x[1]$'], ['math-inline', '$y$']]);
    expect(found('$a \\$ b$')).toEqual([['math-inline', '$a \\$ b$']]);
    for (const text of ['$ <img src=x> $', '$5 and $10', '$5-$10', '\\$a$', '$a\n\nb$', '$a $b']) {
      expect(found(text), text).toEqual([]);
    }
  });

  it('gives code precedence when it starts first', () => {
    expect(found('`$a` b$')).toEqual([['code', '`$a`']]);
    expect(found('```sh\necho $$ $x$\n```')).toHaveLength(1);
  });
});

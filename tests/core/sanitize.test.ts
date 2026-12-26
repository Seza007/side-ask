import { describe, expect, it } from 'vitest';
import { safeHref, sanitizeMarkdown } from '../../src/core/sanitize';

const Z = '\u200B';

describe('left unchanged', () => {
  it.each([
    '$a < b$',
    '$$x < y > z$$',
    '`Array<T>`',
    '> a quote\n> - with > signs',
    '> [!note] Title\n>\n> body',
    '```ts\nconst a: Array<string> = [`<b>`];\n```',
    '1. a\n\n   ```html\n   <img src="x">\n   ```\n',
    '```mermaid\ngraph TD; A-->B\n```',
    '```\n<b>\n```',
    'a<br>b, x<sup>2</sup>, H<sub>2</sub>O',
    '[a](https://x.y/z?b=1&c=(2) "title") and [b](mailto:a@b.c)',
    '[a](#heading) and [[Note#Part|alias]]',
    '[a][ref]\n\n[ref]: https://x.y "T"',
    '| a | b |\n|---|---|\n| `Array<T>` | 1 < 2 |',
    'if a <b> c'.replace('<b>', '< b >'),
    'f[0](see below)'.replace('](', '] ('),
    '[^1]: a footnote',
    '- [ ] task\n- [x] done',
    '**bold** _it_ ==hi== #tag 100%',
  ])('%s', (md) => {
    expect(sanitizeMarkdown(md)).toBe(md);
  });
});

describe('HTML', () => {
  it.each([
    ['<img src=x onerror=alert(1)>', '&lt;img src=x onerror=alert(1)>'],
    ['<iframe src="https://x.y"></iframe>', '&lt;iframe src="https://x.y">&lt;/iframe>'],
    ['<!-- a --> <?x ?>', '&lt;!-- a --> &lt;?x ?>'],
    ['<br class="x"><SUP onclick=a>', '&lt;br class="x">&lt;SUP onclick=a>'],
    ['a<br/>b<br />c', 'a<br>b<br>c'],
    ['\\<img src=x>', '&lt;img src=x>'],
    ['$ <img src=x> $', '$ &lt;img src=x> $'],
    ['$<img src=x>$', '$< img src=x>$'],
    ['$$\n<img src=x>\n$$', '$$\n< img src=x>\n$$'],
    ['$$ open <img src=x>', '$$ open &lt;img src=x>'],
    ['`a\n\n<img src=x>`', '`a\n\n&lt;img src=x>`'],
    ['> ```\n<img src=x>', '> ```\n&lt;img src=x>'],
  ])('%s', (md, expected) => {
    expect(sanitizeMarkdown(md)).toBe(expected);
  });

  it('defuses code that a table or a wrapped line could split', () => {
    expect(sanitizeMarkdown('| ` | <img src=x> ` |')).toBe(`| \` | <${Z}img src=x> \` |`);
    expect(sanitizeMarkdown('| $a | `b$ `<img src=x>` |')).not.toMatch(/`b/);
  });

  it('does not let a lone tag open an HTML block that swallows a fence marker', () => {
    expect(sanitizeMarkdown('<br>\n```\n<img src=x>\n```')).toBe(`<br>${Z}\n\`\`\`\n<img src=x>\n\`\`\``);
  });

  it('does not rebuild a tag when it drops link brackets', () => {
    expect(sanitizeMarkdown('<[img src=x](file:a) >')).not.toMatch(/<img/);
    expect(sanitizeMarkdown('[x<](file:a)img src=x>')).not.toMatch(/<img/);
  });
});

describe('images and embeds', () => {
  it.each([
    ['![](https://x.y/a.png)', '[image](https://x.y/a.png)'],
    ['![alt](https://x.y/a.png)', '[alt](https://x.y/a.png)'],
    ['![alt|100](<https://x.y/a b.png>)', '[alt|100](https://x.y/a%20b.png)'],
    ['![x][ref]\n\n[ref]: https://x.y', '[x][ref]\n\n[ref]: https://x.y'],
    ['![ref]\n\n[ref]: https://x.y', '\\![ref]\n\n[ref]: https://x.y'],
    ['![[note]]', '[[note]]'],
    ['![[note#part|a]]', '[[note#part|a]]'],
    ['![a](data:image/png;base64,AAAA)', 'a'],
    ['$![](https://x.y)$', '$! [] (https://x.y)$'],
  ])('%s', (md, expected) => {
    expect(sanitizeMarkdown(md)).toBe(expected);
  });

  it('cannot be tricked into leaving a second image', () => {
    for (const md of ['!![x](https://x.y)', '![!](file:a)[x](https://x.y)', '!![[x](https://x.y)](file:a)', '!![[n]]']) {
      expect(sanitizeMarkdown(md), md).not.toMatch(/(?<!\\)!\[/);
    }
  });
});

describe('plugin code', () => {
  it.each(['dataview', 'dataviewjs', 'DataviewJS', 'query', 'button', 'tasks', 'meta-bind', 'templater', 'js-engine', 'run',
    'run-python', 'data&#118;iewjs', '{python}', 'tikz'])('turns a %s fence into text', (lang) => {
    expect(sanitizeMarkdown(`\`\`\`${lang}\na\n\`\`\``)).toBe('```text\na\n```');
    expect(sanitizeMarkdown(`> ~~~ ${lang} x\n> a\n> ~~~`)).toBe('> ~~~text\n> a\n> ~~~');
  });

  it('keeps only the language of an info string', () => {
    expect(sanitizeMarkdown('```ts:src/a.ts {run}\na\n```')).toBe('```ts\na\n```');
  });

  it('also covers fences the scanner does not accept', () => {
    expect(sanitizeMarkdown('x\n    ```dataviewjs\n    a')).toBe('x\n    ```text\n    a');
  });

  it('blocks Dataview inline queries', () => {
    expect(sanitizeMarkdown('`$= dv.x()`')).toBe(`\`${Z}$= dv.x()\``);
    expect(sanitizeMarkdown('`= this.x`')).toBe(`\`${Z}= this.x\``);
    expect(sanitizeMarkdown('`` $= x ``')).toBe(`\`\`${Z} $= x \`\``);
    expect(sanitizeMarkdown('| `a | `$= x` |')).toContain(`\`${Z}$=`);
    expect(sanitizeMarkdown('> `\n> $= x`')).toBe(`> \`${Z}\n> $= x\``);
  });
});

describe('links', () => {
  it.each([
    'obsidian://open?vault=a', 'file:///etc/passwd', 'javascript:alert(1)', 'data:text/html,x', 'vbscript:x',
    'JaVaScRiPt:alert(1)', 'javascript&#58;alert(1)', 'javascript&#x3a;alert(1)', 'javascript&#58alert(1)',
    'javascript&colon;alert(1)', 'java&#9;script:alert(1)', '&#106;avascript:alert(1)', 'javascript%3Aalert(1)',
    'javascript%253Aalert(1)', 'java\\script\\:alert(1)', '<java\tscript:alert(1)>', '//evil.example', 'Folder/Note.md', '',
  ])('reduces a link to %s to its text', (href) => {
    expect(sanitizeMarkdown(`see [text](${href}) now`)).toBe('see text now');
  });

  it('breaks brackets with a target it cannot parse', () => {
    expect(sanitizeMarkdown('[a](java\tscript:alert(1))')).toBe('[a]\\(java\tscript:alert(1))');
  });

  it('neutralizes unsafe reference definitions', () => {
    expect(sanitizeMarkdown('[a][r]\n\n[r]: javascript:x')).toBe('[a][r]\n\n[r]\\: javascript:x');
    expect(sanitizeMarkdown('[r]:\n  <file:x>')).toBe('[r]\\:\n  &lt;file:x>');
    expect(sanitizeMarkdown('> - [r]: data:x')).toBe('> - [r]\\: data:x');
  });

  it('writes autolinks as plain URLs', () => {
    expect(sanitizeMarkdown('<https://x.y/z>.')).toBe('https://x.y/z.');
    expect(sanitizeMarkdown('<a@b.c>')).toBe('a@b.c');
    expect(sanitizeMarkdown('<javascript:x>')).toBe('&lt;javascript:x>');
    expect(sanitizeMarkdown('<https://x.y/![](https://e.x)>')).not.toContain('![');
  });

  it('handles nested brackets and code in the text', () => {
    expect(sanitizeMarkdown('[a [b] `](` c](file:x)')).toBe('a [b] `](` c');
    expect(sanitizeMarkdown('[[note]](javascript:x)')).not.toContain('](');
  });
});

describe('safeHref', () => {
  it('accepts web, mail and heading links', () => {
    expect(safeHref('https://x.y/a%20b?c=d')).toBe('https://x.y/a%20b?c=d');
    expect(safeHref('HTTP://x.y')).toBe('HTTP://x.y');
    expect(safeHref(' https://x.y/a b&amp;c\n')).toBe('https://x.y/a%20b&c');
    expect(safeHref('mailto:a@b.c')).toBe('mailto:a@b.c');
    expect(safeHref('#Heading one')).toBe('#Heading%20one');
  });

  it('rejects everything else', () => {
    for (const raw of ['', 'note', '/a', '//x.y', 'https:', 'https:/x', 'ftp://x', 'app://x', '\u0001javascript:x', 'java\nscript:x',
      '&#0106;avascript:x', '%6Aavascript:x', '\u00a0javascript:x', '&#99999999;x']) {
      expect(safeHref(raw), raw).toBeNull();
    }
  });
});

it('stays fast on hostile input', () => {
  const start = performance.now();
  for (const s of ['`a', '[](a "', '![', '$$ a\n\n', '> ', '<a:']) sanitizeMarkdown(s.repeat(10_000));
  expect(performance.now() - start).toBeLessThan(2000);
});

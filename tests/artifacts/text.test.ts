import { describe, expect, it } from 'vitest';
import { BlockReader, unfence } from '../../src/artifacts/blocks';
import { diffBlocks, fromDocMarkdown, splitBlocks, toDocMarkdown, alignBlocks } from '../../src/artifacts/docs';
import { contrast, DEFAULT_LOOK, deckCss, EXTRA_MARK, parseLook } from '../../src/artifacts/look';
import { replaceMath, toPlainMath, toUnicodeMath } from '../../src/artifacts/math';
import { cleanSlide, parseOutline, readChange } from '../../src/artifacts/slides';

describe('blocks', () => {
  const read = (text: string, usual?: 'part', size = 7) => {
    const reader = new BlockReader('abcd1234', usual);
    const blocks = [];
    for (let at = 0; at < text.length; at += size) blocks.push(...reader.push(text.slice(at, at + size)));
    return { blocks: [...blocks, ...reader.end()], lead: reader.lead };
  };

  it('reads blocks from any pieces, also in bold or in a fence', () => {
    const { blocks, lead } = read('Sure!\n**@@abcd1234 outline**\ntitle: A\n@@abcd1234 slide one\n```html\n<section></section>\n```\n@@abcd1234 done');
    expect(lead).toBe('Sure!\n');
    expect(blocks).toEqual([{ name: 'outline', arg: '', body: 'title: A' }, { name: 'slide', arg: 'one', body: '<section></section>' }, { name: 'done', arg: '', body: '' }]);
  });
  it('knows a slide or a part whose name was left out', () => {
    expect(read('@@abcd1234 step-response after cover\nx').blocks).toEqual([{ name: 'slide', arg: 'step-response after cover', body: 'x' }]);
    expect(read('@@abcd1234 4\nx', 'part').blocks).toEqual([{ name: 'part', arg: '4', body: 'x' }]);
  });
  it('takes a bare last line out of what is said', () => {
    expect(read('@@abcd1234 say\nHere it is.\ndone').blocks[0]!.body).toBe('Here it is.');
    expect(read('@@abcd1234 say\nIt is done').blocks[0]!.body).toBe('It is done');
  });
  it('does not take a mark with another code, nor a block that broke off', () => {
    const reader = new BlockReader('abcd1234');
    reader.push('@@abcd1234 slide a\n@@zzzz9999 say\n<sec');
    expect(reader.open).toEqual({ name: 'slide', text: '@@zzzz9999 say\n' });
    expect(reader.end(true)).toEqual([]);
  });
  it('leaves two fences in a row alone', () => {
    expect(unfence('```a\n1\n```\n\n```b\n2\n```')).toBe('```a\n1\n```\n\n```b\n2\n```');
  });
});

describe('formulas', () => {
  it.each([
    ['x_c(n)+h_c(nT_d)', 'x_c (n)+h_c (nT_d)'],
    ['H(e^{j\\omega})=\\frac{1}{1-ae^{-j\\omega}}', 'H(e^(jω))= (1)/(1-ae^(-jω))'],
    ['\\omega_c/2', 'ω_c "/"2'],
    ['t\\in[0,1)', 't∈"["0,1")"'],
    ['\\binom{n}{k}', '(■(n@k))'],
    ['\\sum_{n=0}^{\\infty}x[n]', '∑_(n=0)^(∞) x[n]'],
  ])('%s as a slide draws it', (latex, drawn) => expect(toUnicodeMath(latex)).toBe(drawn));
  it('writes them in a line of a document', () => {
    expect(toPlainMath('x^2+\\sqrt{2}')).toBe('x² + √2');
    expect(toPlainMath('z^{-1}')).toBe('z⁻¹');
  });
  it('never throws on what is not LaTeX', () => {
    for (const bad of ['\\frac{1', '{{{', '}', '\\left(', '^^_', '\\begin{cases}', '&&', '']) {
      expect(typeof toUnicodeMath(bad)).toBe('string');
      expect(typeof toPlainMath(bad)).toBe('string');
    }
  });
  it('leaves money alone', () => {
    expect(replaceMath('It costs $5 or $6, and $x$ is free.', () => 'F')).toBe('It costs $5 or $6, and F is free.');
  });
});

describe('the look of a deck', () => {
  it('repairs colours that cannot be read', () => {
    const look = parseLook(new Map([['background', '#fffde7'], ['surface', '#ffffff'], ['ink', '#eeeeee'], ['muted', '#90ee90'], ['accent', '#ffff00'], ['second', '#fff']]));
    expect(contrast(look.ink, look.background)).toBeGreaterThan(7);
    expect(contrast(look.muted, look.surface)).toBeGreaterThan(4.5);
    expect(contrast(look.accent, look.background)).toBeGreaterThan(3);
  });
  it('repairs them in a change too, and takes nothing from the web', () => {
    const css = readChange({ name: 'css', arg: '', body: '@import "https://x.test/a.css";\n:root { --background: #ffffff; }\n.a { background: url(https://x.test/a.png); }' }, [])!.css!(deckCss(DEFAULT_LOOK));
    expect(css.split(EXTRA_MARK)).toHaveLength(2);
    expect(css).not.toContain('x.test');
    const last = [...css.matchAll(/--ink: (#\w+)/g)].at(-1)![1]!;
    expect(contrast(last, '#ffffff')).toBeGreaterThan(7);
  });
});

describe('slides', () => {
  it('reads an outline, with ids that are not there or are there twice', () => {
    const { title, slides } = parseOutline('title: "Filters"\nsection: One\n- a: First\n- a: Second\n3. Über Größe\n');
    expect(title).toBe('Filters');
    expect(slides).toEqual([{ id: 'a', title: 'First', section: 'One' }, { id: 'a-2', title: 'Second' }, { id: 'uber-grosse', title: 'Über Größe' }]);
  });
  it('takes scripts and web pictures out and draws formulas', () => {
    const made = cleanSlide('one', 'Here:\n<section id="x" class="cover"><script>alert(1)</script><img src="https://x.test/a.png"><img src="picture:1"><p>$x^2$</p><svg><path d="$1$"/></svg><aside>Say $x^2$</aside></section>', new Map([[1, '/_blob/a.png']]));
    expect('html' in made && made.html).toBe('<section id="one" class="cover"><img src="/_blob/a.png"><p><span data-words="math">x^2</span></p><svg><path d="$1$"/></svg><aside>Say x²</aside></section>\n');
    expect(cleanSlide('one', '<p>no</p>')).toHaveProperty('problem');
  });
});

describe('documents', () => {
  it('writes formulas and callouts as the page takes them, and back', () => {
    const text = toDocMarkdown('A $x^2$ b\n\n$$\n\\frac{1}{2}\n$$\n\n> [!warning] Careful\n> text\n\n```js\nconst a = "$x$";\n```');
    expect(text).toBe('A x² b\n\n```latex\n\\frac{1}{2}\n```\n\n> **Careful**\n>\n> text\n\n```js\nconst a = "$x$";\n```');
    expect(fromDocMarkdown('```latex\n\\frac{1}{2}\n```')).toBe('$$\n\\frac{1}{2}\n$$');
  });
  it('does not take a fold for one that a text only speaks of', () => {
    expect(splitBlocks('Use `<details>` to fold.\n\n# Next\n\nWrite \\<details> too.\n\nend')).toHaveLength(4);
    expect(splitBlocks('<details><summary>A</summary>\n\nsee `</details>`\n\n</DETAILS>\n\nend')).toHaveLength(2);
  });
  it('cuts a page into the blocks that the program has', () => {
    const page = '# T\n\np\n\n1. one\n2. two\n\n<details><summary>A</summary>\n\ntext\n\n- l1\n\n</details>\n<details><summary>B</summary>\n\nmore\n\n</details>\n\n- a\n- b\n\n1. c\n\n---\n\n> q1\n\n> q2\n\n| a |\n| --- |\n| 1 |\n\n```x\n\n# no\n```\n\nend';
    expect(splitBlocks(page).map((block) => block.slice(0, 5).split('\n')[0])).toEqual(['# T', 'p', '1. on', '<deta', '- a', '1. c', '---', '> q1', '> q2', '| a |', '```x', 'end']);
  });
  it('changes only what differs', () => {
    expect(diffBlocks(['a', 'b', 'c'], ['a', 'x', 'c', 'd'])).toEqual([{ kind: 'keep', from: 0 }, { kind: 'insert', text: 'x' }, { kind: 'delete', from: 1 }, { kind: 'keep', from: 2 }, { kind: 'insert', text: 'd' }]);
  });
  it('leaves out empty headings however the Markdown writes them', () => {
    expect(splitBlocks('##\n\np')).toEqual(['p']);
    expect(splitBlocks('## \n\np')).toEqual(['p']);
    expect(splitBlocks('# T\n\n##\n\np')).toEqual(['# T', 'p']);
  });
  it('cuts dividers, lists, quotes and tables as the document does', () => {
    expect(splitBlocks('p\n---\nmore')).toEqual(['p', '---', 'more']);
    expect(splitBlocks('- a\n---')).toEqual(['- a', '---']);
    expect(splitBlocks('- a\n\n1. b')).toEqual(['- a', '1. b']);
    expect(splitBlocks('- a\n\n- b')).toEqual(['- a\n\n- b']);
    expect(splitBlocks('p\n| a | b |\n| --- | --- |')).toEqual(['p\n| a | b |\n| --- | --- |']);
    expect(splitBlocks('a\nb')).toEqual(['a\nb']);
    expect(splitBlocks('> one\n>\n> two')).toEqual(['> one\n>\n> two']);
  });
});

describe('alignBlocks', () => {
  const outline = Array.from({ length: 10 }, (_, n) => ({ kind: 'paragraph', text: `Paragraph ${n}` }));
  const markdown = outline.map(({ text }) => text);

  it('lets one odd block of ten pass, and not two', () => {
    expect(alignBlocks(markdown.with(4, 'Other words'), outline)?.[4]).toEqual({ from: 4, to: 5 });
    expect(alignBlocks(markdown.with(4, 'Other words').with(5, 'And here'), outline)).toBeNull();
  });

  it('never pairs blocks of other kinds or another number of blocks', () => {
    expect(alignBlocks(markdown.with(4, '## Paragraph 4'), outline)).toBeNull();
    expect(alignBlocks(markdown.slice(1), outline)).toBeNull();
  });
});

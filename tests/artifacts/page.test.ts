import { describe, expect, it } from 'vitest';
import { toMathML } from '../../src/artifacts/math';
import { applyEdits, findPage, joinPage, lintPage, pageFile, pageSource, unfinishedPage } from '../../src/artifacts/page';
import { searchWords } from '../../src/core/find';

const ml = (latex: string): string => toMathML(latex, false).inner;
const page = (body: string, script = ''): string => `<!doctype html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n<meta name="viewport" content="width=device-width">\n<title>T</title>\n</head>\n<body>\n${body}\n${script && `<script>\n${script}\n</script>\n`}</body>\n</html>`;

describe('formulas for a browser', () => {
  it('draws fractions, scripts, roots and numbers', () => {
    expect(ml('\\frac{1}{1-az^{-1}}')).toBe('<mfrac><mn>1</mn><mrow><mn>1</mn><mo>−</mo><mi>a</mi><msup><mi>z</mi><mrow><mo>−</mo><mn>1</mn></mrow></msup></mrow></mfrac>');
    expect(ml('12.5x')).toBe('<mrow><mn>12.5</mn><mi>x</mi></mrow>');
    expect(ml('10^3')).toBe('<msup><mn>10</mn><mn>3</mn></msup>');
    expect(ml('\\sqrt[3]{x}')).toBe('<mroot><mi>x</mi><mn>3</mn></mroot>');
    expect(ml('a<b')).toBe('<mrow><mi>a</mi><mo>&lt;</mo><mi>b</mi></mrow>');
  });
  it('puts limits below, and tables behind their brace', () => {
    expect(ml('\\sum_{n=0}^{N}')).toMatch(/^<munderover><mo>∑<\/mo>/);
    expect(ml('\\lim_{x}')).toBe('<munder><mi>lim</mi><mi>x</mi></munder>');
    expect(ml('\\int_0^1')).toMatch(/^<msubsup>/);
    expect(ml('\\begin{cases}1 & n=0\\\\0 & n\\ne 0\\end{cases}')).toMatch(/^<mrow><mo stretchy="true">\{<\/mo><mtable><mtr><mtd style="text-align:left">/);
  });
});

describe('the file of a page', () => {
  it('draws formulas in the text and in scripts, and gives the source back', () => {
    const source = page('<p title="$x$">Pole $a<b$ and $$H(z)="1"$$ for &#36;5, <code>$HOME$</code></p>', 'const n = 2;\nout.innerHTML = `<b>${tex`h[4]=\\frac{${n}}{2}`}</b>`;');
    const file = pageFile(source);
    expect(file).toContain('data-tex="a<b"');
    expect(file).toContain('<math display="block"');
    expect(file).toContain('title="$x$"');
    expect(file).toContain('<code>$HOME$</code>');
    expect(file).toContain('<mfrac><mn>${n}</mn><mn>2</mn></mfrac>');
    expect(pageSource(file).trim()).toBe(source);
    expect(pageSource(pageFile(pageSource(file)))).toBe(pageSource(file));
    expect(lintPage(file)).toEqual([]);
  });
  it('gives a script text that is the drawn formula', () => {
    const file = pageFile(page('<p id="o">Something to see here.</p>', 'const n = 7; const s = tex`x^{${n}}`;'));
    const code = /<script>([\s\S]*)<\/script>/.exec(file)![1]!;
    expect(new Function(`${code}; return s;`)()).toBe('<math><msup><mi>x</mi><mn>7</mn></msup></math>');
  });
  it('shuts out the web, whatever the model wrote about it', () => {
    const file = pageFile('<html><head><meta http-equiv="Content-Security-Policy" content="default-src *"><title>T</title></head><body>x</body></html>');
    expect(file.match(/Content-Security-Policy/g)).toHaveLength(1);
    expect(file).toContain("default-src 'self' data: blob:");
    expect(file.indexOf('Content-Security-Policy')).toBeLessThan(file.indexOf('<title>'));
    expect(file).toMatch(/^<!doctype html>/);
    expect(file).toContain('charset');
  });
  it('puts pictures of the note in place and leaves out those that are not there', () => {
    const file = pageFile(page('<img alt="a" src="picture:1"><img alt="b" src="picture:2">'), new Map([[1, 'images/1.png']]));
    expect(file).toContain('src="images/1.png"');
    expect(file).not.toContain('picture:');
  });
  it('tells what cannot work', () => {
    expect(lintPage(page('<script src="https://cdn.example/x.js"></script>'))[0]).toContain('cdn.example');
    expect(lintPage(page('x', 'const a = ;'))[0]).toContain('cannot run');
    expect(lintPage(page('x', 'q.innerHTML = "What is $\\\\frac{1}{2}$?";'))[0]).toContain('with its dollars');
    expect(lintPage(page('x', 'q.textContent = `ROC: $|z|>${r}$.`;'))[0]).toContain('with its dollars');
    expect(lintPage(page('x', 'const ok = /^a$/.test(x) || /^b$/.test(y);'))).toEqual([]);
    expect(lintPage(page('x', 'q.innerHTML = "It costs $5 and $6";'))).toEqual([]);
    expect(lintPage(page('x', 'q.innerHTML = tex("a");'))[0]).toContain('could not be drawn');
  });
});

describe('a page on its way', () => {
  it('finds the page in an answer', () => {
    expect(findPage(`Here:\n${page('a')}\nDone.`)).toBe(page('a'));
    expect(findPage('No page.')).toBeNull();
  });
  it('shows what is whole of an unfinished one, without its script', () => {
    expect(unfinishedPage('<!doctype html><html><head><style>a{')).toBeNull();
    const shown = unfinishedPage(`${page('<h1>A title that is long enough</h1>\n<svg><path', '').split('</body>')[0]!}`)!;
    expect(shown).toContain('long enough</h1>');
    expect(shown).not.toContain('<svg');
    expect(unfinishedPage(page('<h1>A title that is long enough</h1>', 'let x = 1;').split('= 1')[0]!)).not.toContain('<script');
  });
  it('joins two parts, also when lines are repeated or the model starts over', () => {
    expect(joinPage('a\nlast line\n', 'last line\nb')).toBe('a\nlast line\nb');
    expect(joinPage('a\nb\n', 'c')).toBe('a\nb\nc');
    expect(joinPage('<!doctype html>\nhalf', page('all'))).toBe(page('all'));
  });
});

describe('changes of a page', () => {
  it('needs each place exactly once, but forgives the room at the ends of lines', () => {
    expect(applyEdits('a\n  b c\nd', [{ find: 'b c', with: 'x' }]).source).toBe('a\n  x\nd');
    expect(applyEdits('  a\n    b\nc', [{ find: 'a\nb', with: 'x' }]).source).toBe('x\nc');
    const twice = applyEdits('a\na', [{ find: 'a', with: 'x' }]);
    expect(twice).toMatchObject({ source: 'a\na', missed: [{ find: 'a' }] });
    expect(applyEdits('a', [{ find: 'a', with: '$& $1' }]).source).toBe('$& $1');
  });
  it('draws formulas between dollars in a script where the string is HTML, and gives them back as they were', () => {
    const html = page('<p id="a"></p>', [
      "// don't stop here",
      "a.innerHTML = 'The ROC is $|z| &gt; 0.5$ here';",
      String.raw`a.innerHTML = "<b>$\\Omega_c = 1$</b>";`,
      'a.innerHTML = `<i>$x^2$</i> ${n}`;',
    ].join('\n'));
    const file = pageFile(html);
    expect(file.match(/<math/g)).toHaveLength(3);
    expect(file).toContain('Ω');
    expect(lintPage(file)).toEqual([]);
    expect(pageSource(file).trim()).toBe(html);
    // This one may go into textContent, and these are prices and code.
    const plain = page('<p id="a"></p>', "a.textContent = '$|z| = 1$';\nb = '<b>$5 or $6</b>';\nc = `<b>${x}</b> ${y}`;");
    expect(pageFile(plain)).not.toContain('<math');
  });
});

describe('what to search for', () => {
  it('keeps the subject of a request', () => {
    expect(searchWords('Find sources on the web about pole-zero cancellation and add a slide')).toBe('pole-zero cancellation');
    expect(searchWords('Please search for links')).toBe('');
  });
});

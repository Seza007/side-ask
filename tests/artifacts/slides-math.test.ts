import { describe, expect, it } from 'vitest';
import { apart, cleanSlide } from '../../src/artifacts/slides';

describe('apart', () => {
  it('parts a formula at its wide spaces', () => {
    expect(apart('s_k = \\Omega_c e^{j\\pi}, \\quad k = 1, 2')).toEqual(['s_k = \\Omega_c e^{j\\pi},', 'k = 1, 2']);
    expect(apart('a \\qquad b \\quad c')).toEqual(['a', 'b', 'c']);
  });

  it('keeps together what is inside of something', () => {
    for (const latex of ['x = \\left( a \\quad b \\right)', '\\frac{a \\quad b}{c}', '\\begin{cases} 1 & a \\\\ 0 \\quad & b \\end{cases}', 'a \\{ b', '\\quad']) expect(apart(latex)).toEqual([latex]);
  });
});

it('a slide can break the line between the parts', () => {
  const made = cleanSlide('poles', '<section><p class="formula">$a = b, \\quad k = 1$</p></section>');
  expect('html' in made && made.html.match(/data-words="math"/g)).toHaveLength(2);
});

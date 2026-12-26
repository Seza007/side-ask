import { describe, expect, it } from 'vitest';
import { findAnchor, FORMULA, makeAnchor, restoreFormulas } from '../../src/core/anchor';

const at = (source: string, part: string, nth = 0): { from: number; to: number } => {
  let from = -1;
  for (let n = 0; n <= nth; n++) from = source.indexOf(part, from + 1);
  return { from, to: from + part.length };
};
const anchorOf = (source: string, part: string, nth = 0) => {
  const { from, to } = at(source, part, nth);
  return makeAnchor(source, from, to)!;
};

describe('makeAnchor and findAnchor', () => {
  const text = 'The ROC is a ring.\n\nIt holds no pole, and the ROC is\n  connected.';

  it('finds the same place again', () => {
    for (const [part, nth] of [['ring', 0], ['ROC', 1], ['It holds no pole', 0], ['connected.', 0], ['The', 0]] as const) {
      expect(findAnchor(text, anchorOf(text, part, nth))).toEqual(at(text, part, nth));
    }
  });

  it('drops white space at the ends and ignores its kind inside', () => {
    const anchor = makeAnchor(text, text.indexOf(' is\n'), text.length)!;
    expect(anchor.text).toBe('is connected.');
    const other = text.replace('is\n  connected', 'is connected');
    const found = findAnchor(other, anchor)!;
    expect(other.slice(found.from, found.to)).toBe('is connected.');
    expect(makeAnchor(text, 18, 20)).toBeNull();
    expect(makeAnchor('', 0, 0)).toBeNull();
    expect(makeAnchor(text, text.length, text.length)).toBeNull();
  });

  it('tells equal passages apart by what is around them', () => {
    const second = anchorOf(text, 'ROC is', 1);
    const moved = `A new first paragraph about the ROC is here.\n\n${text}`;
    const found = findAnchor(moved, second)!;
    expect(moved.slice(found.from, found.to + 12)).toBe('ROC is\n  connected');
  });

  it('takes the nearest of places that fit equally well', () => {
    const list = 'aa bb '.repeat(40);
    const anchor = anchorOf(list, 'bb', 17);
    expect(findAnchor(list, anchor)).toEqual(at(list, 'bb', 17));
  });

  it('works on formulas alone', () => {
    const math = `First ${FORMULA} then ${FORMULA} and ${FORMULA}.`;
    expect(findAnchor(math, anchorOf(math, FORMULA, 1))).toEqual(at(math, FORMULA, 1));
  });

  it('gives null when the passage is gone', () => {
    expect(findAnchor('Something else', anchorOf(text, 'ring'))).toBeNull();
    expect(findAnchor(text, { text: '', prefix: '', suffix: '', start: 0 })).toBeNull();
  });
});

describe('restoreFormulas', () => {
  const source = 'With $x[n]$ and `$no$` we get\n$$\nX(z) = 1\n$$\nand $|z| > a$.';

  it('puts the LaTeX back by position', () => {
    expect(restoreFormulas(`we get ${FORMULA} and ${FORMULA}`, 1, 3, source)).toBe('we get $$ X(z) = 1 $$ and $|z| > a$');
    expect(restoreFormulas('no math', 0, 3, source)).toBe('no math');
  });

  it('names no formula when they cannot be told apart', () => {
    expect(restoreFormulas(`see ${FORMULA}`, 0, 2, source)).toBe('see [formula]');
    expect(restoreFormulas(`see ${FORMULA}`, 5, 3, source)).toBe('see [formula]');
  });
});

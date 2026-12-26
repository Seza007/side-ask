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

  it('matches NFC and NFD text in both directions and keeps combining marks in offsets', () => {
    const nfc = 'Un café noir et du résumé.';
    const nfd = 'Un cafe\u0301 noir et du re\u0301sume\u0301.';

    // Anchor made from NFC found in NFD keeps the trailing combining mark.
    const fromNfc = anchorOf(nfc, 'café');
    const inNfd = findAnchor(nfd, fromNfc)!;
    expect(inNfd).not.toBeNull();
    expect(nfd.slice(inNfd.from, inNfd.to)).toBe('cafe\u0301');

    // Anchor made from NFD found in NFC returns the NFC word.
    const fromNfd = anchorOf(nfd, 're\u0301sume\u0301');
    const inNfc = findAnchor(nfc, fromNfd)!;
    expect(inNfc).not.toBeNull();
    expect(nfc.slice(inNfc.from, inNfc.to)).toBe('résumé');

    // Anchor made from NFD found back in NFD preserves exact combining mark offsets.
    const backInNfd = findAnchor(nfd, fromNfd)!;
    expect(backInNfd).not.toBeNull();
    expect(nfd.slice(backInNfd.from, backInNfd.to)).toBe('re\u0301sume\u0301');

    // Legacy stored anchor whose text/context are still NFD finds NFC and NFD sources.
    const rawNfdAnchor = {
      text: 'cafe\u0301',
      prefix: 'Un ',
      suffix: ' noir',
      start: 3,
    };
    const rawInNfc = findAnchor(nfc, rawNfdAnchor)!;
    expect(nfc.slice(rawInNfc.from, rawInNfc.to)).toBe('café');
    const rawInNfd = findAnchor(nfd, rawNfdAnchor)!;
    expect(nfd.slice(rawInNfd.from, rawInNfd.to)).toBe('cafe\u0301');

    // Disambiguates duplicate passages when prefix/suffix differ only in composition.
    const dupNfc = 'un café chaud et un café froid.';
    const dupNfd = 'un cafe\u0301 chaud et un cafe\u0301 froid.';
    const second = anchorOf(dupNfc, 'café', 1);
    const foundSecond = findAnchor(dupNfd, second)!;
    expect(dupNfd.slice(foundSecond.from, foundSecond.to + 6)).toBe('cafe\u0301 froid');
  });

  it('keeps multiple combining marks in any order inside the returned slice', () => {
    const orderA = 'Base e\u0301\u0323 end.';
    const orderB = 'Base e\u0323\u0301 end.';
    const anchor = anchorOf(orderA, 'e\u0301\u0323');
    const found = findAnchor(orderB, anchor)!;
    expect(found).not.toBeNull();
    expect(orderB.slice(found.from, found.to)).toBe('e\u0323\u0301');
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

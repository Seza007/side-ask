import { describe, expect, it } from 'vitest';
import { estimateTokens } from '../../src/core/context';
import { findQuote, pickPassages, wordsOf } from '../../src/core/passages';

const filler = (n: number): string => `The committee met on day ${n} and talked about the budget of the library. Nothing was decided, and tea was served.\n`.repeat(12);
const page = (n: number, text = filler(n)): string => `[Page ${n}]\n${text}`;
const book = (pages: number, special: Record<number, string>): string => Array.from({ length: pages }, (_, n) => page(n + 1, special[n + 1])).join('\n');
const one = (text: string, question: string, room: number) => pickPassages([{ id: 'a', name: 'a.pdf', text }], question, room)[0]!;

describe('pickPassages', () => {
  it('sends a text whole if there is room', () => {
    const text = book(3, {});
    expect(one(text, 'What?', 5000)).toEqual({ id: 'a', name: 'a.pdf', text });
  });

  it('finds the answer near the end of a long text, and tells the page', () => {
    const text = book(400, { 371: 'The guard interval of numerology 2 is 1.17 microseconds.' });
    const { text: sent, parts } = one(text, 'How long is the guard interval for numerology 2?', 4000);
    expect(estimateTokens(text)).toBeGreaterThan(100_000);
    expect(sent).toContain('[Page 371]\nThe guard interval of numerology 2 is 1.17 microseconds.');
    expect(sent.startsWith('[Page 1]')).toBe(true);
    expect(estimateTokens(sent)).toBeLessThanOrEqual(4000);
    expect(parts!.sent).toBeLessThan(parts!.of);
    expect(sent).toContain('[… left out …]');
  });

  it('names the page and the heading of a part that starts in the middle', () => {
    const text = `# Filters\n${filler(1).repeat(4)}\nThe zebra constant is 7.\n${filler(2).repeat(40)}`;
    expect(one(text, 'zebra constant', 1500).text).toMatch(/\[… left out …\] \(“Filters”\)[^]*zebra constant is 7/);
  });

  it('takes a sample of the whole if nothing fits the question', () => {
    const { text } = one(book(300, {}), 'Fasse zusammen', 6000);
    const pages = [...text.matchAll(/\[Page (\d+)\]/g)].map(([, n]) => Number(n));
    expect(pages.some((n) => n > 200)).toBe(true);
    expect(pages.some((n) => n > 80 && n < 200)).toBe(true);
    expect(pages).toEqual([...pages].sort((a, b) => a - b));
  });

  it('keeps a small text whole next to a long one', () => {
    const [long, small] = pickPassages([{ id: 'a', name: 'a', text: book(300, {}) }, { id: 'b', name: 'b', text: 'Key: 42' }], 'What is the budget?', 5000);
    expect(small).toEqual({ id: 'b', name: 'b', text: 'Key: 42' });
    expect(long!.parts).toBeDefined();
  });

  it('copes with one endless line, no words and no room', () => {
    const minified = `${'var a=1;'.repeat(20_000)}needle=5;${'var b=2;'.repeat(20_000)}`;
    const { text } = one(minified, 'What is needle?', 3000);
    expect(text).toContain('needle=5');
    expect(one(minified, '???', 3000).text.length).toBeGreaterThan(1000);
    expect(one(minified, 'x', 0).text).toBe('[… left out …]');
  });

  it('is quick with a very long text', () => {
    const text = book(4000, {});
    const start = Date.now();
    one(text, 'guard interval budget', 60_000);
    expect(Date.now() - start).toBeLessThan(3000);
  });
});

it('compares words by their stem, and reads scripts without spaces', () => {
  expect(wordsOf('What are the Filters?')).toEqual(wordsOf('filter'));
  expect(wordsOf('傅里叶变换')).toContain('变换');
});

it('keeps combining marks attached inside words instead of splitting them', () => {
  expect(wordsOf('ab\u0301c')).toEqual(['ab\u0301c']);
  expect(wordsOf('हिंदी भाषा')).toEqual(['हिंदी', 'भाषा']);
  expect(wordsOf('cafe\u0301')).toEqual(wordsOf('café'));
});

describe('findQuote', () => {
  it('looks past line ends, marks and hyphens', () => {
    expect(findQuote('# Filters\n\nA **causal** fil-\nter needs no “future” samples.', 'causal filter needs no "future"')).toEqual({ passage: 'A **causal** fil-\nter needs no “future” samples.', place: 'Filters' });
  });

  it('takes the longest part of a shortened quote, and says no to the rest', () => {
    expect(findQuote('one two three four five', 'one … three four five')?.passage).toBe('one two three four five');
    expect(findQuote('one two three', 'one four')).toBeNull();
    expect(findQuote('one two three', '…')).toBeNull();
  });

  it('matches NFC and NFD quotes in both directions and keeps combining marks', () => {
    const nfc = '# Résumé\n\nUn café noir est prêt.';
    const nfd = '# Re\u0301sume\u0301\n\nUn cafe\u0301 noir est pre\u0302t.';

    expect(findQuote(nfd, 'café noir est prêt')).toEqual({
      passage: 'Un cafe\u0301 noir est pre\u0302t.',
      place: 'Re\u0301sume\u0301',
    });
    expect(findQuote(nfc, 'cafe\u0301 noir est pre\u0302t')).toEqual({
      passage: 'Un café noir est prêt.',
      place: 'Résumé',
    });

    // When the match ends on a decomposed letter, the original combining mark stays in the slice.
    const short = findQuote(`A${'x'.repeat(300)} cafe\u0301 ${'y'.repeat(300)}`, 'café');
    expect(short?.passage).toContain('cafe\u0301');
  });

  it('keeps UTF-16 offsets aligned when emoji precede the quote', () => {
    const text = '🚀 intro paragraph\n\nTarget **cafe\u0301** here.';
    expect(findQuote(text, 'café here')?.passage).toBe('Target **cafe\u0301** here.');
  });
});

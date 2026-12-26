import { describe, expect, it, vi } from 'vitest';
import type { DocSnapshot, LocateFn } from '../../src/contracts';
import { citationPlaceholder } from '../../src/contracts';
import { extractCitations } from '../../src/core/citations';

const NONCE = 'abcd1234';
const P = (n: number): string => citationPlaceholder(NONCE, n);
const lines = Array.from({ length: 50 }, (_, n) => `line ${n + 1} text`);
lines[11] = 'f[0] = 1 and say "hi" to **everyone** here';
const doc: DocSnapshot = {
  path: 'Notes/a.md', title: 'a', kind: 'markdown', text: lines.join('\n'), hash: 'hash', headings: [],
};
const nowhere: LocateFn = () => null;
const run = (md: string, locate = nowhere) => extractCitations(md, doc, NONCE, locate);
const range = (startLine: number, endLine = startLine) => ({ startLine, endLine });

describe('citation forms', () => {
  it.each([
    ['[L42]', range(42)],
    ['[L42-L48]', range(42, 48)],
    ['[L42-48]', range(42, 48)],
    ['[L42–L48]', range(42, 48)],
    ['[L48-L42]', range(42, 48)],
  ])('%s', (md, expected) => {
    const { markdown, citations } = run(`See ${md}.`);
    expect(markdown).toBe(`See ${P(0)}.`);
    expect(citations).toEqual([{
      index: 0, range: expected, docPath: 'Notes/a.md', docHash: 'hash', status: 'exact',
      anchorText: lines.slice(expected.startLine - 1, expected.endLine).join('\n'),
    }]);
  });

  it('reads several ranges in one bracket', () => {
    const { markdown, citations } = run('x [L4, L9-L12] y');
    expect(markdown).toBe(`x ${P(0)} ${P(1)} y`);
    expect(citations.map((c) => c.range)).toEqual([range(4), range(9, 12)]);
  });

  it('gives the quote to the range that contains it', () => {
    const { citations } = run('[L12, L20: "f[0] = 1"]');
    expect(citations.map((c) => c.quote)).toEqual(['f[0] = 1', undefined]);
    expect(citations.map((c) => c.status)).toEqual(['exact', 'exact']);
  });
});

describe('quotes', () => {
  it.each([
    ['[L12: "f[0] = 1"]', 'f[0] = 1'],
    ['[L12: "say \\"hi\\""]', 'say "hi"'],
    ['[L12: "say "hi" to"]', 'say "hi" to'],
    ['[L12: “f[0] = 1” ]', 'f[0] = 1'],
    ['[L12: "to everyone  HERE"]', 'to everyone  HERE'],
  ])('%s', (md, quote) => {
    const { markdown, citations } = run(md);
    expect(markdown).toBe(P(0));
    expect(citations).toMatchObject([{ quote, status: 'exact', range: range(12), anchorText: lines[11] }]);
  });

  it('unescapes backslashes', () => {
    expect(run('[L1: "a\\\\b"]').citations[0]!.quote).toBe('a\\b');
  });

  it('leaves unfinished, multi-line and over-long quotes alone', () => {
    for (const md of ['[L12: "never closed', '[L12: "a\nb"]', `[L12: "${'x'.repeat(401)}"]`, '[L12: ""]', '[L12: bare]']) {
      expect(run(md)).toEqual({ markdown: md, citations: [] });
    }
    expect(run(`[L12: "${'x'.repeat(400)}"]`).citations).toHaveLength(1);
  });

  it('relocates a quote that is not in the cited lines', () => {
    const locate = vi.fn<LocateFn>(() => ({ from: 0, to: 4, range: range(30, 31), score: 1 }));
    const { citations } = run('[L3: "line 30 text"]', locate);
    expect(locate).toHaveBeenCalledWith('line 30 text', range(3), doc.text);
    expect(citations[0]).toMatchObject({ status: 'relocated', range: range(30, 31), anchorText: 'line 30 text\nline 31 text' });
  });

  it('marks a quote found nowhere as unverified', () => {
    expect(run('[L3: "made up"]').citations[0]).toMatchObject({ status: 'unverified', range: range(3), anchorText: 'line 3 text' });
  });
});

describe('ranges outside the note', () => {
  it('clamps and marks them', () => {
    expect(run('[L9999]').citations[0]).toMatchObject({ status: 'unverified', range: range(50), anchorText: 'line 50 text' });
    expect(run('[L0-L2]').citations[0]).toMatchObject({ status: 'unverified', range: range(1, 2) });
  });

  it('verifies nothing against an empty snapshot', () => {
    const { citations } = extractCitations('[L1]', { ...doc, kind: 'pdf', text: '' }, NONCE, nowhere);
    expect(citations[0]).toMatchObject({ status: 'unverified', anchorText: '' });
  });
});

describe('text that is not a citation', () => {
  it.each([
    '[L42](https://x.y)', '`[L42]`', '```\n[L42]\n```', '$x[1]$', '$[L42]$', '$$\n[L42]\n$$', '[[L42]]', '\\[L42]',
    '[l42]', '[L]', '[L4,]', '[42]', '[L4 5]', '[Lemma 4]', '`a [L4: "b` c"]',
  ])('%s', (md) => {
    expect(run(md)).toEqual({ markdown: md, citations: [] });
  });

  it('still reads citations around code, math and a stray $$', () => {
    expect(run('`[L1]` [L2] $x$ [L3]').markdown).toBe(`\`[L1]\` ${P(0)} $x$ ${P(1)}`);
    expect(run('costs $$ a lot [L2]').citations).toHaveLength(1);
    expect(run('[L1: "price $5"] and [L2: "x$"]').citations).toHaveLength(2);
  });
});

describe('spacing', () => {
  it('lets emphasis close before the placeholder', () => {
    expect(run('**Note:**[L4]').markdown).toBe(`**Note:** ${P(0)}`);
    expect(run('_Note._[L4]').markdown).toBe(`_Note._ ${P(0)}`);
  });

  it('does not add a space after an opening mark', () => {
    expect(run('**[L4]**').markdown).toBe(`**${P(0)}**`);
    expect(run('(**[L4]**)').markdown).toBe(`(**${P(0)}**)`);
    expect(run('word[L4].').markdown).toBe(`word${P(0)}.`);
  });

  it('keeps the placeholder out of a bare URL', () => {
    expect(run('https://x.y/z[L4]').markdown).toBe(`https://x.y/z ${P(0)}`);
  });
});

describe('citations of sources', () => {
  const sources = [
    { id: 'a', n: 1, kind: 'link' as const, name: 'Z-transform', ref: 'https://a.org/z', text: '[Page 1]\nIntro.\n\n[Page 2]\nThe region of convergence\nis a ring in the z-plane.\n\nMore.' },
    { id: 'b', n: 3, kind: 'note' as const, name: 'Week 3', ref: 'Week 3.md', text: 'Poles.' },
  ];
  const cited = (md: string) => extractCitations(md, doc, NONCE, nowhere, sources);

  it('finds the quote in the source, and its page', () => {
    const { markdown, citations } = cited('It is a ring [S1: "region of convergence is a ring"].');
    expect(markdown).toBe(`It is a ring ${P(0)}.`);
    expect(citations[0]).toMatchObject({ status: 'exact', quote: 'region of convergence is a ring', source: { id: 'a', n: 1, name: 'Z-transform', ref: 'https://a.org/z', place: 'page 2' } });
    expect(citations[0]!.anchorText).toBe('The region of convergence\nis a ring in the z-plane.');
    expect(citations[0]!.source).not.toHaveProperty('text');
  });

  it('reads several, mixed with lines and with a page', () => {
    const { citations } = cited('[S1, S3] [L4, S3] [S1, p. 2: "Intro"]');
    expect(citations.map((c) => [c.source?.n, c.range.startLine, c.status])).toEqual([[1, 1, 'exact'], [3, 1, 'exact'], [undefined, 4, 'exact'], [3, 1, 'exact'], [1, 1, 'exact']]);
  });

  it('does not vouch for what is not there', () => {
    expect(cited('[S1: "a square"]').citations[0]).toMatchObject({ status: 'unverified', source: { n: 1 } });
    expect(cited('[S2]').citations[0]).toMatchObject({ status: 'unverified', source: { n: 2, name: '' } });
  });

  it('is only text in an answer that had no sources', () => {
    expect(run('The set [S1] is open.')).toEqual({ markdown: 'The set [S1] is open.', citations: [] });
  });
});

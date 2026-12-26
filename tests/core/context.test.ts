import { describe, expect, it } from 'vitest';
import type * as C from '../../src/contracts';
import { buildContext, estimateTokens, splitBudget } from '../../src/core/context';

function makeDoc(
  text: string,
  extra: Partial<C.DocSnapshot> = {},
): C.DocSnapshot {
  return {
    path: 'notes/lecture.md',
    title: 'Lecture',
    kind: 'markdown',
    text,
    hash: '',
    headings: [],
    ...extra,
  };
}

function lines(count: number, prefix = 'line'): string {
  return Array.from({ length: count }, (_, i) => `${prefix} ${i + 1}`).join('\n');
}

describe('estimateTokens', () => {
  it('returns 0 for empty text', () => {
    expect(estimateTokens('')).toBe(0);
  });

  it('counts ASCII at 4 characters per token, rounded up', () => {
    expect(estimateTokens('a')).toBe(1);
    expect(estimateTokens('abcd')).toBe(1);
    expect(estimateTokens('abcde')).toBe(2);
    expect(estimateTokens('a'.repeat(400))).toBe(100);
  });

  it('counts non-ASCII at 1.5 characters per token, rounded up', () => {
    expect(estimateTokens('é')).toBe(1);
    expect(estimateTokens('éé')).toBe(2);
    expect(estimateTokens('ééé')).toBe(2);
    expect(estimateTokens('π'.repeat(15))).toBe(10);
  });

  it('combines ASCII and non-ASCII counts', () => {
    expect(estimateTokens('aaaaé')).toBe(2);
    expect(estimateTokens('😀')).toBe(1);
  });
});

describe('splitBudget', () => {
  it('uses the setting when no model context is provided', () => {
    expect(splitBudget({ setting: 32000, historyTokens: 0, fixedTokens: 0 })).toEqual({
      history: 0,
      document: 32000,
    });
    expect(splitBudget({ setting: 32000, historyTokens: 2000, fixedTokens: 1000 })).toEqual({
      history: 2000,
      document: 29000,
    });
  });

  it('caps history at min(8000, 25% of total) and gives unused history to the document', () => {
    expect(splitBudget({ setting: 32000, historyTokens: 20000, fixedTokens: 0 })).toEqual({
      history: 8000,
      document: 24000,
    });
    expect(splitBudget({ setting: 32000, modelContext: 1000000, historyTokens: 20000, fixedTokens: 500 })).toEqual({
      history: 8000,
      document: 23500,
    });
  });

  it('caps total at 60% of the model context window', () => {
    expect(splitBudget({ setting: 32000, modelContext: 10000, historyTokens: 5000, fixedTokens: 1000 })).toEqual({
      history: 1500,
      document: 3500,
    });
    expect(splitBudget({ setting: 32000, modelContext: 60000, historyTokens: 5000, fixedTokens: 1000 })).toEqual({
      history: 5000,
      document: 26000,
    });
  });

  it('clamps negative or oversized inputs safely', () => {
    expect(splitBudget({ setting: 1000, historyTokens: -50, fixedTokens: -10 })).toEqual({
      history: 0,
      document: 1000,
    });
    expect(splitBudget({ setting: 1000, historyTokens: 100, fixedTokens: 5000 })).toEqual({
      history: 100,
      document: 0,
    });
    expect(splitBudget({ setting: 32000, modelContext: 0, historyTokens: 0, fixedTokens: 0 })).toEqual({
      history: 0,
      document: 32000,
    });
  });
});

describe('buildContext', () => {
  it('returns an empty context for empty or non-markdown documents', () => {
    const empty = { body: '', includedRanges: [], estimatedTokens: 0, truncated: false };
    expect(buildContext(makeDoc(''), [], 1000, { frontmatter: true })).toEqual(empty);
    expect(buildContext(makeDoc('some text', { kind: 'pdf' }), [], 1000, { frontmatter: true })).toEqual(empty);
    expect(buildContext(makeDoc('some text', { kind: 'none' }), [], 1000, { frontmatter: true })).toEqual(empty);
  });

  it('sends the entire numbered document when it fits the budget', () => {
    const text = '# Title\nFirst line\nSecond line';
    const ctx = buildContext(makeDoc(text), [], 1000, { frontmatter: true });
    expect(ctx.body).toBe('1| # Title\n2| First line\n3| Second line');
    expect(ctx.includedRanges).toEqual([{ startLine: 1, endLine: 3 }]);
    expect(ctx.truncated).toBe(false);
    expect(ctx.estimatedTokens).toBe(estimateTokens(ctx.body));
    expect(ctx.estimatedTokens).toBeLessThanOrEqual(1000);
  });

  it('treats a budget exactly equal to the full cost as fitting', () => {
    const text = 'one\ntwo\nthree';
    const full = '1| one\n2| two\n3| three';
    const budget = estimateTokens(full);
    const ctx = buildContext(makeDoc(text), [], budget, { frontmatter: true });
    expect(ctx.truncated).toBe(false);
    expect(ctx.body).toBe(full);
  });

  it('hides YAML frontmatter while preserving true 1-based line numbers', () => {
    const text = '---\ntitle: Lecture\ntags: [a, b]\n---\n# Heading\nBody line';
    const doc = makeDoc(text, {
      headings: [{ level: 1, text: 'Heading', line: 5 }],
    });
    const hidden = buildContext(doc, [], 1000, { frontmatter: false });
    expect(hidden.body).toBe('5| # Heading\n6| Body line');
    expect(hidden.includedRanges).toEqual([{ startLine: 5, endLine: 6 }]);
    expect(hidden.truncated).toBe(false);

    const included = buildContext(doc, [], 1000, { frontmatter: true });
    expect(included.body).toBe(
      '1| ---\n2| title: Lecture\n3| tags: [a, b]\n4| ---\n5| # Heading\n6| Body line',
    );
    expect(included.includedRanges).toEqual([{ startLine: 1, endLine: 6 }]);
  });

  it('detects CRLF frontmatter and a BOM cleanly', () => {
    const text = '\uFEFF---\r\ntitle: T\r\n---\r\nBody';
    const ctx = buildContext(makeDoc(text), [], 1000, { frontmatter: false });
    expect(ctx.body).toBe('4| Body');
    expect(ctx.includedRanges).toEqual([{ startLine: 4, endLine: 4 }]);
  });

  it('does not treat an unclosed starting delimiter as frontmatter', () => {
    const text = '---\nnot closed\nstill body';
    const ctx = buildContext(makeDoc(text), [], 1000, { frontmatter: false });
    expect(ctx.body).toBe('1| ---\n2| not closed\n3| still body');
  });

  it('returns empty when the document is only frontmatter and frontmatter is hidden', () => {
    const ctx = buildContext(makeDoc('---\na: 1\n---'), [], 1000, { frontmatter: false });
    expect(ctx).toEqual({ body: '', includedRanges: [], estimatedTokens: 0, truncated: false });
  });

  it('keeps true line numbers for blank lines', () => {
    const ctx = buildContext(makeDoc('first\n\nthird'), [], 1000, { frontmatter: true });
    expect(ctx.body).toBe('1| first\n2| \n3| third');
  });

  it('truncates long notes while keeping focus ranges and headings', () => {
    const text = lines(120);
    const doc = makeDoc(text, {
      headings: [
        { level: 1, text: 'One', line: 1 },
        { level: 1, text: 'Thirty', line: 30 },
        { level: 1, text: 'Sixty', line: 60 },
        { level: 1, text: 'Ninety', line: 90 },
      ],
    });
    const budget = 200;
    const ctx = buildContext(doc, [{ startLine: 70, endLine: 72 }], budget, { frontmatter: true });
    expect(ctx.truncated).toBe(true);
    expect(ctx.estimatedTokens).toBe(estimateTokens(ctx.body));
    expect(ctx.estimatedTokens).toBeLessThanOrEqual(budget);
    expect(ctx.body).toContain('70| line 70');
    expect(ctx.body).toContain('71| line 71');
    expect(ctx.body).toContain('72| line 72');
    expect(ctx.body).toContain('1| line 1');
    expect(ctx.body).toContain('30| line 30');
    expect(ctx.body).toContain('60| line 60');
    expect(ctx.body).toContain('90| line 90');
    expect(ctx.body).toMatch(/… lines \d+-\d+ omitted …/);
    expect(ctx.includedRanges.length).toBeGreaterThan(1);
    expect(ctx.includedRanges.some((r) => r.startLine <= 70 && r.endLine >= 72)).toBe(true);
    for (let i = 1; i < ctx.includedRanges.length; i++) {
      expect(ctx.includedRanges[i]!.startLine).toBeGreaterThan(ctx.includedRanges[i - 1]!.endLine + 1);
    }
    for (const range of ctx.includedRanges) {
      expect(range.startLine).toBeGreaterThanOrEqual(1);
      expect(range.endLine).toBeLessThanOrEqual(120);
    }
  });

  it('always prioritizes focus ranges even with a tight budget', () => {
    const doc = makeDoc(lines(120), {
      headings: [{ level: 1, text: 'H', line: 1 }],
    });
    const ctx = buildContext(doc, [{ startLine: 70, endLine: 72 }], 60, { frontmatter: true });
    expect(ctx.truncated).toBe(true);
    expect(ctx.body).toContain('70| line 70');
    expect(ctx.body).toContain('71| line 71');
    expect(ctx.body).toContain('72| line 72');
    expect(ctx.estimatedTokens).toBeLessThanOrEqual(60);
  });

  it('respects the budget at several sizes while keeping the quoted lines', () => {
    const doc = makeDoc(lines(200), {
      headings: [
        { level: 1, text: 'H1', line: 1 },
        { level: 1, text: 'H2', line: 100 },
        { level: 1, text: 'H3', line: 150 },
      ],
    });
    for (const budget of [80, 160, 320, 640]) {
      const ctx = buildContext(doc, [{ startLine: 100, endLine: 103 }], budget, { frontmatter: true });
      expect(ctx.truncated).toBe(true);
      expect(ctx.estimatedTokens).toBe(estimateTokens(ctx.body));
      expect(ctx.estimatedTokens).toBeLessThanOrEqual(budget);
      for (const n of [100, 101, 102, 103]) {
        expect(ctx.body).toContain(`${n}| line ${n}`);
      }
    }
  });

  it('includes the cursor line as a focus point', () => {
    const doc = makeDoc(lines(120), { cursorLine: 50 });
    const ctx = buildContext(doc, [], 60, { frontmatter: true });
    expect(ctx.truncated).toBe(true);
    expect(ctx.body).toContain('50| line 50');
    expect(ctx.estimatedTokens).toBeLessThanOrEqual(60);
  });

  it('merges adjacent focus ranges without an omission marker between them', () => {
    const doc = makeDoc(lines(80));
    const ctx = buildContext(
      doc,
      [
        { startLine: 20, endLine: 21 },
        { startLine: 22, endLine: 23 },
      ],
      60,
      { frontmatter: true },
    );
    expect(ctx.truncated).toBe(true);
    expect(ctx.body).toContain('20| line 20\n21| line 21\n22| line 22\n23| line 23');
    expect(ctx.includedRanges.some((r) => r.startLine <= 20 && r.endLine >= 23)).toBe(true);
  });

  it('normalizes reversed and out-of-range focus ranges', () => {
    const doc = makeDoc(lines(50));
    const ctx = buildContext(doc, [{ startLine: 30, endLine: 28 }], 40, { frontmatter: true });
    expect(ctx.truncated).toBe(true);
    expect(ctx.body).toContain('28| line 28');
    expect(ctx.body).toContain('29| line 29');
    expect(ctx.body).toContain('30| line 30');
  });

  it('does not mark hidden frontmatter as an omitted gap', () => {
    const text = `---\ntitle: T\n---\n${lines(100)}`;
    const doc = makeDoc(text);
    const ctx = buildContext(doc, [{ startLine: 60, endLine: 60 }], 50, { frontmatter: false });
    expect(ctx.truncated).toBe(true);
    expect(ctx.body).not.toMatch(/… lines 1-\d+ omitted …/);
    expect(ctx.body).toMatch(/… lines 4-\d+ omitted …/);
    expect(ctx.body).toContain('60| line 57');
  });

  it('expands from the start of the document when there is no focus or cursor', () => {
    const ctx = buildContext(makeDoc(lines(100)), [], 40, { frontmatter: true });
    expect(ctx.truncated).toBe(true);
    expect(ctx.body.startsWith('1| line 1')).toBe(true);
    expect(ctx.body).toContain('omitted');
    expect(ctx.estimatedTokens).toBeLessThanOrEqual(40);
  });

  it('emits omission markers at both ends when only a middle section is kept', () => {
    const ctx = buildContext(makeDoc(lines(100)), [{ startLine: 50, endLine: 50 }], 30, {
      frontmatter: true,
    });
    expect(ctx.truncated).toBe(true);
    expect(ctx.body).toContain('50| line 50');
    expect(ctx.body).toMatch(/^… lines 1-\d+ omitted …/);
    expect(ctx.body).toMatch(/… lines \d+-100 omitted …$/);
  });
});

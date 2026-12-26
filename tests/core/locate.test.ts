import { describe, expect, it } from 'vitest';
import { locate } from '../../src/core/locate';

describe('locate', () => {
  it('returns null for empty or whitespace-only text or empty doc', () => {
    expect(locate('', undefined, 'hello world')).toBeNull();
    expect(locate('   \n\t  ', undefined, 'hello world')).toBeNull();
    expect(locate('hello', undefined, '')).toBeNull();
    expect(locate('hello', { startLine: 1, endLine: 1 }, '')).toBeNull();
  });

  it('finds an exact match at the hinted lines with score 1', () => {
    const doc = [
      'First line of the note.',
      'Second line has the target phrase here.',
      'Third line closes the note.',
    ].join('\n');

    const res = locate('the target phrase', { startLine: 2, endLine: 2 }, doc);
    expect(res).not.toBeNull();
    expect(res!.score).toBe(1);
    expect(res!.range).toEqual({ startLine: 2, endLine: 2 });
    expect(doc.slice(res!.from, res!.to)).toBe('the target phrase');
  });

  it('clamps out-of-range hints and supports multi-line exact matches', () => {
    const doc = ['alpha', 'beta gamma', 'delta epsilon', 'zeta'].join('\n');
    const res = locate('beta gamma\ndelta epsilon', { startLine: -5, endLine: 99 }, doc);
    expect(res).not.toBeNull();
    expect(res!.score).toBe(1);
    expect(res!.range).toEqual({ startLine: 2, endLine: 3 });
    expect(doc.slice(res!.from, res!.to)).toBe('beta gamma\ndelta epsilon');
  });

  it('finds a moved passage when the hint points to old lines', () => {
    const doc = [
      'Line 1: unrelated introduction.',
      'Line 2: still unrelated.',
      'Line 3: another paragraph.',
      'Line 4: another paragraph.',
      'Line 5: another paragraph.',
      'Line 6: Quantum entanglement links separated particles instantaneously.',
    ].join('\n');

    const res = locate(
      'Quantum entanglement links separated particles',
      { startLine: 1, endLine: 2 },
      doc,
    );
    expect(res).not.toBeNull();
    expect(res!.score).toBe(1);
    expect(res!.range).toEqual({ startLine: 6, endLine: 6 });
    expect(doc.slice(res!.from, res!.to)).toBe('Quantum entanglement links separated particles');
  });

  it('picks the occurrence nearest to hint.startLine when text is duplicated', () => {
    const doc = [
      '1: padding',
      '2: Repeated key insight about gradients.',
      '3: middle',
      '4: middle',
      '5: middle',
      '6: middle',
      '7: middle',
      '8: Repeated key insight about gradients.',
      '9: end',
    ].join('\n');

    const nearTop = locate('Repeated key insight about gradients.', { startLine: 3, endLine: 3 }, doc);
    expect(nearTop).not.toBeNull();
    expect(nearTop!.range).toEqual({ startLine: 2, endLine: 2 });

    const nearBottom = locate('Repeated key insight about gradients.', { startLine: 7, endLine: 7 }, doc);
    expect(nearBottom).not.toBeNull();
    expect(nearBottom!.range).toEqual({ startLine: 8, endLine: 8 });

    const noHint = locate('Repeated key insight about gradients.', undefined, doc);
    expect(noHint).not.toBeNull();
    expect(noHint!.range).toEqual({ startLine: 2, endLine: 2 });
  });

  it('matches across Markdown syntax, smart quotes, dashes, case, and whitespace', () => {
    const doc = [
      '### **Section Title**',
      '',
      '> “Energy — like _momentum_ — is `conserved`” in ~~closed~~ systems.',
    ].join('\n');

    const headingRes = locate('section title', undefined, doc);
    expect(headingRes).not.toBeNull();
    expect(headingRes!.score).toBe(0.99);
    expect(headingRes!.range).toEqual({ startLine: 1, endLine: 1 });
    expect(doc.slice(headingRes!.from, headingRes!.to)).toBe('Section Title');

    const quoteRes = locate(
      '"energy - like momentum - is conserved" in closed systems.',
      undefined,
      doc,
    );
    expect(quoteRes).not.toBeNull();
    expect(quoteRes!.score).toBe(0.99);
    expect(quoteRes!.range).toEqual({ startLine: 3, endLine: 3 });
    expect(doc.slice(quoteRes!.from, quoteRes!.to)).toBe(
      '“Energy — like _momentum_ — is `conserved`” in ~~closed~~ systems.',
    );
  });

  it('preserves UTF-16 offsets when emojis or math appear before or inside the match', () => {
    const doc = 'Note 🚀 intro\nEquation ∑(α ∈ ℝ) holds for **all** cases 🧪 here.';
    const res = locate('holds for all cases 🧪 here.', undefined, doc);
    expect(res).not.toBeNull();
    expect(res!.range).toEqual({ startLine: 2, endLine: 2 });
    expect(doc.slice(res!.from, res!.to)).toBe('holds for **all** cases 🧪 here.');
  });

  it('relocates an edited passage via Dice token overlap (>= 0.6)', () => {
    const doc = [
      'Introduction to classical mechanics.',
      'The Lagrangian function summarizes the dynamics of a physical system clearly.',
      'Closing remarks on symmetry.',
    ].join('\n');

    // Two words edited/omitted out of 10+ tokens -> Dice well above 0.6
    const res = locate(
      'The Lagrangian function captures the dynamics of any physical system concisely.',
      { startLine: 2, endLine: 2 },
      doc,
    );
    expect(res).not.toBeNull();
    expect(res!.score).toBeGreaterThanOrEqual(0.6);
    expect(res!.score).toBeLessThan(1);
    expect(res!.range).toEqual({ startLine: 2, endLine: 2 });
    expect(doc.slice(res!.from, res!.to)).toBe(
      'The Lagrangian function summarizes the dynamics of a physical system clearly.',
    );
  });

  it('handles an edited passage inside a long single-line paragraph and breaks ties by hint', () => {
    const doc = [
      'Alpha line with gradient descent updates weights iteratively to minimize loss function.',
      'Filler line two.',
      'Filler line three.',
      'Long paragraph starts with unrelated context and then says gradient descent updates parameters iteratively to minimize loss function before trailing off with more unrelated prose about optimization benchmarks and datasets.',
    ].join('\n');

    const res = locate(
      'gradient descent updates model parameters iteratively to minimize loss function',
      { startLine: 4, endLine: 4 },
      doc,
    );
    expect(res).not.toBeNull();
    expect(res!.score).toBeGreaterThanOrEqual(0.6);
    expect(res!.range).toEqual({ startLine: 4, endLine: 4 });
    expect(doc.slice(res!.from, res!.to)).toContain('gradient descent');
  });

  it('uses multiset overlap so repeated tokens do not inflate Dice scores', () => {
    const doc = 'alpha beta gamma delta epsilon zeta eta theta';
    // Query repeats "alpha" 8 times: multiset intersection with doc's single "alpha" is 1,
    // so Dice = 2*1 / (8+8) = 0.125 < 0.6 (whereas set overlap would be higher).
    const res = locate('alpha alpha alpha alpha alpha alpha alpha alpha', undefined, doc);
    expect(res).toBeNull();
  });

  it('returns null when a passage has been deleted or overlap is below 0.6', () => {
    const doc = [
      'Differential equations describe continuous change over time.',
      'Boundary conditions determine the unique particular solution.',
    ].join('\n');

    expect(
      locate('Photosynthesis converts solar photons into chemical energy in chloroplasts.', undefined, doc),
    ).toBeNull();
  });

  it('matches NFC and NFD text in both directions with original offsets including combining marks', () => {
    const nfdDoc = 'Intro line.\nUn cafe\u0301 noir et un re\u0301sume\u0301.\nOutro line.';
    const nfcDoc = 'Intro line.\nUn café noir et un résumé.\nOutro line.';

    // Hinted match: NFC query in NFD doc.
    const h1 = locate('café noir et un résumé', { startLine: 2, endLine: 2 }, nfdDoc);
    expect(h1).not.toBeNull();
    expect(h1!.score).toBe(1);
    expect(h1!.range).toEqual({ startLine: 2, endLine: 2 });
    expect(nfdDoc.slice(h1!.from, h1!.to)).toBe('cafe\u0301 noir et un re\u0301sume\u0301');

    // Hinted match: NFD query in NFC doc.
    const h2 = locate('cafe\u0301 noir et un re\u0301sume\u0301', { startLine: 2, endLine: 2 }, nfcDoc);
    expect(h2).not.toBeNull();
    expect(h2!.score).toBe(1);
    expect(h2!.range).toEqual({ startLine: 2, endLine: 2 });
    expect(nfcDoc.slice(h2!.from, h2!.to)).toBe('café noir et un résumé');

    // Unhinted normalized search in both directions.
    const u1 = locate('résumé', undefined, nfdDoc);
    expect(u1).not.toBeNull();
    expect(u1!.range).toEqual({ startLine: 2, endLine: 2 });
    expect(nfdDoc.slice(u1!.from, u1!.to)).toBe('re\u0301sume\u0301');

    const u2 = locate('re\u0301sume\u0301', undefined, nfcDoc);
    expect(u2).not.toBeNull();
    expect(u2!.range).toEqual({ startLine: 2, endLine: 2 });
    expect(nfcDoc.slice(u2!.from, u2!.to)).toBe('résumé');
  });

  it('keeps combining marks inside fuzzy-match tokens and trailing offsets', () => {
    // Non-composing mark inside a word must not split it into two tokens.
    const doc = [
      'Header line.',
      'This long paragraph introduces ab\u0301c def\u0301g hij\u0301k klm\u0301n opq\u0301r clearly with extra unrelated words trailing after it so only a sub-window matches the query.',
    ].join('\n');

    const res = locate('ab\u0301c def\u0301g hij\u0301k klm\u0301n changed', { startLine: 2, endLine: 2 }, doc);
    expect(res).not.toBeNull();
    expect(res!.range).toEqual({ startLine: 2, endLine: 2 });
    expect(doc.slice(res!.from, res!.to)).toBe('ab\u0301c def\u0301g hij\u0301k klm\u0301n');

    // Decomposed accented words match NFC query tokens during Dice relocation.
    const nfdFuzzyDoc = 'The re\u0301sume\u0301 of the cafe\u0301 explains every e\u0301tape clearly for readers.';
    const fuzzy = locate('The résumé of the café describes every étape clearly for readers.', undefined, nfdFuzzyDoc);
    expect(fuzzy).not.toBeNull();
    expect(fuzzy!.score).toBeGreaterThanOrEqual(0.6);
    expect(nfdFuzzyDoc.slice(fuzzy!.from, fuzzy!.to)).toBe(nfdFuzzyDoc);

    // Non-composing mark must not split a word into two tokens that falsely match split words.
    const splitCheck = locate('ab c de f g h i j k', undefined, 'ab\u0301c de\u0301f gh\u0301i');
    expect(splitCheck).toBeNull();
  });
});

import { describe, expect, it } from 'vitest';
import { asksToFind, takeFind, withoutFind } from '../../src/core/find';

describe('takeFind', () => {
  it('takes the last line out of an answer', () => {
    expect(takeFind('The note does not say it.\n\n[find: DTFT convergence proof]')).toEqual({ text: 'The note does not say it.', find: 'DTFT convergence proof' });
    expect(takeFind('No.\n**[find: "Parseval" theorem]**.\n')).toEqual({ text: 'No.', find: 'Parseval theorem' });
    expect(takeFind('[find: ROC of the z-transform]')).toEqual({ text: '', find: 'ROC of the z-transform' });
  });

  it('leaves everything else alone', () => {
    for (const text of ['Use [find: x y] to search.', 'arr[find]', 'See [L4].', '[find: ]', 'a[find: this one]']) expect(takeFind(text)).toEqual({ text });
  });
});

it('hides a proposal that is still coming in', () => {
  expect(withoutFind('Done.\n\n[fin')).toBe('Done.\n');
  expect(withoutFind('Done.\n\n[find: conv')).toBe('Done.\n');
  expect(withoutFind('Done.\n\n[find: convolution]')).toBe('Done.');
  expect(withoutFind('Done [L4')).toBe('Done [L4');
});

it('knows when the user has asked for a search', () => {
  for (const q of ['find me a good link about this', 'Can you add some sources on the ROC?', 'search the web for a proof', 'look up a paper on this', 'search for examples']) expect(asksToFind(q)).toBe(true);
  for (const q of ['Find the mistake in line 4', 'What does this link mean?', 'Explain the source coding theorem', 'How do I find the poles?']) expect(asksToFind(q)).toBe(false);
});

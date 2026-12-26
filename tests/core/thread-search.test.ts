import { describe, expect, it } from 'vitest';
import type * as C from '../../src/contracts';
import { findThread } from '../../src/core/thread-search';

const msg = (role: 'user' | 'assistant', text: string, note?: string): C.ChatMessage => ({
  id: 'm1',
  role,
  text,
  createdAt: 1,
  ...(note !== undefined && {
    annotations: [{ id: 'a1', createdAt: 1, text: 'hi', prefix: '', suffix: '', start: 0, note }],
  }),
});

describe('findThread', () => {
  it('returns empty string when all words are in the title', () => {
    const thread = {
      title: 'Fourier Series Convergence',
      messages: [msg('user', 'Explain fourier convergence please.')],
    };
    expect(findThread(thread, 'CONVERGENCE fourier')).toBe('');
  });

  it('returns empty string for a blank query', () => {
    expect(findThread({ title: 'Anything' }, '   \t  ')).toBe('');
  });

  it('finds a match in a user question', () => {
    const thread = {
      title: 'Lecture 4',
      messages: [
        msg('user', 'Why does Parseval identity hold here?'),
        msg('assistant', 'Because the basis is orthonormal.'),
      ],
    };
    expect(findThread(thread, 'parseval HOLD')).toBe('Why does Parseval identity hold here?');
  });

  it('finds a match in an assistant answer', () => {
    const thread = {
      title: 'Lecture 4',
      messages: [
        msg('user', 'Why?'),
        msg('assistant', 'Because the basis is orthonormal.'),
      ],
    };
    expect(findThread(thread, 'BASIS orthonormal')).toBe('Because the basis is orthonormal.');
  });

  it('finds a match in a highlight note', () => {
    const thread = {
      title: 'Lecture 4',
      messages: [
        msg('assistant', 'An answer without the keyword.', 'Ask the professor about eigenvalues'),
      ],
    };
    expect(findThread(thread, 'professor EIGENVALUES')).toBe('Ask the professor about eigenvalues');
  });

  it('ignores annotations without a note', () => {
    const message: C.ChatMessage = {
      id: 'm1',
      role: 'assistant',
      text: 'Plain answer',
      createdAt: 1,
      annotations: [{ id: 'a1', createdAt: 1, text: 'secret', prefix: '', suffix: '', start: 0 }],
    };
    expect(findThread({ title: 'Title', messages: [message] }, 'secret')).toBeNull();
  });

  it('requires every word in the same title, message, or note', () => {
    const thread = {
      title: 'Alpha',
      messages: [
        msg('user', 'Beta', 'Gamma'),
        msg('assistant', 'Delta'),
      ],
    };
    expect(findThread(thread, 'alpha beta')).toBeNull();
    expect(findThread(thread, 'beta gamma')).toBeNull();
    expect(findThread(thread, 'beta delta')).toBeNull();
  });

  it('returns null when nothing matches', () => {
    const thread = {
      title: 'Laplace Transform',
      messages: [msg('user', 'How is the ROC defined?')],
    };
    expect(findThread(thread, 'fourier')).toBeNull();
  });

  it('handles a thread without messages', () => {
    expect(findThread({ title: 'ROC notes' }, 'roc')).toBe('');
    expect(findThread({ title: 'ROC notes' }, 'fourier')).toBeNull();
  });

  it('prefers the message text over its note and earlier messages over later ones', () => {
    const thread = {
      title: 'Notes',
      messages: [
        msg('user', 'first match here', 'note match here'),
        msg('assistant', 'second match here'),
      ],
    };
    expect(findThread(thread, 'match')).toBe('first match here');
  });

  it('adds ellipses at both ends and starts on a whole word in the middle', () => {
    // 8 five-char words = 40 chars; 'needle' starts at 40, at = 16 ('d' in 'dddd'), next space is 19 -> from = 20.
    const prefix = 'aaaa bbbb cccc dddd eeee ffff gggg hhhh ';
    const body = `${prefix}needle ${'x'.repeat(120)}`;
    const thread = { title: 'Notes', messages: [msg('assistant', body)] };
    // 'eeee ffff gggg hhhh needle ' is 27 chars, leaving 93 'x' chars in the 120-char snippet.
    expect(findThread(thread, 'needle')).toBe(`…eeee ffff gggg hhhh needle ${'x'.repeat(93)}…`);
  });

  it('adds only a trailing ellipsis when the match is near the start', () => {
    const body = `start ${'y'.repeat(140)}`;
    const thread = { title: 'Notes', messages: [msg('user', body)] };
    expect(findThread(thread, 'start')).toBe(`start ${'y'.repeat(114)}…`);
  });

  it('adds only a leading ellipsis when the match is near the end', () => {
    const body = `${'p'.repeat(100)} aaaa bbbb cccc dddd eeee ffff gggg hhhh iiii jjjj finish`;
    // line.length = 157; 'finish' at 151; at = 127 ('f' in 'ffff' at 126..129), next space = 130 -> from = 131.
    const thread = { title: 'Notes', messages: [msg('assistant', body)] };
    expect(findThread(thread, 'finish')).toBe('…gggg hhhh iiii jjjj finish');
  });

  it('collapses whitespace and trims newlines in snippets', () => {
    const thread = {
      title: 'Notes',
      messages: [msg('assistant', '  first\n\tsecond   needle\n  third  ')],
    };
    expect(findThread(thread, 'needle')).toBe('first second needle third');
  });
});

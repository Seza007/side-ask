import { describe, expect, it } from 'vitest';
import type * as C from '../../src/contracts';
import { impliedQuestion } from '../../src/core/prompt';

const quote = (id: string): C.QuoteRef => ({ id, docPath: 'a.md', text: `quote ${id}` });
const excerpt = (id: string): C.ExcerptRef => ({ id, messageId: 'm1', text: `excerpt ${id}` });
const skill = (id: string, name: string): C.SkillRef => ({ id, name });

const draft = (overrides: Partial<Omit<C.Draft, 'text'>> = {}): Omit<C.Draft, 'text'> => ({
  quotes: [],
  excerpts: [],
  skills: [],
  attachments: [],
  ...overrides,
});

describe('impliedQuestion', () => {
  it('returns null when there are no excerpts, quotes, or note', () => {
    expect(impliedQuestion(draft(), [], false)).toBeNull();
    expect(impliedQuestion(draft({ skills: [skill('built-in/quiz', 'Quiz me')] }), [], false)).toBeNull();
  });

  it('returns null when only a note is open and no new skills are chosen', () => {
    expect(impliedQuestion(draft(), [], true)).toBeNull();
    const reused = skill('built-in/quiz', 'Quiz me');
    expect(impliedQuestion(draft({ skills: [reused] }), [reused], true)).toBeNull();
  });

  it('asks to explain one or several quoted passages', () => {
    expect(impliedQuestion(draft({ quotes: [quote('q1')] }), [], false)).toBe('Explain the quoted passage.');
    expect(impliedQuestion(draft({ quotes: [quote('q1'), quote('q2')] }), [], true)).toBe('Explain the quoted passages.');
  });

  it('asks to explain one or several answer passages further and prefers them over quotes', () => {
    expect(impliedQuestion(draft({ excerpts: [excerpt('e1')], quotes: [quote('q1')] }), [], true)).toBe(
      'Explain this passage of your answer further.',
    );
    expect(impliedQuestion(draft({ excerpts: [excerpt('e1'), excerpt('e2')] }), [], false)).toBe(
      'Explain these passages of your answer further.',
    );
  });

  it('uses one newly chosen skill on excerpts, quotes, or the note', () => {
    const quiz = skill('built-in/quiz', 'Quiz me');
    expect(impliedQuestion(draft({ skills: [quiz] }), [], true)).toBe('Use the skill “Quiz me” on this note.');
    expect(impliedQuestion(draft({ quotes: [quote('q1')], skills: [quiz] }), [], false)).toBe(
      'Use the skill “Quiz me” on the quoted passage.',
    );
    expect(impliedQuestion(draft({ excerpts: [excerpt('e1'), excerpt('e2')], skills: [quiz] }), [], false)).toBe(
      'Use the skill “Quiz me” on these passages of your answer.',
    );
  });

  it('formats two or more newly chosen skills with commas and and', () => {
    const a = skill('s/a', 'Alpha');
    const b = skill('s/b', 'Beta');
    const c = skill('s/c', 'Gamma');
    expect(impliedQuestion(draft({ quotes: [quote('q1'), quote('q2')], skills: [a, b] }), [], false)).toBe(
      'Use the skills “Alpha” and “Beta” on the quoted passages.',
    );
    expect(impliedQuestion(draft({ excerpts: [excerpt('e1')], skills: [a, b, c] }), [], true)).toBe(
      'Use the skills “Alpha”, “Beta” and “Gamma” on this passage of your answer.',
    );
  });

  it('ignores skills already used in the previous question by id', () => {
    const old = skill('built-in/quiz', 'Quiz me');
    const renamedOld = skill('built-in/quiz', 'Quiz me renamed');
    const fresh = skill('vault/derive', 'Derive it');
    expect(impliedQuestion(draft({ quotes: [quote('q1')], skills: [renamedOld] }), [old], false)).toBe(
      'Explain the quoted passage.',
    );
    expect(impliedQuestion(draft({ skills: [old, fresh] }), [old], true)).toBe(
      'Use the skill “Derive it” on this note.',
    );
  });
});

describe('attachments', () => {
  const picture: C.AttachmentRef = { id: 'p', name: 'a.png', mime: 'image/png', kind: 'image' };

  it('can be asked about alone, with a quote, and with a skill', () => {
    expect(impliedQuestion(draft({ attachments: [picture] }), [], true)).toBe('Explain this picture.');
    expect(impliedQuestion(draft({ attachments: [picture], quotes: [quote('q')] }), [], true)).toBe('Explain the quoted passage and this picture.');
    expect(impliedQuestion(draft({ attachments: [picture, picture], skills: [skill('s', 'Quiz me')] }), [], false)).toBe('Use the skill “Quiz me” on these pictures.');
  });
});

import { describe, expect, it } from 'vitest';
import { MAX_SKILL_CHARS } from '../../src/contracts';
import { capSkill, parseSkillFile, skillKey } from '../../src/core/skill-file';

/** Stands in for Obsidian's YAML reader: one `key: value` per line, and an error for what YAML refuses. */
const yaml = (text: string): unknown => Object.fromEntries(text.split('\n').map((line) => {
  const [, key, value] = /^([\w-]+): (.*)$/.exec(line) ?? [];
  if (!key || value === undefined || value.includes(': ')) throw new Error('bad mapping');
  return [key, value === 'true' ? true : value === 'false' ? false : value];
}));
const refuse = (): never => { throw new Error('bad YAML'); };

describe('parseSkillFile', () => {
  it('reads the name, the description and the instructions', () => {
    expect(parseSkillFile('---\nname: quiz-me\ndescription: Asks   questions\n---\n\n# Quiz\nAsk.\n', 'folder', yaml))
      .toEqual({ name: 'quiz-me', description: 'Asks questions', body: '# Quiz\nAsk.' });
    expect(parseSkillFile('\uFEFF---\r\nname: win\r\n---\r\nBody\r\n', 'folder', (text) => yaml(text.replace(/\r/g, '')))).toMatchObject({ name: 'win', body: 'Body' });
  });

  it('takes the name of the folder or note if there is none', () => {
    expect(parseSkillFile('Just do it.', 'My skill', refuse)).toEqual({ name: 'My skill', description: '', body: 'Just do it.' });
    expect(parseSkillFile('---\n---\nBody', 'My skill', refuse)).toMatchObject({ name: 'My skill', body: 'Body' });
    expect(parseSkillFile('---\nname: 3\n---\nBody', 'x', () => ({ name: { odd: true } }))).toMatchObject({ name: 'x' });
  });

  it('accepts front matter that YAML refuses', () => {
    const text = [
      '---', 'name: "deep-teacher"', '# a comment', 'description: >-', '  Use when: asked', '  to teach', 'metadata:', '  author: me', 'version: 1', '---', 'Teach.',
    ].join('\n');
    expect(parseSkillFile(text, 'x', yaml)).toEqual({ name: 'deep-teacher', description: 'Use when: asked to teach', body: 'Teach.' });
    expect(parseSkillFile('---\ndescription: Use it: always\n---\nTeach.', 'x', yaml)).toMatchObject({ name: 'x', description: 'Use it: always' });
  });

  it('leaves out what has no instructions or is not for people', () => {
    expect(parseSkillFile('---\nname: a\n---\n  \n', 'x', yaml)).toBeNull();
    expect(parseSkillFile('', 'x', yaml)).toBeNull();
    expect(parseSkillFile('---\nname: a\nuser-invocable: false\n---\nBody', 'x', yaml)).toBeNull();
    expect(parseSkillFile('---\nname: a\nuser-invocable: true\n---\nBody', 'x', yaml)).not.toBeNull();
  });

  it('does not take a rule in the text for front matter', () => {
    expect(parseSkillFile('Intro\n---\nname: no\n---\n', 'x', yaml)).toMatchObject({ name: 'x', body: 'Intro\n---\nname: no\n---' });
  });
});

describe('skillKey and capSkill', () => {
  it('gives the same key to spellings of one name', () => {
    expect(skillKey('Quiz me')).toBe('quiz-me');
    expect(skillKey('  quiz_me! ')).toBe('quiz-me');
    expect(skillKey('学习')).toBe('学习');
    expect(skillKey('!!')).toBe('skill');
  });

  it('cuts a long skill after a whole line and says so', () => {
    expect(capSkill('short')).toBe('short');
    const cut = capSkill('a line of text\n'.repeat(10_000));
    expect(cut.length).toBeLessThan(MAX_SKILL_CHARS + 100);
    expect(cut).toMatch(/a line of text\n\n\[the rest of this skill was left out/);
    expect(capSkill('x'.repeat(MAX_SKILL_CHARS + 1)).startsWith('x'.repeat(MAX_SKILL_CHARS))).toBe(true);
  });
});

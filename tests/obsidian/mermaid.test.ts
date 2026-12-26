import { describe, expect, it, vi } from 'vitest';

/** Stands in for Obsidian's parser: brackets inside a label need quotes, and nothing may point at nothing. */
const parse = vi.fn(async (text: string) => {
  if (/\[[^"\]]*\(/.test(text) || text.includes('--> -->')) throw new Error('Parse error on line 2');
  return true;
});
vi.mock('obsidian', async (original) => ({ ...await original<object>(), loadMermaid: async () => ({ parse }) }));

const { drawable, withDrawable } = await import('../../src/obsidian/mermaid');
const { askForDiagram, lookOf, takeOutDiagrams } = await import('../../src/ui/diagram');
const { fences } = await import('../../src/core/diagram');

describe('drawable', () => {
  it('repairs only what cannot be drawn, and says why the rest cannot', async () => {
    expect(await drawable('flowchart TD\n  A[x] --> B')).toEqual({ source: 'flowchart TD\n  A[x] --> B' });
    expect(await drawable('flowchart TD\n  A[x (y)] --> B')).toEqual({ source: 'flowchart TD\n  A["x (y)"] --> B' });
    expect(await drawable('flowchart TD\n  A --> --> B')).toEqual({ problem: 'Parse error on line 2' });
  });

  it('asks the parser once for the same source', async () => {
    await drawable('flowchart TD\n  same');
    const { length } = parse.mock.calls;
    await drawable('flowchart TD\n  same');
    expect(parse.mock.calls).toHaveLength(length);
  });
});

it('withDrawable changes diagrams only, and keeps those it cannot repair', async () => {
  const bad = '```mermaid\nflowchart TD\n  A --> --> B\n```';
  const md = `Text [x (y)]\n\n- a\n  \`\`\`mermaid\n  flowchart TD\n    A[x (y)]\n  \`\`\`\n\n${bad}\n\n\`\`\`js\nA[x (y)]\n\`\`\``;
  expect(await withDrawable(md)).toBe(md.replace('    A[x (y)]', '    A["x (y)"]'));
});

describe('takeOutDiagrams', () => {
  const first = 'Text\n\n```mermaid\nflowchart TD\n  A --> B';

  it('keeps the last drawing while the next line is written', async () => {
    const shown: string[] = [];
    const at = async (more: string) => (await takeOutDiagrams(first + more, 'abcdefgh', shown)).drawings[0]!.result;
    expect(await at('')).toBeNull();                                 // only the type is complete
    expect(await at('\n  B')).toEqual({ source: 'flowchart TD\n  A --> B' });
    expect(await at('\n  B --> --> C\n  C')).toEqual({ source: 'flowchart TD\n  A --> B' });
    expect(await at('\n  B --> C\n```')).toEqual({ source: 'flowchart TD\n  A --> B\n  B --> C' });
  });

  it('looks the same until a line is complete', async () => {
    const shown: string[] = [];
    const look = async (more: string) => lookOf(await takeOutDiagrams(first + more, 'abcdefgh', shown));
    const one = await look('\n  B');
    expect(await look('\n  B --> C')).toBe(one);
    expect(await look('\n  B --> C\n')).not.toBe(one);
  });

  it('puts a mark in place of each diagram', async () => {
    const { markdown } = await takeOutDiagrams('> ```mermaid\n> flowchart TD\n>   A\n> ```\n\nEnd', 'abcdefgh');
    expect(markdown).toBe('> ```text\n> SIDEASKDRAWINGabcdefghN0END\n> ```\n\nEnd');
  });
});

describe('askForDiagram', () => {
  const [block] = fences('```\nA ---> B\n```');

  it('tells the model what was wrong with its first try', async () => {
    const asked: string[] = [];
    const answers = ['```mermaid\nflowchart TD\n  A --> --> B\n```', '```mermaid\nflowchart TD\n  A --> B\n```'];
    expect(await askForDiagram(async ({ user }) => {
      asked.push(user);
      return answers.shift()!;
    }, block!, 'around', undefined)).toBe('flowchart TD\n  A --> B');
    expect(asked[0]).not.toContain('<problem>');
    expect(asked[1]).toContain('Parse error on line 2');
  });

  it('gives up after two tries, or without a diagram', async () => {
    const ask = vi.fn(async () => '```mermaid\nflowchart TD\n  A --> --> B\n```');
    await expect(askForDiagram(ask, block!, '', undefined)).rejects.toThrow('did not return a diagram');
    expect(ask).toHaveBeenCalledTimes(2);
    await expect(askForDiagram(async () => 'No.', block!, '', undefined)).rejects.toThrow('did not return a diagram');
  });
});

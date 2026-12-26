import { describe, expect, it } from 'vitest';
import type * as C from '../../src/contracts';
import { PanelMemory } from '../../src/ui/panel-memory';

const thread = (id: string, docPath: string): C.Thread => ({ id, docPath, title: id, createdAt: 0, updatedAt: 0, messages: [] });
const win = (): Window => ({}) as Window;

describe('PanelMemory', () => {
  const threads = new Map(['a1', 'a2', 'b1'].map((id) => [id, thread(id, `${id[0]}.md`)]));
  const setup = () => new PanelMemory((id) => threads.get(id) ?? null);

  it('gives the thread that was shown last for a note, also after another note', () => {
    const memory = setup();
    const main = win();
    for (const id of ['a2', 'a1', 'b1']) memory.show(main, id);
    expect(memory.last(main, 'a.md')?.id).toBe('a1');
    expect(memory.last(main, 'b.md')?.id).toBe('b1');
    memory.show(main, 'a2');
    expect(memory.last(main, 'a.md')?.id).toBe('a2');
  });

  it('keeps windows apart', () => {
    const memory = setup();
    const [main, popout] = [win(), win()];
    memory.show(main, 'a1');
    expect(memory.last(popout, 'a.md')).toBeNull();
    memory.show(popout, 'a2');
    expect(memory.last(main, 'a.md')?.id).toBe('a1');
  });

  it('finds a thread under the new name of its note, and forgets a deleted one', () => {
    const memory = setup();
    const main = win();
    memory.show(main, 'a1');
    memory.show(main, 'a2');
    threads.get('a2')!.docPath = 'renamed.md';
    expect(memory.last(main, 'a.md')?.id).toBe('a1');
    expect(memory.last(main, 'renamed.md')?.id).toBe('a2');
    threads.delete('a1');
    expect(memory.last(main, 'a.md')).toBeNull();
  });
});

import type { DataAdapter } from 'obsidian';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as C from '../../src/contracts';
import { ThreadStore } from '../../src/store/threads';

const BASE = 'x/threads';

/** Fails for the paths in `busy`, by operation. */
function disk() {
  const files = new Map<string, string>();
  const busy = { read: (_: string) => false, write: (_: string) => false, remove: (_: string) => false };
  const adapter = {
    exists: async (path: string) => files.has(path) || path === BASE,
    mkdir: async () => {},
    read: async (path: string) => {
      if (busy.read(path)) throw new Error('EBUSY');
      return files.get(path)!;
    },
    write: async (path: string, data: string) => {
      if (busy.write(path)) throw new Error('ENOSPC');
      files.set(path, data);
    },
    remove: async (path: string) => {
      if (busy.remove(path)) throw new Error('EPERM');
      files.delete(path);
    },
    rename: async (from: string, to: string) => {
      files.set(to, files.get(from)!);
      files.delete(from);
    },
    list: async () => ({ files: [...files.keys()], folders: [] }),
  };
  return { files, busy, adapter: adapter as unknown as DataAdapter };
}

const thread = (id: string, docPath: string, messages: C.ChatMessage[] = []): C.Thread =>
  ({ id, docPath, title: id, createdAt: 1, updatedAt: 2, messages });

async function filled(...threads: C.Thread[]) {
  const all = disk();
  const store = new ThreadStore(all.adapter, BASE);
  await Promise.all([...threads.map((t) => store.save(t)), store.flush()]);
  const fileOf = (docPath: string): string => [...all.files].find(([, data]) => data.includes(`"docPath": "${docPath}"`) && !data.includes('"version"'))![0];
  return { ...all, store, fileOf };
}

const ids = (list: C.ThreadSummary[]): string[] => list.map(({ id }) => id).sort();
const nothing = (): boolean => false;

beforeEach(() => void vi.spyOn(console, 'error').mockImplementation(() => {}));
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('a file that cannot be read for a moment', () => {
  it('stays where it is, and nothing is saved over it', async () => {
    const { store, files, busy, fileOf } = await filled(thread('old', 'a.md'));
    const path = fileOf('a.md');
    const before = files.get(path);
    busy.read = (p) => p === path;
    await expect(store.get('a.md', 'old')).rejects.toThrow('EBUSY');
    const saved = store.save(thread('new', 'a.md'));
    await Promise.all([expect(saved).rejects.toThrow('EBUSY'), expect(store.flush()).rejects.toThrow('EBUSY')]);
    expect(files.get(path)).toBe(before);
    expect([...files.keys()].filter((p) => p.includes('.corrupt-'))).toEqual([]);

    busy.read = nothing;
    expect((await store.get('a.md', 'old'))?.id).toBe('old');
  });

  it('is not missing for good in an index that is built meanwhile', async () => {
    const { store, files, busy, fileOf } = await filled(thread('a', 'a.md'), thread('b', 'b.md'));
    const path = fileOf('b.md');
    files.delete(`${BASE}/index.json`);
    busy.read = (p) => p === path;
    expect(ids(await store.everywhere())).toEqual(['a']);
    await Promise.all([store.save(thread('a2', 'a.md')), store.flush()]);
    expect(files.has(`${BASE}/index.json`)).toBe(false);

    busy.read = nothing;
    expect(ids(await store.everywhere())).toEqual(['a', 'a2', 'b']);
  });
});

describe('an index that cannot be written', () => {
  it('does not hide what is saved', async () => {
    const { store, busy } = await filled(thread('a', 'a.md'));
    busy.write = (path) => path.endsWith('index.json');
    await Promise.all([store.save(thread('b', 'a.md')), store.flush()]);
    busy.write = nothing;
    expect(ids(await store.list('a.md'))).toEqual(['a', 'b']);
  });
});

describe('a renamed folder', () => {
  it('moves the other notes when one fails, and says so', async () => {
    const { store, busy, fileOf } = await filled(thread('a', 'old/a.md'), thread('b', 'old/b.md'));
    const path = fileOf('old/a.md');
    busy.remove = (p) => p === path;
    await expect(store.renameDoc('old', 'new')).rejects.toThrow('EPERM');
    expect(ids(await store.list('new/a.md'))).toEqual(['a']);
    expect(ids(await store.list('new/b.md'))).toEqual(['b']);
    expect(await store.list('old/b.md')).toEqual([]);
  });
});

describe('a renamed note that is quoted in the threads of another one', () => {
  const quoting = (): C.Thread => thread('q', 'other.md', [{
    id: 'm', role: 'user', text: 'Why?', createdAt: 1,
    quotes: [{ id: 'x', docPath: 'a.md', text: 'x' }, { id: 'y', docPath: 'c.md', text: 'y' }],
    sources: [{ id: 's', kind: 'note', ref: 'a.md', title: 'A' }, { id: 'l', kind: 'link', ref: 'a.md', title: 'L' }],
  } as unknown as C.ChatMessage]);

  it('is quoted under its last name, at once and on the disk', async () => {
    vi.useFakeTimers();
    const { store, files, fileOf } = await filled(quoting());
    const path = fileOf('other.md');
    await store.renameDoc('a.md', 'b.md');
    await store.renameDoc('b.md', 'z.md');
    expect((await store.get('other.md', 'q'))!.messages[0]!.quotes!.map(({ docPath }) => docPath)).toEqual(['z.md', 'c.md']);
    expect(files.get(path)).toContain('"a.md"');

    await vi.advanceTimersByTimeAsync(1100);
    const [stored] = JSON.parse(files.get(path)!).threads as C.Thread[];
    expect(stored!.messages[0]!.quotes!.map(({ docPath }) => docPath)).toEqual(['z.md', 'c.md']);
    expect(stored!.messages[0]!.sources!.map(({ ref }) => ref)).toEqual(['z.md', 'a.md']);
    expect(stored!.updatedAt).toBe(2);
    expect(stored!.docPath).toBe('other.md');
  });

  it('is written in every file that can be read, and in the others a little later', async () => {
    vi.useFakeTimers();
    const { store, files, busy, fileOf } = await filled(quoting(), { ...quoting(), id: 'q2', docPath: 'second.md' });
    const [path, other] = [fileOf('other.md'), fileOf('second.md')];
    busy.read = (p) => p === path;
    await store.renameDoc('a.md', 'b.md');
    await vi.advanceTimersByTimeAsync(1100);
    expect(files.get(other)).toContain('"b.md"');
    busy.read = nothing;
    await vi.advanceTimersByTimeAsync(1100);
    expect(files.get(path)).toContain('"b.md"');
  });

  it('is written before Obsidian closes', async () => {
    const { store, files, fileOf } = await filled(quoting());
    const path = fileOf('other.md');
    await store.renameDoc('a.md', 'b.md');
    await store.flush();
    expect(files.get(path)).toContain('"b.md"');
  });
});

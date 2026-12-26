import type { DataAdapter, DataWriteOptions, ListedFiles, Stat } from 'obsidian';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ChatController } from '../../src/chat/controller';
import type { ControllerDeps } from '../../src/chat/controller';
import type * as C from '../../src/contracts';
import { ThreadStore } from '../../src/store/threads';

class FakeDataAdapter implements DataAdapter {
  readonly files = new Map<string, string>();
  readonly dirs = new Set<string>();

  getName(): string { return 'fake'; }
  getBasePath(): string { return '/vault'; }
  async exists(path: string): Promise<boolean> { return this.files.has(path) || this.dirs.has(path); }
  async read(path: string): Promise<string> {
    const val = this.files.get(path);
    if (val === undefined) throw new Error(`ENOENT: ${path}`);
    return val;
  }
  async readBinary(): Promise<ArrayBuffer> { throw new Error('unused'); }
  async write(path: string, data: string, _options?: DataWriteOptions): Promise<void> { this.files.set(path, data); }
  async writeBinary(): Promise<void> { throw new Error('unused'); }
  async append(): Promise<void> { throw new Error('unused'); }
  async appendBinary(): Promise<void> { throw new Error('unused'); }
  getResourcePath(path: string): string { return path; }
  async copy(): Promise<void> { throw new Error('unused'); }
  async process(): Promise<string> { throw new Error('unused'); }
  async mkdir(path: string): Promise<void> { this.dirs.add(path); }
  async list(path: string): Promise<ListedFiles> {
    const prefix = path.endsWith('/') ? path : `${path}/`;
    const files: string[] = [];
    for (const key of this.files.keys()) {
      if (key.startsWith(prefix) && !key.slice(prefix.length).includes('/')) files.push(key);
    }
    return { files, folders: [] };
  }
  async stat(path: string): Promise<Stat | null> {
    if (this.files.has(path)) return { type: 'file', ctime: 0, mtime: 0, size: this.files.get(path)!.length };
    if (this.dirs.has(path)) return { type: 'folder', ctime: 0, mtime: 0, size: 0 };
    return null;
  }
  async remove(path: string): Promise<void> { this.files.delete(path); }
  async rmdir(): Promise<void> { throw new Error('unused'); }
  async rename(oldPath: string, newPath: string): Promise<void> {
    const content = this.files.get(oldPath);
    if (content === undefined) throw new Error(`ENOENT: ${oldPath}`);
    this.files.delete(oldPath);
    this.files.set(newPath, content);
  }
  async trashLocal(): Promise<void> {}
  async trashSystem(): Promise<boolean> { return true; }
}

const makeThread = (overrides?: Partial<C.Thread>): C.Thread => ({
  id: 't1',
  docPath: 'a.md',
  title: 'Thread 1',
  createdAt: 1000,
  updatedAt: 2000,
  messages: [{ id: 'm1', role: 'user', text: 'Hi', createdAt: 1000 }],
  ...overrides,
});

const BASE = '.obsidian/plugins/side-ask/threads';

afterEach(() => {
  vi.useRealTimers();
});

describe('ThreadStore.everywhere', () => {
  it('returns an empty list when nothing is stored or pending', async () => {
    const store = new ThreadStore(new FakeDataAdapter(), BASE);
    expect(await store.everywhere()).toEqual([]);
  });

  it('returns summaries across notes from disk and pending saves, with pending winning', async () => {
    vi.useFakeTimers();
    const adapter = new FakeDataAdapter();
    const store = new ThreadStore(adapter, BASE);

    const diskA = makeThread({ id: 't1', docPath: 'a.md', title: 'disk v1', updatedAt: 10 });
    const diskB = makeThread({ id: 't2', docPath: 'b.md', title: 'disk b', updatedAt: 20, tab: 5 });
    const general = makeThread({ id: 'g1', docPath: '', title: 'general', updatedAt: 30 });
    await Promise.all([store.save(diskA), store.save(diskB), store.save(general), store.flush()]);

    const pendingUpdate = makeThread({
      id: 't1',
      docPath: 'a.md',
      title: 'pending v2',
      updatedAt: 40,
      tab: 9,
      messages: [
        { id: 'm1', role: 'user', text: 'Hi', createdAt: 1000 },
        { id: 'm2', role: 'assistant', text: 'Hello', createdAt: 1500, outcome: 'complete' },
      ],
    });
    const pendingNew = makeThread({ id: 't3', docPath: 'c.md', title: 'unsaved', updatedAt: 50 });
    const p1 = store.save(pendingUpdate);
    const p2 = store.save(pendingNew);

    const all = await store.everywhere();
    const byId = new Map(all.map((s) => [s.id, s]));
    expect(all).toHaveLength(4);
    expect(byId.get('t1')).toEqual({
      id: 't1', docPath: 'a.md', title: 'pending v2', createdAt: 1000, updatedAt: 40, messageCount: 2, tab: 9,
    });
    expect(byId.get('t2')).toEqual({
      id: 't2', docPath: 'b.md', title: 'disk b', createdAt: 1000, updatedAt: 20, messageCount: 1, tab: 5,
    });
    expect(byId.get('g1')).toEqual({
      id: 'g1', docPath: '', title: 'general', createdAt: 1000, updatedAt: 30, messageCount: 1,
    });
    expect(byId.get('t3')).toEqual({
      id: 't3', docPath: 'c.md', title: 'unsaved', createdAt: 1000, updatedAt: 50, messageCount: 1,
    });

    await store.flush();
    await Promise.all([p1, p2]);
  });
});

describe('ThreadStore.all', () => {
  it('returns an empty list for a note without threads', async () => {
    const store = new ThreadStore(new FakeDataAdapter(), BASE);
    expect(await store.all('empty.md')).toEqual([]);
  });

  it('returns full threads with messages for one note, with pending winning and cloned', async () => {
    vi.useFakeTimers();
    const adapter = new FakeDataAdapter();
    const store = new ThreadStore(adapter, BASE);

    const diskA1 = makeThread({ id: 'a1', docPath: 'a.md', title: 'old a1', updatedAt: 10 });
    const diskA2 = makeThread({ id: 'a2', docPath: 'a.md', title: 'disk a2', updatedAt: 20 });
    const diskB1 = makeThread({ id: 'b1', docPath: 'b.md', title: 'other note', updatedAt: 30 });
    await Promise.all([store.save(diskA1), store.save(diskA2), store.save(diskB1), store.flush()]);

    const pendingA1 = makeThread({
      id: 'a1',
      docPath: 'a.md',
      title: 'new a1',
      updatedAt: 40,
      messages: [
        { id: 'm1', role: 'user', text: 'Hi', createdAt: 1000 },
        { id: 'm2', role: 'assistant', text: 'Updated', createdAt: 1500, outcome: 'complete' },
      ],
    });
    const pendingA3 = makeThread({ id: 'a3', docPath: 'a.md', title: 'unsaved a3', updatedAt: 50 });
    const pendingB2 = makeThread({ id: 'b2', docPath: 'b.md', title: 'unsaved b2', updatedAt: 60 });
    const p1 = store.save(pendingA1);
    const p2 = store.save(pendingA3);
    const p3 = store.save(pendingB2);

    const threads = await store.all('a.md');
    expect(threads.map((t) => t.id)).toEqual(['a1', 'a2', 'a3']);
    expect(threads[0]).toEqual(pendingA1);
    expect(threads[1]).toEqual(diskA2);
    expect(threads[2]).toEqual(pendingA3);

    threads[0]!.messages[0]!.text = 'mutated';
    const again = await store.all('a.md');
    expect(again[0]!.messages[0]!.text).toBe('Hi');

    await store.flush();
    await Promise.all([p1, p2, p3]);
  });
});

describe('ThreadStore and renames', () => {
  it('lets everybody else wait until a rename is done', async () => {
    const adapter = new FakeDataAdapter();
    const store = new ThreadStore(adapter, BASE);
    await Promise.all([store.save(makeThread({ tab: 3 })), store.flush()]);

    const moves = [store.renameDoc('a.md', 'b.md'), store.renameDoc('b.md', 'c.md')];
    const [list, all, one, everywhere] = await Promise.all([store.list('c.md'), store.all('c.md'), store.get('c.md', 't1'), store.everywhere()]);
    expect([list, all, everywhere].map((threads) => threads.map(({ docPath }) => docPath))).toEqual([['c.md'], ['c.md'], ['c.md']]);
    expect(one?.tab).toBe(3);
    await Promise.all(moves);
  });

  it('keeps what is saved at the new path during a rename', async () => {
    const adapter = new FakeDataAdapter();
    const store = new ThreadStore(adapter, BASE);
    await Promise.all([store.save(makeThread()), store.flush()]);

    const moved = store.renameDoc('a.md', 'b.md');
    const saved = store.save(makeThread({ id: 't2', docPath: 'b.md', title: 'new one' }));
    await Promise.all([moved, saved, store.flush()]);
    const fresh = new ThreadStore(adapter, BASE);
    expect((await fresh.list('b.md')).map(({ id }) => id).sort()).toEqual(['t1', 't2']);
    expect(await fresh.list('a.md')).toEqual([]);
  });

  it('goes on after a rename that failed', async () => {
    const adapter = new FakeDataAdapter();
    const store = new ThreadStore(adapter, BASE);
    await Promise.all([store.save(makeThread()), store.flush()]);
    const read = vi.spyOn(adapter, 'read').mockRejectedValueOnce(new Error('busy'));
    const write = vi.spyOn(adapter, 'write').mockRejectedValue(new Error('disk full'));
    await expect(store.renameDoc('a.md', 'b.md')).rejects.toThrow('disk full');
    read.mockRestore();
    write.mockRestore();
    expect((await store.everywhere()).map(({ id }) => id)).toEqual(['t1']);
  });

  it('moves quotes and citations of a renamed folder with the thread', async () => {
    const adapter = new FakeDataAdapter();
    const store = new ThreadStore(adapter, BASE);
    const quotes = [{ id: 'q', docPath: 'old/a.md', text: 'x' }, { id: 'r', docPath: 'other.md', text: 'y' }];
    await Promise.all([
      store.save(makeThread({ docPath: 'old/a.md', messages: [{ id: 'm1', role: 'user', text: 'Hi', createdAt: 1, quotes }] })),
      store.flush(),
    ]);
    await store.renameDoc('old', 'new');
    expect((await store.get('new/a.md', 't1'))!.messages[0]!.quotes!.map(({ docPath }) => docPath)).toEqual(['new/a.md', 'other.md']);
  });
});

describe('a damaged thread file', () => {
  it('leaves out only what is damaged', async () => {
    const adapter = new FakeDataAdapter();
    const store = new ThreadStore(adapter, BASE);
    const mark = { id: 'n1', createdAt: 5, text: 'Because', prefix: '', suffix: '.', start: 0, note: 'ask' };
    const answer = { id: 'a1', role: 'assistant', text: 'Because.', createdAt: 2, annotations: [mark, null, { id: 'x' }, { ...mark, note: 5 }] };
    const damaged = { ...makeThread(), tab: null, messages: [null, { id: 'm1', role: 'user' }, answer] };
    await Promise.all([store.save(damaged as unknown as C.Thread), store.flush()]);

    const thread = (await store.get('a.md', 't1'))!;
    expect(thread).not.toHaveProperty('tab');
    expect(thread.messages).toEqual([{ ...answer, annotations: [mark] }]);
    expect([...adapter.files.keys()].some((path) => path.includes('.corrupt-'))).toBe(false);
  });
});

describe('the tabs of a note that is renamed while they are read', () => {
  // The rename can come before, between and after the two reads of the disk.
  it.each([0, 1, 2, 3, 5, 8, 13, 21])('are found after %i steps', async (steps) => {
    const store = new ThreadStore(new FakeDataAdapter(), BASE);
    await Promise.all([store.save(makeThread({ tab: 3 })), store.save(makeThread({ id: 't2', tab: 4 })), store.flush()]);
    const controller = new ChatController({ store } as unknown as ControllerDeps);

    const opening = controller.openLatest('a.md');
    for (let n = 0; n < steps; n++) await Promise.resolve();
    controller.renameDoc('a.md', 'b.md');
    await Promise.all([opening, store.renameDoc('a.md', 'b.md')]);
    await controller.openLatest('b.md');
    expect(controller.tabs('b.md').map(({ id }) => id)).toEqual(['t1', 't2']);
  });
});

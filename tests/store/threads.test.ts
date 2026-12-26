import { createHash } from 'node:crypto';
import type { DataAdapter, DataWriteOptions, ListedFiles, Stat } from 'obsidian';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type * as C from '../../src/contracts';
import { ThreadStore } from '../../src/store/threads';

type OpLogEntry = { op: string; path: string; extra?: string };

class FakeDataAdapter implements DataAdapter {
  readonly files = new Map<string, string>();
  readonly dirs = new Set<string>();
  readonly log: OpLogEntry[] = [];

  failOnWrite?: (path: string, data: string) => Error | null;
  failOnExists?: (path: string) => boolean | Error | null;
  failOnMkdir?: (path: string) => Error | null;

  getName(): string {
    return 'fake';
  }
  getBasePath(): string {
    return '/vault';
  }

  async exists(path: string): Promise<boolean> {
    this.log.push({ op: 'exists', path });
    const override = this.failOnExists?.(path);
    if (override instanceof Error) throw override;
    if (typeof override === 'boolean') return override;
    return this.files.has(path) || this.dirs.has(path);
  }

  async read(path: string): Promise<string> {
    this.log.push({ op: 'read', path });
    const val = this.files.get(path);
    if (val === undefined) throw new Error(`ENOENT: ${path}`);
    return val;
  }

  async readBinary(): Promise<ArrayBuffer> {
    throw new Error('unused');
  }

  async write(path: string, data: string, _options?: DataWriteOptions): Promise<void> {
    this.log.push({ op: 'write', path });
    const err = this.failOnWrite?.(path, data);
    if (err) throw err;
    this.files.set(path, data);
  }

  async writeBinary(): Promise<void> {
    throw new Error('unused');
  }

  async append(): Promise<void> {
    throw new Error('unused');
  }

  async appendBinary(): Promise<void> {
    throw new Error('unused');
  }

  getResourcePath(path: string): string {
    return path;
  }

  async copy(): Promise<void> {
    throw new Error('unused');
  }

  async process(): Promise<string> {
    throw new Error('unused');
  }

  async mkdir(path: string): Promise<void> {
    this.log.push({ op: 'mkdir', path });
    const err = this.failOnMkdir?.(path);
    if (err) throw err;
    this.dirs.add(path);
  }

  async list(path: string): Promise<ListedFiles> {
    this.log.push({ op: 'list', path });
    const prefix = path.endsWith('/') ? path : `${path}/`;
    const files: string[] = [];
    for (const key of this.files.keys()) {
      if (key.startsWith(prefix) && !key.slice(prefix.length).includes('/')) {
        files.push(key);
      }
    }
    return { files, folders: [] };
  }

  async stat(path: string): Promise<Stat | null> {
    if (this.files.has(path)) {
      return { type: 'file', ctime: 0, mtime: 0, size: this.files.get(path)!.length };
    }
    if (this.dirs.has(path)) {
      return { type: 'folder', ctime: 0, mtime: 0, size: 0 };
    }
    return null;
  }

  async remove(path: string): Promise<void> {
    this.log.push({ op: 'remove', path });
    this.files.delete(path);
  }

  async rmdir(): Promise<void> {
    throw new Error('unused');
  }

  async rename(oldPath: string, newPath: string): Promise<void> {
    this.log.push({ op: 'rename', path: oldPath, extra: newPath });
    const content = this.files.get(oldPath);
    if (content === undefined) throw new Error(`ENOENT: ${oldPath}`);
    this.files.delete(oldPath);
    this.files.set(newPath, content);
  }

  async trashLocal(): Promise<void> {}
  async trashSystem(): Promise<boolean> {
    return true;
  }
}

function sha1Prefix(docPath: string): string {
  return createHash('sha1').update(docPath, 'utf8').digest('hex').slice(0, 16);
}

function makeThread(overrides?: Partial<C.Thread>): C.Thread {
  return {
    id: 't1',
    docPath: 'notes/intro.md',
    title: 'Intro Q&A',
    createdAt: 1000,
    updatedAt: 2000,
    messages: [
      { id: 'm1', role: 'user', text: 'Hi', createdAt: 1000 },
      { id: 'm2', role: 'assistant', text: 'Hello', createdAt: 1500, outcome: 'complete' },
    ],
    ...overrides,
  };
}

const BASE = '.obsidian/plugins/side-ask/threads';

afterEach(() => {
  vi.useRealTimers();
});

describe('ThreadStore', () => {
  it('writes .gitignore before any JSON file and verifies it exists', async () => {
    const adapter = new FakeDataAdapter();
    const store = new ThreadStore(adapter, BASE);

    const p = store.save(makeThread());
    await store.flush();
    await p;

    const writes = adapter.log.filter((e) => e.op === 'write');
    expect(writes.length).toBeGreaterThanOrEqual(3);
    expect(writes[0]?.path).toBe(`${BASE}/.gitignore`);
    expect(adapter.files.get(`${BASE}/.gitignore`)).toBe('*\n');

    const jsonWriteIdx = adapter.log.findIndex((e) => e.op === 'write' && e.path.endsWith('.json'));
    const gitignoreWriteIdx = adapter.log.findIndex(
      (e) => e.op === 'write' && e.path === `${BASE}/.gitignore`,
    );
    const gitignoreVerifyIdx = adapter.log.findIndex(
      (e, idx) => idx > gitignoreWriteIdx && e.op === 'exists' && e.path === `${BASE}/.gitignore`,
    );
    expect(gitignoreWriteIdx).toBeGreaterThan(-1);
    expect(gitignoreVerifyIdx).toBeGreaterThan(gitignoreWriteIdx);
    expect(jsonWriteIdx).toBeGreaterThan(gitignoreVerifyIdx);

    const expectedFile = `${BASE}/${sha1Prefix('notes/intro.md')}.json`;
    expect(adapter.files.has(expectedFile)).toBe(true);
    expect(adapter.files.has(`${BASE}/index.json`)).toBe(true);
  });

  it('refuses to write ANY JSON file if .gitignore creation or verification fails', async () => {
    const adapter = new FakeDataAdapter();
    adapter.failOnWrite = (path) => (path.endsWith('.gitignore') ? new Error('disk readonly') : null);
    const store = new ThreadStore(adapter, BASE);

    const p = store.save(makeThread());
    const flushErr = store.flush().catch((e: unknown) => e);
    const saveErr = p.catch((e: unknown) => e);
    expect(await flushErr).toBeInstanceOf(Error);
    expect(await saveErr).toBeInstanceOf(Error);

    const jsonWrites = adapter.log.filter((e) => e.op === 'write' && e.path.endsWith('.json'));
    expect(jsonWrites).toHaveLength(0);

    // Also test case where write succeeds silently but exists() returns false on verification.
    const adapter2 = new FakeDataAdapter();
    adapter2.failOnExists = (path) => (path.endsWith('.gitignore') ? false : null);
    const store2 = new ThreadStore(adapter2, BASE);

    await expect(Promise.all([store2.save(makeThread()), store2.flush()])).rejects.toThrow();
    const jsonWrites2 = adapter2.log.filter((e) => e.op === 'write' && e.path.endsWith('.json'));
    expect(jsonWrites2).toHaveLength(0);
  });

  it('invalidates the .gitignore cache on any adapter error', async () => {
    const adapter = new FakeDataAdapter();
    const store = new ThreadStore(adapter, BASE);

    await Promise.all([store.save(makeThread({ id: 't1' })), store.flush()]);
    const initialGitignoreChecks = adapter.log.filter(
      (e) => e.op === 'exists' && e.path === `${BASE}/.gitignore`,
    ).length;

    // Simulate transient error during a JSON write and external removal of .gitignore.
    let failNextJson = true;
    adapter.failOnWrite = (path) => {
      if (failNextJson && path.endsWith('.json')) {
        failNextJson = false;
        return new Error('transient I/O');
      }
      return null;
    };

    const pFail = store.save(makeThread({ id: 't2' }));
    await expect(store.flush()).rejects.toThrow('transient I/O');
    await expect(pFail).rejects.toThrow('transient I/O');

    adapter.files.delete(`${BASE}/.gitignore`);

    // Next save must re-check and recreate .gitignore because the cache was invalidated.
    await Promise.all([store.save(makeThread({ id: 't3' })), store.flush()]);
    const laterGitignoreChecks = adapter.log.filter(
      (e) => e.op === 'exists' && e.path === `${BASE}/.gitignore`,
    ).length;
    expect(laterGitignoreChecks).toBeGreaterThan(initialGitignoreChecks);
    expect(adapter.files.get(`${BASE}/.gitignore`)).toBe('*\n');
  });

  it('debounces saves for 500 ms, serves pending state, and flushes immediately', async () => {
    vi.useFakeTimers();
    const adapter = new FakeDataAdapter();
    const store = new ThreadStore(adapter, BASE);

    const p1 = store.save(makeThread({ id: 't1', title: 'v1', updatedAt: 1000 }));
    const p2 = store.save(makeThread({ id: 't1', title: 'v2', updatedAt: 2000 }));

    // Before 500 ms, nothing written to disk, yet get/list see v2.
    expect(adapter.files.size).toBe(0);
    expect((await store.get('notes/intro.md', 't1'))?.title).toBe('v2');
    expect((await store.list('notes/intro.md'))[0]?.title).toBe('v2');

    await vi.advanceTimersByTimeAsync(499);
    expect(adapter.files.size).toBe(0);

    await vi.advanceTimersByTimeAsync(1);
    await Promise.all([p1, p2]);

    const docFile = `${BASE}/${sha1Prefix('notes/intro.md')}.json`;
    expect(adapter.files.has(docFile)).toBe(true);
    const jsonWrites = adapter.log.filter((e) => e.op === 'write' && e.path === docFile);
    expect(jsonWrites).toHaveLength(1);
    expect((await store.get('notes/intro.md', 't1'))?.title).toBe('v2');

    // flush() cancels debounce and writes right away.
    const p3 = store.save(makeThread({ id: 't1', title: 'v3', updatedAt: 3000 }));
    expect(adapter.log.filter((e) => e.op === 'write' && e.path === docFile)).toHaveLength(1);
    await store.flush();
    await p3;
    expect(adapter.log.filter((e) => e.op === 'write' && e.path === docFile)).toHaveLength(2);
    expect((await store.get('notes/intro.md', 't1'))?.title).toBe('v3');
  });

  it('quarantines corrupt thread JSON to .corrupt-<time> and rebuilds corrupt index.json', async () => {
    const adapter = new FakeDataAdapter();
    const store = new ThreadStore(adapter, BASE);

    await Promise.all([store.save(makeThread({ id: 't-good', docPath: 'a.md' })), store.flush()]);

    // Corrupt a second doc's thread file before saving to it.
    const badPath = `${BASE}/${sha1Prefix('b.md')}.json`;
    adapter.files.set(badPath, '{not valid json');

    await Promise.all([store.save(makeThread({ id: 't-new', docPath: 'b.md' })), store.flush()]);
    const quarantined = Array.from(adapter.files.keys()).filter((k) =>
      k.startsWith(`${badPath}.corrupt-`),
    );
    expect(quarantined).toHaveLength(1);
    expect(adapter.files.get(quarantined[0]!)).toBe('{not valid json');
    expect((await store.get('b.md', 't-new'))?.id).toBe('t-new');

    // Corrupt index.json -> list() rebuilds it from disk.
    adapter.files.set(`${BASE}/index.json`, 'corrupt-index!!!');
    const aList = await store.list('a.md');
    expect(aList.map((s) => s.id)).toEqual(['t-good']);
    const bList = await store.list('b.md');
    expect(bList.map((s) => s.id)).toEqual(['t-new']);
    expect(() => JSON.parse(adapter.files.get(`${BASE}/index.json`)!)).not.toThrow();
  });

  it('handles renameDoc for single notes, folder prefixes, and merging by thread ID', async () => {
    const adapter = new FakeDataAdapter();
    const store = new ThreadStore(adapter, BASE);

    await Promise.all([
      store.save(makeThread({ id: 't1', docPath: 'folder/one.md', updatedAt: 100 })),
      store.save(makeThread({ id: 't2', docPath: 'folder/sub/two.md', updatedAt: 200 })),
      store.save(makeThread({ id: 't3', docPath: 'folder-other/keep.md', updatedAt: 300 })),
      store.save(makeThread({ id: 't1', docPath: 'archive/one.md', title: 'older', updatedAt: 50 })),
      store.save(makeThread({ id: 't4', docPath: 'archive/one.md', title: 'existing', updatedAt: 150 })),
      store.flush(),
    ]);

    // Rename folder -> archive (merges folder/one.md into existing archive/one.md)
    await store.renameDoc('folder', 'archive');

    expect(await store.list('folder/one.md')).toEqual([]);
    expect(await store.list('folder/sub/two.md')).toEqual([]);
    expect((await store.list('folder-other/keep.md')).map((s) => s.id)).toEqual(['t3']);

    const mergedOne = await store.list('archive/one.md');
    expect(mergedOne.map((s) => s.id)).toEqual(['t4', 't1']);
    const t1 = await store.get('archive/one.md', 't1');
    expect(t1?.docPath).toBe('archive/one.md');
    expect(t1?.title).toBe('Intro Q&A'); // newer updatedAt (100 > 50) won

    const movedTwo = await store.get('archive/sub/two.md', 't2');
    expect(movedTwo?.docPath).toBe('archive/sub/two.md');

    // Rename single file
    await store.renameDoc('archive/sub/two.md', 'solo.md');
    expect(await store.list('archive/sub/two.md')).toEqual([]);
    expect((await store.get('solo.md', 't2'))?.docPath).toBe('solo.md');
  });

  it('removes individual threads and deletes orphaned threads while keeping general-chat ("")', async () => {
    const adapter = new FakeDataAdapter();
    const store = new ThreadStore(adapter, BASE);

    await Promise.all([
      store.save(makeThread({ id: 'g1', docPath: '' })),
      store.save(makeThread({ id: 'k1', docPath: 'keep.md' })),
      store.save(makeThread({ id: 'o1', docPath: 'gone1.md' })),
      store.save(makeThread({ id: 'o2', docPath: 'gone1.md' })),
      store.save(makeThread({ id: 'o3', docPath: 'gone2.md' })),
      store.flush(),
    ]);

    await store.remove('gone1.md', 'o1');
    expect((await store.list('gone1.md')).map((s) => s.id)).toEqual(['o2']);

    const deleted = await store.deleteOrphaned(new Set(['keep.md']));
    expect(deleted).toBe(2); // o2 + o3

    expect(await store.list('gone1.md')).toEqual([]);
    expect(await store.list('gone2.md')).toEqual([]);
    expect((await store.list('keep.md')).map((s) => s.id)).toEqual(['k1']);
    expect((await store.list('')).map((s) => s.id)).toEqual(['g1']);

    await store.remove('keep.md', 'k1');
    expect(adapter.files.has(`${BASE}/${sha1Prefix('keep.md')}.json`)).toBe(false);
  });
});

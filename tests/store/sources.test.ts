import type { DataAdapter } from 'obsidian';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SourceStore } from '../../src/store/sources';
import { ThreadStore } from '../../src/store/threads';

class Disk {
  readonly files = new Map<string, string>();
  readonly folders = new Set<string>();
  readonly writes: string[] = [];
  exists = async (p: string): Promise<boolean> => this.files.has(p) || this.folders.has(p);
  read = async (p: string): Promise<string> => this.files.get(p)!;
  write = async (p: string, data: string): Promise<void> => { this.writes.push(p); this.files.set(p, data); };
  mkdir = async (p: string): Promise<void> => void this.folders.add(p);
  remove = async (p: string): Promise<void> => void this.files.delete(p);
  rename = async (from: string, to: string): Promise<void> => { this.files.set(to, this.files.get(from)!); this.files.delete(from); };
  list = async (dir: string): Promise<{ files: string[]; folders: string[] }> => ({ files: [...this.files.keys()].filter((p) => p.slice(0, p.lastIndexOf('/')) === dir), folders: [] });
}

let disk: Disk;
let threads: ThreadStore;
let sources: SourceStore;
const open = (): SourceStore => new SourceStore(disk as unknown as DataAdapter, 'T/sources', () => threads.ready());
const link = (ref: string) => ({ kind: 'link' as const, name: ref, ref });
beforeEach(() => {
  disk = new Disk();
  threads = new ThreadStore(disk as unknown as DataAdapter, 'T');
  sources = open();
});

describe('SourceStore', () => {
  it('writes behind the .gitignore, and finds everything again after a restart', async () => {
    const added = await sources.add('a.md', link('https://x.org/1'), 'The text');
    expect(added).toMatchObject({ n: 1, chars: 8, ref: 'https://x.org/1' });
    expect(disk.writes[0]).toBe('T/.gitignore');
    expect(disk.writes.slice(1).every((path) => path.startsWith('T/sources/'))).toBe(true);
    const again = open();
    expect(await again.list('a.md')).toEqual([added]);
    expect(await again.text(added)).toBe('The text');
    expect(await threads.list('a.md')).toEqual([]);                  // not taken for a damaged side question
    expect([...disk.files.keys()].some((path) => path.includes('corrupt'))).toBe(false);
  });

  it('refuses the same link twice, and gives every source its own number', async () => {
    await sources.add('a.md', link('https://x.org/1'), 'x');
    await expect(sources.add('a.md', link('https://x.org/1'), 'x')).rejects.toThrow('already');
    const two = await sources.add('a.md', link('https://x.org/2'), 'y');
    await sources.remove('a.md', two.id);
    expect((await sources.add('a.md', link('https://x.org/3'), 'z')).n).toBe(3);
  });

  it('can bring back what was removed', async () => {
    const one = await sources.add('a.md', link('https://x.org/1'), 'x');
    const undo = await sources.remove('a.md', one.id);
    expect(await sources.list('a.md')).toEqual([]);
    expect([...disk.files.keys()].filter((path) => path.startsWith('T/sources/'))).toEqual([]);
    await undo();
    expect(await sources.list('a.md')).toEqual([one]);
    expect(await sources.text(one)).toBe('x');
  });

  it('puts a removed source back into a note that was renamed meanwhile', async () => {
    const link1 = await sources.add('dir/a.md', link('https://x.org/1'), 'x');
    const note1 = await sources.add('dir/a.md', { kind: 'note', name: 'b', ref: 'dir/b.md' }, null);
    const undoLink = await sources.remove('dir/a.md', link1.id);
    const undoNote = await sources.remove('dir/a.md', note1.id);
    await sources.renameDoc('dir', 'new');
    await sources.renameDoc('new/a.md', 'c.md');
    await undoLink();
    await undoNote();
    expect(await sources.list('dir/a.md')).toEqual([]);
    expect(await sources.list('c.md')).toEqual([link1, { ...note1, ref: 'new/b.md' }]);
    expect(await sources.text(link1)).toBe('x');
  });

  it('follows a renamed note and folder, also one that is a source of another note', async () => {
    await sources.add('dir/a.md', link('https://x.org/1'), 'x');
    await sources.add('b.md', { kind: 'note', name: 'a', ref: 'dir/a.md' }, null);
    await sources.renameDoc('dir', 'new');
    await sources.renameDoc('new/a.md', 'c.md');
    for (const store of [sources, open()]) {
      expect((await store.list('c.md')).map(({ ref }) => ref)).toEqual(['https://x.org/1']);
      expect((await store.list('b.md'))[0]!.ref).toBe('c.md');
      expect(await store.list('dir/a.md')).toEqual([]);
    }
  });

  it('forgets the sources of notes that are gone, with their texts', async () => {
    await sources.add('a.md', link('https://x.org/1'), 'x');
    await sources.add('b.md', link('https://x.org/1'), 'x');
    await sources.deleteOrphaned(new Set(['b.md']));
    expect(await sources.list('a.md')).toEqual([]);
    expect(await sources.list('b.md')).toHaveLength(1);
    expect([...disk.files.keys()].filter((path) => path.startsWith('T/sources/'))).toHaveLength(2);
  });

  it('turns one off and on, and tells who listens', async () => {
    const heard = vi.fn();
    sources.onChange(heard);
    const { id } = await sources.add('a.md', link('https://x.org/1'), 'x');
    await sources.setOff('a.md', id, true);
    expect((await sources.list('a.md'))[0]!.off).toBe(true);
    await sources.setOff('a.md', id, false);
    expect((await sources.list('a.md'))[0]).not.toHaveProperty('off');
    expect(heard).toHaveBeenCalledTimes(3);
  });

  it('leaves out what is damaged, and never reads a text by a strange id', async () => {
    disk.files.set('T/sources/1.json', '{oops');
    disk.files.set('T/sources/2.json', JSON.stringify({ docPath: 'a.md', sources: [{ id: '../../x', n: 1, kind: 'link', name: 'x', ref: '', addedAt: 1 }] }));
    disk.folders.add('T/sources');
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await sources.list('a.md')).toEqual([]);
    expect(await sources.text({ id: '../../x', n: 1, kind: 'link', name: 'x', ref: '' })).toBeNull();
    log.mockRestore();
  });
});

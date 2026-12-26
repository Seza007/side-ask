import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { App } from 'obsidian';
import { describe, expect, it } from 'vitest';
import { Copies } from '../../src/obsidian/copies';

/** A vault in memory. */
function setup(notes: string[] = ['Week 3/Poles.md']) {
  const files = new Map<string, string | ArrayBuffer>(notes.map((note) => [note, 'note']));
  const file = (at: string) => (files.has(at) ? { path: at, parent: { path: path.posix.dirname(at) === '.' ? '/' : path.posix.dirname(at) } } : null);
  const create = async (at: string, data: string | ArrayBuffer) => {
    if (files.has(at)) throw new Error('File already exists.');
    files.set(at, data);
    return file(at);
  };
  const app = {
    vault: {
      getFileByPath: file, create, createBinary: create, adapter: { exists: async (at: string) => files.has(at) },
      process: async ({ path: at }: { path: string }, change: (text: string) => string) => { files.set(at, change(files.get(at) as string)); },
      readBinary: async ({ path: at }: { path: string }) => files.get(at),
      modifyBinary: async ({ path: at }: { path: string }, data: ArrayBuffer) => { files.set(at, data); },
    },
    fileManager: {
      getNewFileParent: () => ({ path: 'Inbox' }),
      getAvailablePathForAttachment: async (name: string) => `Files/${name}`,
    },
  } as unknown as App;
  const state = path.join(mkdtempSync(path.join(tmpdir(), 'sa-')), 'deep', 'copies.json');
  return { app, files, state, copies: new Copies(app, state) };
}
const bytes = (...values: number[]): ArrayBuffer => new Uint8Array(values).buffer;
const NOTE = 'Week 3/Poles.md';

describe('Copies', () => {
  it('saves next to the note, and later writes the same file again', async () => {
    const { copies, files } = setup();
    expect(await copies.write('a', 'md', 'ROC: a "trainer"', NOTE, 'one')).toMatchObject({ isNew: true, file: { path: 'Week 3/ROC a trainer.md' } });
    expect(await copies.write('a', 'md', 'Another title', NOTE, 'two')).toMatchObject({ isNew: false, file: { path: 'Week 3/ROC a trainer.md' } });
    expect(files.get('Week 3/ROC a trainer.md')).toBe('two');
    await copies.write('a', 'pdf', 'P', NOTE, bytes(1));
    await copies.write('a', 'pdf', 'P', NOTE, bytes(2));
    expect(files.get('Week 3/P.pdf')).toEqual(bytes(2));
    expect(files.size).toBe(3);
  });

  it('never writes over the note, a file of somebody else or a changed copy', async () => {
    const { copies, files } = setup();
    expect((await copies.write('a', 'md', 'Poles', NOTE, 'one')).file.path).toBe('Week 3/Poles 2.md');
    files.set('Week 3/Poles 2.md', 'one, and mine');
    expect(await copies.write('a', 'md', 'Poles', NOTE, 'two')).toMatchObject({ isNew: true, left: 'Week 3/Poles 2.md', file: { path: 'Week 3/Poles 3.md' } });
    expect(files.get('Week 3/Poles 2.md')).toBe('one, and mine');
    expect(files.get(NOTE)).toBe('note');
    await copies.write('b', 'pdf', 'D', NOTE, bytes(1));
    files.set('Week 3/D.pdf', bytes(9));
    expect((await copies.write('b', 'pdf', 'D', NOTE, bytes(2))).left).toBe('Week 3/D.pdf');
    expect(files.get('Week 3/D.pdf')).toEqual(bytes(9));
  });

  it('gives two copies made at once different names', async () => {
    const { copies } = setup();
    const made = await Promise.all(['a', 'b'].map((id) => copies.write(id, 'html', 'Same', NOTE, id)));
    expect(made.map(({ file }) => file.path)).toEqual(['Week 3/Same.html', 'Week 3/Same 2.html']);
  });

  it('follows a copy to another place, also after a restart', async () => {
    const { app, copies, files, state } = setup();
    await copies.keep('a', true);
    await copies.write('a', 'md', 'T', NOTE, 'one');
    files.set('Old/T.md', files.get('Week 3/T.md')!);
    files.delete('Week 3/T.md');
    copies.rename('Week 3', 'Old');
    await copies.isKept('a');
    await copies.close();
    const next = new Copies(app, state);
    expect(await next.isKept('a')).toBe(true);
    expect(await next.write('a', 'md', 'T', NOTE, 'two')).toMatchObject({ isNew: false, file: { path: 'Old/T.md' } });
    await next.keep('a', false);
    await next.close();
    expect(JSON.parse(readFileSync(state, 'utf8')).a).not.toHaveProperty('keep');
  });

  it('writes a copy again that was deleted, and uses the folder for new notes without a note', async () => {
    const { copies, files } = setup();
    expect((await copies.write('a', 'md', '', '', 'one')).file.path).toBe('Inbox/Artifact.md');
    files.delete('Inbox/Artifact.md');
    expect(await copies.write('a', 'md', '', '', 'two')).toMatchObject({ isNew: true, file: { path: 'Inbox/Artifact.md' } });
    expect((await copies.write('b', 'md', 'X', 'gone.md', 'x')).file.path).toBe('Inbox/X.md');
  });

  it('copies a picture once', async () => {
    const { copies, files } = setup();
    const from = path.join(mkdtempSync(path.join(tmpdir(), 'sa-')), 'p.png');
    writeFileSync(from, 'PNG');
    const first = await copies.picture('a', 'abcdef0123', from, NOTE);
    expect(first?.path).toBe('Files/picture-abcdef01.png');
    expect((await copies.picture('a', 'abcdef0123', from, NOTE))?.path).toBe(first!.path);
    expect(files.size).toBe(2);
    expect(await copies.picture('a', 'other', '/nowhere/x.png', NOTE)).toBeNull();
  });
});

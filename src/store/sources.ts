import { createHash } from 'node:crypto';
import type { DataAdapter } from 'obsidian';
import { MAX_SOURCES } from '../contracts';
import type * as C from '../contracts';
import { newId } from '../core/ids';
import { renaming } from '../core/moves';
import type { Move } from '../core/moves';

const ID_RE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/**
 * The sources of each note. They live in a folder below the side questions, so the same .gitignore keeps
 * them out of Git, and the folder is not read as side questions. A note is known by its path, as there.
 */
export class SourceStore {
  private notes: Map<string, C.NoteSource[]> | null = null;          // by path; few notes have any
  private loading: Promise<Map<string, C.NoteSource[]>> | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private readonly moves: Move[] = [];          // every rename, so undo follows moved notes
  private readonly listeners = new Set<(docPath: string) => void>();

  /** `ready` makes the folder of the side questions with its .gitignore. Without it, nothing is written. */
  constructor(private readonly adapter: DataAdapter, private readonly dir: string, private readonly ready: () => Promise<void>) {}

  async list(docPath: string): Promise<C.NoteSource[]> {
    return structuredClone((await this.load()).get(docPath) ?? []);
  }

  /** What is known without waiting for the disk. */
  known(docPath: string): readonly C.NoteSource[] {
    if (!this.notes) void this.load().then(() => this.emit(docPath), () => undefined);
    return this.notes?.get(docPath) ?? [];
  }

  /** Null for a note of the vault, and if it is gone. */
  async text({ id, kind }: C.SourceRef): Promise<string | null> {
    if (kind === 'note' || !ID_RE.test(id)) return null;
    const path = this.textPath(id);
    return await this.adapter.exists(path) ? this.adapter.read(path) : null;
  }

  /** `text` is null for a note of the vault. Rejects with a message for the user if there is no room, or it is there already. */
  add(docPath: string, source: Omit<C.NoteSource, 'id' | 'n' | 'addedAt' | 'chars'>, text: string | null): Promise<C.NoteSource> {
    return this.change(docPath, async (sources) => {
      if (sources.length >= MAX_SOURCES) throw new Error(`A note can have ${MAX_SOURCES} sources. Remove one first.`);
      if (source.ref && sources.some(({ kind, ref }) => kind === source.kind && ref === source.ref)) throw new Error(`“${source.name}” is a source of this note already.`);
      const added: C.NoteSource = {
        ...source, id: newId(), n: Math.max(0, ...sources.map(({ n }) => n), this.highest.get(docPath) ?? 0) + 1, addedAt: Date.now(),
        ...(text !== null && { chars: text.length }),
      };
      if (text !== null) await this.write(this.textPath(added.id), text);
      sources.push(added);
      return structuredClone(added);
    });
  }

  setOff(docPath: string, id: string, off: boolean): Promise<void> {
    return this.change(docPath, (sources) => {
      const source = sources.find((one) => one.id === id);
      if (off && source) source.off = true;
      else delete source?.off;
    });
  }

  /** Returns how to undo this. */
  async remove(docPath: string, id: string): Promise<() => Promise<void>> {
    let since = 0;
    const { source, text } = await this.change(docPath, async (sources) => {
      since = this.moves.length;
      const at = sources.findIndex((one) => one.id === id);
      const [gone] = at < 0 ? [] : sources.splice(at, 1);
      const kept = gone ? await this.text(gone) : null;
      if (gone) this.highest.set(docPath, Math.max(gone.n, this.highest.get(docPath) ?? 0));
      return { source: gone, text: kept };
    });
    if (source && text !== null) await this.discard(source.id);
    // Resolve the target when undo actually runs, in case a rename is queued ahead of it.
    return () => this.change(() => this.moved(docPath, since), async (sources) => {
      if (!source || sources.some((one) => one.id === id)) return;
      if (text !== null) await this.write(this.textPath(id), text);
      sources.push(source.kind === 'note' ? { ...source, ref: this.moved(source.ref, since) } : source);
      sources.sort((a, b) => a.n - b.n);
    });
  }

  /** `from` is a note or a folder. Other notes may have it as a source. */
  renameDoc(from: string, to: string): Promise<void> {
    if (from === '' || from === to) return Promise.resolve();
    const move = renaming(from, to);
    return this.enqueue(async () => {
      const notes = await this.load();
      this.moves.push(move);
      for (const [docPath, sources] of [...notes]) {
        const target = move(docPath);
        let isChanged = target !== docPath;
        for (const source of sources) {
          if (source.kind !== 'note' || move(source.ref) === source.ref) continue;
          source.ref = move(source.ref);
          isChanged = true;
        }
        if (!isChanged) continue;
        // The new path can only be taken by a note that was deleted before.
        const old = target !== docPath ? notes.get(target) ?? [] : [];
        notes.set(target, sources);
        await this.save(target, sources);
        if (target !== docPath) {
          notes.delete(docPath);
          await this.save(docPath, []);
          for (const { id } of old) await this.discard(id);
        }
        this.emit(target);
      }
    });
  }

  /** Forgets the sources of notes that are gone. */
  deleteOrphaned(existing: ReadonlySet<string>): Promise<void> {
    return this.enqueue(async () => {
      const notes = await this.load();
      for (const [docPath, sources] of [...notes]) {
        if (docPath === '' || existing.has(docPath)) continue;
        notes.delete(docPath);
        await this.save(docPath, []);
        for (const { id } of sources) await this.discard(id);
      }
    });
  }

  onChange(cb: (docPath: string) => void): () => void {
    this.listeners.add(cb);
    return () => void this.listeners.delete(cb);
  }

  async flush(): Promise<void> {
    await this.queue.catch(() => undefined);
  }

  // ------------------------------------------------------------------------------------------ disk

  /** So that a number is not given twice, at least until Obsidian closes: an answer may still speak of the source that had it. */
  private readonly highest = new Map<string, number>();

  private change<T>(docPath: string | (() => string), edit: (sources: C.NoteSource[]) => T | Promise<T>): Promise<T> {
    return this.enqueue(async () => {
      const target = typeof docPath === 'function' ? docPath() : docPath;
      const notes = await this.load();
      const sources = structuredClone(notes.get(target) ?? []);
      const result = await edit(sources);
      await this.save(target, sources);
      if (sources.length > 0) notes.set(target, sources);
      else notes.delete(target);
      this.emit(target);
      return result;
    });
  }

  private moved(path: string, since: number): string {
    return this.moves.slice(since).reduce((at, move) => move(at), path);
  }

  private enqueue<T>(run: () => Promise<T>): Promise<T> {
    const next = this.queue.then(run, run);
    this.queue = next.catch(() => undefined);
    return next;
  }

  private load(): Promise<Map<string, C.NoteSource[]>> {
    if (this.notes) return Promise.resolve(this.notes);
    this.loading ??= this.read().then((notes) => this.notes = notes).finally(() => { this.loading = null; });
    return this.loading;
  }

  private async read(): Promise<Map<string, C.NoteSource[]>> {
    const notes = new Map<string, C.NoteSource[]>();
    if (!(await this.adapter.exists(this.dir))) return notes;
    for (const path of (await this.adapter.list(this.dir)).files) {
      if (!path.endsWith('.json')) continue;
      try {
        const { docPath, sources } = JSON.parse(await this.adapter.read(path)) as { docPath?: unknown; sources?: unknown };
        if (typeof docPath === 'string' && Array.isArray(sources)) notes.set(docPath, sources.filter(isSourceLike));
      } catch (e) {
        console.error('Side-Ask: could not read the sources of a note', e);          // the file stays as it is
      }
    }
    return notes;
  }

  private async save(docPath: string, sources: C.NoteSource[]): Promise<void> {
    const path = `${this.dir}/${createHash('sha1').update(docPath, 'utf8').digest('hex').slice(0, 16)}.json`;
    if (sources.length > 0) await this.write(path, JSON.stringify({ version: 1, docPath, sources }, null, 2));
    else if (await this.adapter.exists(path)) await this.adapter.remove(path);
  }

  private async write(path: string, data: string): Promise<void> {
    await this.ready();
    if (!(await this.adapter.exists(this.dir))) await this.adapter.mkdir(this.dir);
    await this.adapter.write(path, data);
  }

  private textPath(id: string): string {
    return `${this.dir}/${id}.txt`;
  }

  /** Never rejects: a text that stays behind does no harm. */
  private async discard(id: string): Promise<void> {
    try {
      if (await this.adapter.exists(this.textPath(id))) await this.adapter.remove(this.textPath(id));
    } catch (e) {
      console.error('Side-Ask: could not delete the text of a source', e);
    }
  }

  private emit(docPath: string): void {
    for (const listener of [...this.listeners]) listener(docPath);
  }
}

function isSourceLike(v: unknown): v is C.NoteSource {
  if (typeof v !== 'object' || v === null) return false;
  const { id, n, kind, name, ref, addedAt } = v as Record<string, unknown>;
  return typeof id === 'string' && ID_RE.test(id) && Number.isInteger(n) && (kind === 'link' || kind === 'note' || kind === 'file')
    && typeof name === 'string' && typeof ref === 'string' && typeof addedAt === 'number';
}

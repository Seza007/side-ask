import type { App, TFile } from 'obsidian';
import { finderCandidates, finderRequest, fits, MAX_FOUND, readLinks } from '../chat/finder';
import type { LoadedSource } from '../chat/controller';
import type * as C from '../contracts';
import { decodeText } from '../core/attachments';
import { renaming } from '../core/moves';
import type { Move } from '../core/moves';
import type { SourceStore } from '../store/sources';
import { readFile, readPdf } from '../ui/attach';
import { FetchError, toUrl } from './fetch';
import type { FetchOptions } from './fetch';
import { readPage } from './page';
import type { PageText } from './page';

/** What is going on for a note, in words for the user. */
export interface ShelfJob { text: string; stop(): void }

export interface ShelfDeps {
  app: App;
  store: SourceStore;
  docs: Pick<C.DocumentSource, 'read'>;
  settings(): C.PluginSettings;
  canSearch(kind: C.ProviderKind): boolean;
  describe(ref: C.ModelRef): string;
  stream(ref: C.ModelRef, request: Omit<C.ChatRequest, 'modelId' | 'effort'>, signal: AbortSignal, onText: (delta: string) => void): Promise<{ cut: boolean }>;
  readPage?: typeof readPage;            // for tests
}

/** Its message is for the user. */
export class SourceError extends Error {}

const MAX_FINDERS = 3;
const FIND_MS = 240_000;

/** Adds, finds and reads the sources of the notes. A job goes on when the list or the panel is closed. */
export class SourceShelf {
  private readonly jobs = new Map<string, ShelfJob[]>();
  private readonly moves: Move[] = [];          // every rename, for jobs that started before it
  private readonly listeners = new Set<(docPath: string) => void>();
  private readonly lifetime = new AbortController();
  /** The text of files in the vault that are slow to read. */
  private readonly texts = new Map<string, { mtime: number; text: string }>();

  constructor(private readonly deps: ShelfDeps) {
    deps.store.onChange((docPath) => this.emit(docPath));
  }

  known(docPath: string): readonly C.NoteSource[] {
    return this.deps.store.known(docPath);
  }

  /** As `known`, also before anything has read them. */
  list(docPath: string): Promise<readonly C.NoteSource[]> {
    return this.deps.store.list(docPath);
  }

  job(docPath: string): ShelfJob | null {
    return this.jobs.get(docPath)?.at(-1) ?? null;
  }

  /** Called with the path of a note when its sources or its jobs have changed. */
  onChange(cb: (docPath: string) => void): () => void {
    this.listeners.add(cb);
    return () => void this.listeners.delete(cb);
  }

  close(): void {
    this.lifetime.abort();
  }

  /** `from` is a note or a folder. */
  renameDoc(from: string, to: string): void {
    if (from === '' || from === to) return;
    const move = renaming(from, to);
    this.moves.push(move);
    for (const [docPath, jobs] of [...this.jobs]) {
      const target = move(docPath);
      if (target === docPath) continue;
      this.jobs.delete(docPath);
      this.jobs.set(target, [...this.jobs.get(target) ?? [], ...jobs]);
      this.emit(docPath);
      this.emit(target);
    }
    for (const [path, entry] of [...this.texts]) {
      const target = move(path);
      if (target === path) continue;
      this.texts.delete(path);
      this.texts.set(target, entry);
    }
  }

  /** True if somebody could search. */
  canFind(): boolean {
    return finderCandidates(this.deps.settings(), undefined, this.deps.canSearch).length > 0;
  }

  // --------------------------------------------------------------------------------------- reading

  /** What goes along with a question: what is turned on and can be read. */
  async load(docPath: string): Promise<LoadedSource[]> {
    const sources = (await this.deps.store.list(docPath)).filter(({ off }) => !off);
    const loaded = await Promise.all(sources.map(async (source) => {
      try {
        const text = source.kind === 'note' ? await this.readNote(source.ref) : await this.deps.store.text(source);
        return text?.trim() ? [{ source, text }] : [];
      } catch (e) {
        console.error('Side-Ask: could not read a source', e);
        return [];
      }
    }));
    return loaded.flat();
  }

  /** The text of a note, a PDF or another file in the vault. Null if it is gone. */
  async readNote(path: string): Promise<string | null> {
    const since = this.moves.length;
    const { vault } = this.deps.app;
    const file = vault.getFileByPath(path);
    if (!file) return null;
    if (file.extension.toLowerCase() === 'md') return (await this.deps.docs.read?.(path))?.text ?? null;
    const known = this.texts.get(path);
    if (known?.mtime === file.stat.mtime) return known.text;
    const bytes = new Uint8Array(await vault.readBinary(file));
    const text = file.extension.toLowerCase() === 'pdf' ? await readPdf(file.name, bytes) : decodeText(bytes);
    if (text) this.texts.set(this.moved(path, since), { mtime: file.stat.mtime, text });
    return text;
  }

  // ---------------------------------------------------------------------------------------- adding

  /** `link` as the user has typed or pasted it. */
  addLink(docPath: string, link: string): Promise<C.NoteSource> {
    const url = toUrl(link);
    if (!url) return Promise.reject(new SourceError('This is not a link to a web page.'));
    if (this.has(docPath, 'link', url)) return Promise.reject(new SourceError('This page is a source of this note already.'));
    return this.run(docPath, `Reading ${new URL(url).hostname}…`, async (signal, _, at) => {
      const page = await this.read(url, { signal, allowPrivate: true });
      return this.keep(at(), { kind: 'link', name: page.title, ref: page.url }, page.text, signal);
    });
  }

  addNote(docPath: string, file: TFile): Promise<C.NoteSource> {
    const since = this.moves.length;
    const ref = file.path;
    const name = file.extension.toLowerCase() === 'md' ? file.basename : file.name;
    return this.run(docPath, `Reading ${file.name}…`, async (signal, _, at) => {
      const text = await this.readNote(ref);
      signal.throwIfAborted();
      if (!text?.trim()) throw new SourceError(`“${file.name}” has no text that Side-Ask can read.`);
      return this.keep(at(), { kind: 'note', name, ref: this.moved(ref, since) }, null, signal);
    });
  }

  addFile(docPath: string, file: File): Promise<C.NoteSource> {
    return this.run(docPath, `Reading ${file.name}…`, async (signal, _, at) => {
      const read = await readFile(file);
      signal.throwIfAborted();
      if (read.file.kind !== 'text') throw new SourceError(`“${read.file.name}” is a picture. Attach it to a question instead.`);
      return this.keep(at(), { kind: 'file', name: read.file.name, ref: '' }, new TextDecoder().decode(read.bytes), signal);
    });
  }

  /**
   * Has a model look for pages, reads them, and adds those that speak of what is wanted. The chosen model
   * searches if it can, and otherwise another one of the user. Resolves to what was added.
   */
  find(docPath: string, wanted: string, chosen?: C.ModelRef): Promise<C.NoteSource[]> {
    const candidates = finderCandidates(this.deps.settings(), chosen, this.deps.canSearch).slice(0, MAX_FINDERS);
    if (candidates.length === 0) return Promise.reject(new SourceError('Searching needs a Claude, Codex or Antigravity subscription. You can still add links yourself.'));
    return this.run(docPath, 'Searching the web…', async (signal, tell, at) => {
      let last: unknown = null;
      for (const ref of candidates) {
        const who = this.deps.describe(ref);
        tell(`${who} is searching the web…`);
        const known = this.known(at()).filter(({ kind }) => kind === 'link').map((source) => source.ref);
        let answer = '';
        try {
          const title = at().split('/').at(-1)!.replace(/\.\w+$/, '');
          const limit = AbortSignal.any([signal, AbortSignal.timeout(FIND_MS)]);
          await this.deps.stream(ref, finderRequest(wanted, title, known, ref), limit, (delta) => { answer += delta; });
        } catch (e) {
          signal.throwIfAborted();
          console.error('Side-Ask: a search failed', e);
          last = e;                      // another account may still have quota
          continue;
        }
        signal.throwIfAborted();
        const links = readLinks(answer, known);
        if (links.length === 0) continue;
        tell(`Reading ${links.length} ${links.length === 1 ? 'page' : 'pages'}…`);
        const pages = await Promise.all(links.map(({ url, title }) => this.read(url, { signal, allowPrivate: false }).then((page) => ({
          ...page,
          // Some searches give links that lead there only for a while.
          url: page.landed ?? page.url, title: (page.isFileName && title) || page.title,
        })).catch((e: unknown) => {
          if (!(e instanceof FetchError)) console.error('Side-Ask: could not read a page that was found', e);
          return null;
        })));
        signal.throwIfAborted();
        const added: C.NoteSource[] = [];
        for (const page of pages) {
          signal.throwIfAborted();
          if (!page || added.length >= MAX_FOUND || !fits(`${page.title}\n${page.text}`, wanted) || this.has(at(), 'link', page.url)) continue;
          try {
            added.push(await this.keep(at(), { kind: 'link', name: page.title, ref: page.url, foundBy: who }, page.text, signal));
          } catch (e) {
            signal.throwIfAborted();
            if (added.length === 0) throw e;                         // no room
            break;
          }
        }
        signal.throwIfAborted();
        if (added.length > 0) return added;
      }
      if (last instanceof Error) throw new SourceError(`The search failed. ${last.message}`);
      throw new SourceError('No page was found that can be read and fits. Try other words, or add a link yourself.');
    });
  }

  setOff(docPath: string, id: string, off: boolean): Promise<void> {
    return this.deps.store.setOff(docPath, id, off);
  }

  remove(docPath: string, id: string): Promise<() => Promise<void>> {
    return this.deps.store.remove(docPath, id);
  }

  /** The URL or the path in the vault as it is now. */
  refOf(docPath: string, source: C.SourceRef): string {
    return this.known(docPath).find(({ id }) => id === source.id)?.ref ?? source.ref;
  }

  // ----------------------------------------------------------------------------------------- jobs

  private read(link: string, o: FetchOptions): Promise<PageText> {
    return (this.deps.readPage ?? readPage)(link, o);
  }

  private has(docPath: string, kind: C.NoteSource['kind'], ref: string): boolean {
    return this.known(docPath).some((source) => source.kind === kind && source.ref === ref);
  }

  private keep(
    docPath: string, source: Pick<C.NoteSource, 'kind' | 'name' | 'ref' | 'foundBy'>, text: string | null, signal: AbortSignal,
  ): Promise<C.NoteSource> {
    // Check before saving so stopping past the abortable read never adds the source.
    signal.throwIfAborted();
    // The store's own messages are for the user.
    return this.deps.store.add(docPath, source, text === null ? null : text.replace(/\r\n?/g, '\n'));
  }

  private moved(path: string, since: number): string {
    return this.moves.slice(since).reduce((at, move) => move(at), path);
  }

  private async run<T>(
    docPath: string, text: string, work: (signal: AbortSignal, tell: (text: string) => void, at: () => string) => Promise<T>,
  ): Promise<T> {
    const abort = new AbortController();
    const since = this.moves.length;
    const at = (): string => this.moved(docPath, since);
    const job: ShelfJob = { text, stop: () => abort.abort() };
    this.jobs.set(docPath, [...this.jobs.get(docPath) ?? [], job]);
    this.emit(docPath);
    try {
      return await work(AbortSignal.any([abort.signal, this.lifetime.signal]), (next) => {
        job.text = next;
        this.emit(at());
      }, at);
    } catch (e) {
      throw abort.signal.aborted ? new SourceError('Stopped.') : e;
    } finally {
      const current = at();
      const rest = (this.jobs.get(current) ?? []).filter((other) => other !== job);
      if (rest.length > 0) this.jobs.set(current, rest);
      else this.jobs.delete(current);
      this.emit(current);
    }
  }

  private emit(docPath: string): void {
    for (const listener of [...this.listeners]) listener(docPath);
  }
}

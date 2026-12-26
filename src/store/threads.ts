import { createHash } from 'node:crypto';
import type { DataAdapter } from 'obsidian';
import type * as C from '../contracts';
import { isAttachmentLike, storedName } from '../core/attachments';
import { moveLinks, renaming } from '../core/moves';
import type { Move } from '../core/moves';

const DEBOUNCE_MS = 500;
/** A folder that is renamed comes as one rename for each of its notes. */
const RELINK_MS = 1000;
const RELINK_TRIES = 3;
const GITIGNORE_CONTENT = '*\n';

interface DocThreadsFile {
  docPath: string;
  threads: C.Thread[];
}

interface ThreadIndexFile {
  version: 1;
  docs: Record<string, C.ThreadSummary[]>;
}

interface PendingDocSave {
  threadsById: Map<string, C.Thread>;
  timer: ReturnType<typeof setTimeout> | null;
  waiters: Array<{ resolve: () => void; reject: (err: unknown) => void }>;
  flushing: boolean;
}

function joinPath(base: string, name: string): string {
  if (!base) return name;
  return base.endsWith('/') ? `${base}${name}` : `${base}/${name}`;
}

function baseName(filePath: string): string {
  const idx = filePath.lastIndexOf('/');
  return idx === -1 ? filePath : filePath.slice(idx + 1);
}

function docHashPrefix(docPath: string): string {
  return createHash('sha1').update(docPath, 'utf8').digest('hex').slice(0, 16);
}

export function summarizeThread(t: C.Thread): C.ThreadSummary {
  const summary: C.ThreadSummary = {
    id: t.id,
    docPath: t.docPath,
    title: t.title,
    createdAt: t.createdAt,
    updatedAt: t.updatedAt,
    messageCount: t.messages.length,
  };
  if (t.tab !== undefined) summary.tab = t.tab;
  if (t.lastModel) {
    summary.lastModel = { ...t.lastModel };
  }
  return summary;
}

function sortSummaries(summaries: C.ThreadSummary[]): C.ThreadSummary[] {
  return [...summaries].sort((a, b) => b.updatedAt - a.updatedAt);
}

function cloneThread(thread: C.Thread): C.Thread {
  return JSON.parse(JSON.stringify(thread)) as C.Thread;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isThreadLike(v: unknown): v is C.Thread {
  if (!isRecord(v)) return false;
  return (
    typeof v.id === 'string' &&
    typeof v.docPath === 'string' &&
    typeof v.title === 'string' &&
    typeof v.createdAt === 'number' &&
    typeof v.updatedAt === 'number' &&
    Array.isArray(v.messages)
  );
}

/** Leaves out what is damaged inside a thread, so that the rest of it can still be read. */
function repair(thread: C.Thread): C.Thread {
  if (thread.tab !== undefined && !Number.isFinite(thread.tab)) delete thread.tab;
  thread.messages = thread.messages.filter((m: unknown) =>
    isRecord(m) && typeof m.id === 'string' && (m.role === 'user' || m.role === 'assistant') && typeof m.text === 'string');
  for (const message of thread.messages) {
    if (message.annotations) message.annotations = [message.annotations].flat().filter(isAnnotationLike);
    if (message.attachments) message.attachments = [message.attachments].flat().filter(isAttachmentLike);
  }
  return thread;
}

function isAnnotationLike(a: unknown): a is C.Annotation {
  return isRecord(a) && [a.id, a.text, a.prefix, a.suffix].every((part) => typeof part === 'string') && typeof a.start === 'number'
    && (a.note === undefined || typeof a.note === 'string');
}

function isThreadSummaryLike(v: unknown): v is C.ThreadSummary {
  if (!isRecord(v)) return false;
  return (
    typeof v.id === 'string' &&
    typeof v.docPath === 'string' &&
    typeof v.title === 'string' &&
    typeof v.createdAt === 'number' &&
    typeof v.updatedAt === 'number' &&
    typeof v.messageCount === 'number'
  );
}

function parseDocFile(raw: string): DocThreadsFile | null {
  try {
    const parsed = JSON.parse(raw);
    if (!isRecord(parsed) || typeof parsed.docPath !== 'string' || !Array.isArray(parsed.threads)) {
      return null;
    }
    const threads: C.Thread[] = [];
    for (const item of parsed.threads) {
      if (!isThreadLike(item)) return null;
      threads.push(repair(item));
    }
    return { docPath: parsed.docPath, threads };
  } catch {
    return null;
  }
}

function parseIndexFile(raw: string): ThreadIndexFile | null {
  try {
    const parsed = JSON.parse(raw);
    if (!isRecord(parsed) || parsed.version !== 1 || !isRecord(parsed.docs)) {
      return null;
    }
    const docs: Record<string, C.ThreadSummary[]> = {};
    for (const [docPath, list] of Object.entries(parsed.docs)) {
      if (!Array.isArray(list)) return null;
      const summaries: C.ThreadSummary[] = [];
      for (const item of list) {
        if (!isThreadSummaryLike(item)) return null;
        summaries.push(item);
      }
      docs[docPath] = sortSummaries(summaries);
    }
    return { version: 1, docs };
  } catch {
    return null;
  }
}

export class ThreadStore {
  private readonly adapter: DataAdapter;
  private readonly baseDir: string;
  private readonly gitignorePath: string;
  private readonly indexPath: string;
  private readonly filesDir: string;

  private dirVerified = false;
  private ensurePromise: Promise<void> | null = null;
  private readonly fileQueues = new Map<string, Promise<unknown>>();
  private readonly pendingSaves = new Map<string, PendingDocSave>();
  private readonly activeFlushes = new Set<Promise<void>>();
  /** Renames that are not done yet. Until then a thread is at neither path for sure, so everybody else waits. */
  private moving: Promise<void> | null = null;
  /** Renames that the threads of other notes do not follow on the disk yet. Whoever reads them sees the new paths. */
  private readonly renames: Array<{ from: string; move: Move }> = [];
  private relinkTimer: ReturnType<typeof setTimeout> | null = null;
  private relinking: Promise<void> = Promise.resolve();
  private failedRelinks = 0;

  constructor(adapter: DataAdapter, baseDir: string) {
    this.adapter = adapter;
    this.baseDir = baseDir.replace(/\/+$/, '');
    this.gitignorePath = joinPath(this.baseDir, '.gitignore');
    this.indexPath = joinPath(this.baseDir, 'index.json');
    this.filesDir = joinPath(this.baseDir, 'files');
  }

  private docFilePath(docPath: string): string {
    return joinPath(this.baseDir, `${docHashPrefix(docPath)}.json`);
  }

  private enqueueFile<T>(filePath: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.fileQueues.get(filePath) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const tail = next.then(
      () => undefined,
      () => undefined,
    );
    this.fileQueues.set(filePath, tail);
    void tail.then(() => {
      if (this.fileQueues.get(filePath) === tail) {
        this.fileQueues.delete(filePath);
      }
    });
    return next;
  }

  private async runAdapterOp<T>(op: () => Promise<T>): Promise<T> {
    try {
      return await op();
    } catch (err) {
      this.dirVerified = false;
      throw err;
    }
  }

  /**
   * Ensures baseDir and baseDir/.gitignore exist before any JSON write.
   * Refuses to allow any JSON write if creating or verifying .gitignore fails.
   */
  private async ensureDir(): Promise<void> {
    if (this.dirVerified) return;
    if (this.ensurePromise) {
      await this.ensurePromise;
      return;
    }

    const work = (async () => {
      try {
        if (!(await this.adapter.exists(this.baseDir))) {
          await this.adapter.mkdir(this.baseDir);
        }
        if (!(await this.adapter.exists(this.gitignorePath))) {
          await this.adapter.write(this.gitignorePath, GITIGNORE_CONTENT);
        }
        const confirmed = await this.adapter.exists(this.gitignorePath);
        if (!confirmed) {
          throw new Error(`Failed to verify ${this.gitignorePath} before writing thread data.`);
        }
        this.dirVerified = true;
      } catch (err) {
        this.dirVerified = false;
        throw err;
      } finally {
        this.ensurePromise = null;
      }
    })();

    this.ensurePromise = work;
    await work;
  }

  /** The folder with its .gitignore is there. Rejects if it cannot be made, and then nothing may be written. */
  ready(): Promise<void> {
    return this.ensureDir();
  }

  private async safeWrite(filePath: string, data: string): Promise<void> {
    await this.ensureDir();
    await this.runAdapterOp(() => this.adapter.write(filePath, data));
  }

  private async safeRemove(filePath: string): Promise<void> {
    await this.runAdapterOp(async () => {
      if (await this.adapter.exists(filePath)) {
        await this.adapter.remove(filePath);
      }
    });
  }

  private async quarantineCorrupt(filePath: string): Promise<void> {
    const target = `${filePath}.corrupt-${Date.now()}`;
    await this.ensureDir();
    await this.runAdapterOp(async () => {
      if (await this.adapter.exists(filePath)) {
        await this.adapter.rename(filePath, target);
      }
    });
  }

  /** Rejects if the file cannot be read now. That says nothing about what is in it, so it stays where it is. */
  private async readDocThreads(docPath: string, quarantineOnCorrupt: boolean): Promise<C.Thread[]> {
    const filePath = this.docFilePath(docPath);
    const exists = await this.runAdapterOp(() => this.adapter.exists(filePath));
    if (!exists) return [];

    const raw = await this.runAdapterOp(() => this.adapter.read(filePath));
    const parsed = parseDocFile(raw);
    if (!parsed) {
      if (quarantineOnCorrupt) {
        await this.quarantineCorrupt(filePath);
      }
      return [];
    }
    for (const { move } of this.renames) for (const thread of parsed.threads) moveLinks(thread, move);
    return parsed.threads;
  }

  private async listDocFiles(): Promise<string[]> {
    const dirExists = await this.runAdapterOp(() => this.adapter.exists(this.baseDir));
    if (!dirExists) return [];

    const listed = await this.runAdapterOp(() => this.adapter.list(this.baseDir));
    return listed.files.flatMap((entry) => {
      const name = baseName(entry);
      if (name === 'index.json' || !name.endsWith('.json') || name.includes('.corrupt-')) {
        return [];
      }
      return [entry.includes('/') ? entry : joinPath(this.baseDir, name)];
    });
  }

  /** `isWhole` is false if a file could not be read. Such an index must not be kept, or those threads stay hidden. */
  private async scanDocFilesForIndex(): Promise<{ index: ThreadIndexFile; isWhole: boolean }> {
    const docs: Record<string, C.ThreadSummary[]> = {};
    let isWhole = true;
    for (const fullPath of await this.listDocFiles()) {
      let raw: string;
      try {
        raw = await this.runAdapterOp(() => this.adapter.read(fullPath));
      } catch (err) {
        // A file that is gone by now is missing for good reason.
        if (await this.runAdapterOp(() => this.adapter.exists(fullPath))) {
          console.error('Side-Ask: could not read a file with side questions', err);
          isWhole = false;
        }
        continue;
      }
      const parsed = parseDocFile(raw);
      if (!parsed) {
        await this.quarantineCorrupt(fullPath);
        continue;
      }
      if (parsed.threads.length > 0) {
        docs[parsed.docPath] = sortSummaries(parsed.threads.map(summarizeThread));
      }
    }
    return { index: { version: 1, docs }, isWhole };
  }

  private async readOrRebuildIndex(persistRebuild: boolean): Promise<{ index: ThreadIndexFile; isWhole: boolean }> {
    const indexExists = await this.runAdapterOp(() => this.adapter.exists(this.indexPath));
    if (indexExists) {
      let raw: string | null = null;
      try {
        raw = await this.runAdapterOp(() => this.adapter.read(this.indexPath));
      } catch {
        // Fall through to rebuild.
      }
      const index = raw === null ? null : parseIndexFile(raw);
      if (index) return { index, isWhole: true };
      if (raw !== null) await this.quarantineCorrupt(this.indexPath);
    } else {
      const dirExists = await this.runAdapterOp(() => this.adapter.exists(this.baseDir));
      if (!dirExists) {
        return { index: { version: 1, docs: {} }, isWhole: true };
      }
    }

    const rebuilt = await this.scanDocFilesForIndex();
    if (persistRebuild && rebuilt.isWhole && (indexExists || Object.keys(rebuilt.index.docs).length > 0)) {
      await this.safeWrite(this.indexPath, JSON.stringify(rebuilt.index, null, 2));
    }
    return rebuilt;
  }

  /**
   * The threads are written by now, and the index only repeats what they say. If it cannot be brought up to date,
   * it goes: the next one who needs it builds it again. An old one would hide threads for good.
   */
  private updateIndexEntries(updates: Array<{ docPath: string; summaries: C.ThreadSummary[] | null }>): Promise<void> {
    return this.enqueueFile(this.indexPath, async () => {
      const { index, isWhole } = await this.readOrRebuildIndex(false);
      if (!isWhole) return this.safeRemove(this.indexPath);
      for (const { docPath, summaries } of updates) {
        if (!summaries || summaries.length === 0) {
          delete index.docs[docPath];
        } else {
          index.docs[docPath] = sortSummaries(summaries);
        }
      }
      try {
        await this.safeWrite(this.indexPath, JSON.stringify(index, null, 2));
      } catch (err) {
        console.error('Side-Ask: could not write the list of side questions', err);
        await this.safeRemove(this.indexPath);
      }
    });
  }

  private flushDocSave(docPath: string): Promise<void> {
    const pending = this.pendingSaves.get(docPath);
    if (!pending || pending.flushing) return Promise.resolve();

    if (pending.timer !== null) {
      clearTimeout(pending.timer);
      pending.timer = null;
    }

    pending.flushing = true;
    const threadsToSave = new Map(pending.threadsById);
    const waiters = pending.waiters.splice(0, pending.waiters.length);
    pending.threadsById.clear();
    this.pendingSaves.delete(docPath);

    if (threadsToSave.size === 0) {
      pending.flushing = false;
      for (const w of waiters) w.resolve();
      return Promise.resolve();
    }

    const filePath = this.docFilePath(docPath);
    const task = (async () => {
      try {
        let summaries: C.ThreadSummary[] = [];
        await this.enqueueFile(filePath, async () => {
          const existing = await this.readDocThreads(docPath, true);
          const byId = new Map<string, C.Thread>();
          for (const t of existing) {
            byId.set(t.id, t);
          }
          for (const [id, t] of threadsToSave) {
            byId.set(id, cloneThread(t));
          }
          const merged = Array.from(byId.values());
          const payload: DocThreadsFile = { docPath, threads: merged };
          await this.safeWrite(filePath, JSON.stringify(payload, null, 2));
          summaries = sortSummaries(merged.map(summarizeThread));
        });
        await this.updateIndexEntries([{ docPath, summaries }]);
        pending.flushing = false;
        for (const w of waiters) w.resolve();
      } catch (err) {
        pending.flushing = false;
        for (const w of waiters) w.reject(err);
        throw err;
      }
    })();

    this.activeFlushes.add(task);
    void task.then(
      () => this.activeFlushes.delete(task),
      () => this.activeFlushes.delete(task),
    );
    return task;
  }

  private async settled(): Promise<void> {
    while (this.moving) await this.moving;                           // another one may have come meanwhile
  }

  async list(docPath: string): Promise<C.ThreadSummary[]> {
    await this.settled();
    if (this.activeFlushes.size > 0) {
      await Promise.allSettled(Array.from(this.activeFlushes));
    }
    const { index } = await this.enqueueFile(this.indexPath, () => this.readOrRebuildIndex(true));
    const diskSummaries = index.docs[docPath] ?? [];
    const pending = this.pendingSaves.get(docPath);
    if (!pending || pending.threadsById.size === 0) {
      return diskSummaries.map((s) => ({ ...s, ...(s.lastModel ? { lastModel: { ...s.lastModel } } : {}) }));
    }
    const byId = new Map<string, C.ThreadSummary>();
    for (const s of diskSummaries) {
      byId.set(s.id, s);
    }
    for (const [id, t] of pending.threadsById) {
      byId.set(id, summarizeThread(t));
    }
    return sortSummaries(Array.from(byId.values()));
  }

  /** The threads of all notes, including those that are not written yet. */
  async everywhere(): Promise<C.ThreadSummary[]> {
    await this.settled();
    if (this.activeFlushes.size > 0) {
      await Promise.allSettled(Array.from(this.activeFlushes));
    }
    const { index } = await this.enqueueFile(this.indexPath, () => this.readOrRebuildIndex(true));
    const byId = new Map(Object.values(index.docs).flat().map((summary) => [summary.id, summary]));
    for (const { threadsById } of this.pendingSaves.values()) {
      for (const [id, thread] of threadsById) byId.set(id, summarizeThread(thread));
    }
    return Array.from(byId.values());
  }

  /** Every thread of a note with its messages, including those that are not written yet. */
  async all(docPath: string): Promise<C.Thread[]> {
    await this.settled();
    const stored = await this.enqueueFile(this.docFilePath(docPath), () => this.readDocThreads(docPath, true));
    const byId = new Map(stored.map((thread) => [thread.id, thread]));
    for (const [id, thread] of this.pendingSaves.get(docPath)?.threadsById ?? []) byId.set(id, thread);
    return Array.from(byId.values(), cloneThread);
  }

  async get(docPath: string, id: string): Promise<C.Thread | null> {
    await this.settled();
    const pending = this.pendingSaves.get(docPath);
    const pendingThread = pending?.threadsById.get(id);
    if (pendingThread) {
      return cloneThread(pendingThread);
    }

    const filePath = this.docFilePath(docPath);
    const threads = await this.enqueueFile(filePath, () => this.readDocThreads(docPath, true));
    const found = threads.find((t) => t.id === id);
    return found ? cloneThread(found) : null;
  }

  save(thread: C.Thread): Promise<void> {
    const copy = cloneThread(thread);
    const docPath = copy.docPath;
    let pending = this.pendingSaves.get(docPath);
    if (!pending) {
      pending = {
        threadsById: new Map(),
        timer: null,
        waiters: [],
        flushing: false,
      };
      this.pendingSaves.set(docPath, pending);
    }

    pending.threadsById.set(copy.id, copy);

    if (pending.timer !== null) {
      clearTimeout(pending.timer);
    }

    return new Promise<void>((resolve, reject) => {
      pending!.waiters.push({ resolve, reject });
      pending!.timer = setTimeout(() => {
        pending!.timer = null;
        void this.settled().then(() => this.flushDocSave(docPath)).catch(() => {
          // Rejection is already forwarded to every waiter in pending.waiters.
        });
      }, DEBOUNCE_MS);
    });
  }

  async remove(docPath: string, id: string): Promise<void> {
    await this.settled();
    const pending = this.pendingSaves.get(docPath);
    const gone: C.Thread[] = [];
    if (pending) {
      const unwritten = pending.threadsById.get(id);
      if (unwritten) gone.push(unwritten);
      pending.threadsById.delete(id);
      if (pending.threadsById.size === 0) {
        if (pending.timer !== null) {
          clearTimeout(pending.timer);
          pending.timer = null;
        }
        const waiters = pending.waiters.splice(0, pending.waiters.length);
        this.pendingSaves.delete(docPath);
        for (const w of waiters) w.resolve();
      }
    }

    const filePath = this.docFilePath(docPath);
    let changed = false;
    let remainingSummaries: C.ThreadSummary[] | null = null;
    await this.enqueueFile(filePath, async () => {
      const existing = await this.readDocThreads(docPath, true);
      const next = existing.filter((t) => t.id !== id);
      if (next.length === existing.length) return;
      gone.push(...existing.filter((t) => t.id === id));
      changed = true;
      if (next.length === 0) {
        await this.safeRemove(filePath);
        remainingSummaries = null;
      } else {
        const payload: DocThreadsFile = { docPath, threads: next };
        await this.safeWrite(filePath, JSON.stringify(payload, null, 2));
        remainingSummaries = sortSummaries(next.map(summarizeThread));
      }
    });

    if (changed) {
      await this.updateIndexEntries([{ docPath, summaries: remainingSummaries }]);
    }
    await this.removeFiles(gone);
  }

  // ------------------------------------------------------------------------------------ attachments

  /** Below the folder of the threads, so that the same .gitignore keeps them out of Git. */
  async saveFile(ref: C.AttachmentRef, bytes: Uint8Array): Promise<void> {
    await this.ensureDir();
    const path = joinPath(this.filesDir, storedName(ref));
    await this.runAdapterOp(async () => {
      if (!(await this.adapter.exists(this.filesDir))) await this.adapter.mkdir(this.filesDir);
      await this.adapter.writeBinary(path, bytes.slice().buffer);
    });
  }

  /** Null if it is gone. */
  async readFile(ref: C.AttachmentRef): Promise<Uint8Array | null> {
    const path = joinPath(this.filesDir, storedName(ref));
    return await this.adapter.exists(path) ? new Uint8Array(await this.adapter.readBinary(path)) : null;
  }

  fileUrl(ref: C.AttachmentRef): string {
    return this.adapter.getResourcePath(joinPath(this.filesDir, storedName(ref)));
  }

  /** Never rejects: a file that stays behind must not bring its thread back. */
  async removeFiles(threads: Iterable<C.Thread>): Promise<void> {
    const refs = [...threads].flatMap(({ messages }) => messages.flatMap(({ attachments }) => attachments ?? []));
    for (const name of new Set(refs.map(storedName))) {
      try {
        const path = joinPath(this.filesDir, name);
        if (await this.adapter.exists(path)) await this.adapter.remove(path);
      } catch (e) {
        console.error('Side-Ask: could not delete an attachment', e);
      }
    }
  }

  /** One after the other: with A to B to C, the second move must find what the first one wrote. */
  renameDoc(from: string, to: string): Promise<void> {
    if (from === to) return Promise.resolve();
    this.renames.push({ from, move: renaming(from, to) });
    if (this.relinkTimer !== null) clearTimeout(this.relinkTimer);
    this.relinkTimer = setTimeout(() => void this.relink(), RELINK_MS);
    const move = (this.moving ?? Promise.resolve()).then(() => this.move(from, to));
    const moving = move.catch(() => undefined).then(() => {
      if (this.moving === moving) this.moving = null;
    });
    this.moving = moving;
    return move;
  }

  /**
   * Writes the new paths into the threads that quote or cite a renamed note. Never rejects. What fails is tried again
   * a few times, but not for ever: a new note may have the old name by then, with quotes of its own.
   */
  private relink(): Promise<void> {
    if (this.relinkTimer !== null) clearTimeout(this.relinkTimer);
    this.relinkTimer = null;
    this.relinking = this.relinking.then(async () => {
      await this.settled();
      const count = this.renames.length;
      if (count === 0) return;
      const old = this.renames.map(({ from }) => JSON.stringify(from).slice(1, -1));
      let hasFailed = false;
      const failed = (err: unknown): void => {
        console.error('Side-Ask: could not bring quotes of a renamed note up to date', err);
        hasFailed = true;
      };
      const paths = await this.listDocFiles().catch((err: unknown) => (failed(err), []));
      for (const filePath of paths) {
        await this.enqueueFile(filePath, async () => {
          if (!(await this.runAdapterOp(() => this.adapter.exists(filePath)))) return;
          const raw = await this.runAdapterOp(() => this.adapter.read(filePath));
          const parsed = old.some((path) => raw.includes(path)) ? parseDocFile(raw) : null;
          if (!parsed) return;
          let isChanged = false;
          for (const { move } of this.renames) {
            for (const thread of parsed.threads) if (moveLinks(thread, move)) isChanged = true;
          }
          if (isChanged) await this.safeWrite(filePath, JSON.stringify(parsed, null, 2));
        }).catch(failed);
      }
      if (hasFailed && ++this.failedRelinks < RELINK_TRIES) {
        this.relinkTimer ??= setTimeout(() => void this.relink(), RELINK_MS);
        return;
      }
      this.failedRelinks = 0;
      this.renames.splice(0, count);
    });
    return this.relinking;
  }

  private async move(from: string, to: string): Promise<void> {
    await this.writePending();

    const { index } = await this.enqueueFile(this.indexPath, () => this.readOrRebuildIndex(false));
    const folderPrefix = from.endsWith('/') ? from : `${from}/`;
    const matchingPaths = Object.keys(index.docs).filter(
      (docPath) => docPath === from || (from !== '' && docPath.startsWith(folderPrefix)),
    );
    if (matchingPaths.length === 0) return;
    const newPathOf = renaming(from, to);

    const indexUpdates: Array<{ docPath: string; summaries: C.ThreadSummary[] | null }> = [];
    const errors: unknown[] = [];

    // One note that fails must not keep the others of its folder back.
    for (const oldPath of matchingPaths) {
      try {
        await this.moveDoc(oldPath, newPathOf(oldPath), indexUpdates);
      } catch (err) {
        errors.push(err);
      }
    }

    // Also after an error: the index has to say where the threads are now.
    if (indexUpdates.length > 0) {
      await this.updateIndexEntries(indexUpdates);
    }
    if (errors.length > 0) throw errors[0];
  }

  /** Adds to `indexUpdates` what is done, step by step. */
  private async moveDoc(
    oldPath: string,
    newPath: string,
    indexUpdates: Array<{ docPath: string; summaries: C.ThreadSummary[] | null }>,
  ): Promise<void> {
    const oldFile = this.docFilePath(oldPath);
    const newFile = this.docFilePath(newPath);

    // What the messages say about the renamed note follows when they are read.
    const movedThreads = await this.enqueueFile(oldFile, async () => {
      const threads = await this.readDocThreads(oldPath, true);
      return threads.map((t) => ({ ...cloneThread(t), docPath: newPath }));
    });

    if (movedThreads.length === 0) {
      indexUpdates.push({ docPath: oldPath, summaries: null });
      return;
    }

    const mergedSummaries = await this.enqueueFile(newFile, async () => {
      const targetExisting = await this.readDocThreads(newPath, true);
      const byId = new Map<string, C.Thread>();
      for (const t of targetExisting) {
        byId.set(t.id, t);
      }
      for (const t of movedThreads) {
        const prev = byId.get(t.id);
        if (!prev || t.updatedAt > prev.updatedAt) {
          byId.set(t.id, t);
        }
      }
      const merged = Array.from(byId.values());
      const payload: DocThreadsFile = { docPath: newPath, threads: merged };
      await this.safeWrite(newFile, JSON.stringify(payload, null, 2));
      return sortSummaries(merged.map(summarizeThread));
    });
    indexUpdates.push({ docPath: newPath, summaries: mergedSummaries });

    if (oldFile !== newFile) {
      await this.enqueueFile(oldFile, async () => {
        await this.safeRemove(oldFile);
      });
      indexUpdates.push({ docPath: oldPath, summaries: null });
    }
  }

  async deleteOrphaned(existingDocPaths: Set<string>): Promise<number> {
    await this.flush();                 // also waits for renames

    const { index } = await this.enqueueFile(this.indexPath, () => this.readOrRebuildIndex(false));
    const orphanedDocPaths = Object.keys(index.docs).filter(
      (docPath) => docPath !== '' && !existingDocPaths.has(docPath),
    );
    if (orphanedDocPaths.length === 0) return 0;

    let deletedCount = 0;
    const indexUpdates: Array<{ docPath: string; summaries: C.ThreadSummary[] | null }> = [];

    for (const docPath of orphanedDocPaths) {
      const filePath = this.docFilePath(docPath);
      const count = await this.enqueueFile(filePath, async () => {
        const existing = await this.readDocThreads(docPath, true);
        await this.safeRemove(filePath);
        await this.removeFiles(existing);
        return existing.length > 0 ? existing.length : (index.docs[docPath]?.length ?? 0);
      });
      deletedCount += count;
      indexUpdates.push({ docPath, summaries: null });
    }

    if (indexUpdates.length > 0) {
      await this.updateIndexEntries(indexUpdates);
    }
    return deletedCount;
  }

  async flush(): Promise<void> {
    await this.settled();
    await this.writePending();
    if (this.renames.length > 0) await this.relink();
  }

  private async writePending(): Promise<void> {
    let firstError: unknown;
    let hasError = false;
    while (this.pendingSaves.size > 0 || this.activeFlushes.size > 0 || this.fileQueues.size > 0) {
      const docPaths = Array.from(this.pendingSaves.keys());
      const flushPromises = [
        ...Array.from(this.activeFlushes),
        ...docPaths.map((docPath) => this.flushDocSave(docPath)),
      ];
      const results = await Promise.allSettled(flushPromises);
      for (const r of results) {
        if (r.status === 'rejected' && !hasError) {
          hasError = true;
          firstError = r.reason;
        }
      }
      await Promise.all(Array.from(this.fileQueues.values()));
    }
    if (hasError) {
      throw firstError;
    }
  }
}

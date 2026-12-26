import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { normalizePath, TFile } from 'obsidian';
import type { App } from 'obsidian';
import type { CopyFormat } from '../artifacts/copy';
import { noteTitle } from './export';

/** A file that Side-Ask has written, and what stood in it then. */
interface Written { path: string; hash: string }
/** `keep`: the copy is written again after every change that a model makes. `pictures`: files of the vault by their name in the artifact. */
interface Entry { keep?: boolean; files: Partial<Record<CopyFormat, Written>>; pictures?: Record<string, string> }

export interface Saved { file: TFile; isNew: boolean; /** The earlier copy, if the user has changed it. It stays as it is. */ left?: string }

const hashOf = (data: Uint8Array | string): string => createHash('sha256').update(data).digest('hex');

/** Writes copies of artifacts into the vault, and never over something that the user has changed. */
export class Copies {
  private entries: Map<string, Entry> | null = null;
  private saving: Promise<void> = Promise.resolve();
  private writing: Promise<unknown> = Promise.resolve();

  /** `stateFile` is outside of the vault. */
  constructor(private readonly app: App, private readonly stateFile: string) {}

  async isKept(id: string): Promise<boolean> {
    return (await this.load()).get(id)?.keep === true;
  }

  async keep(id: string, isOn: boolean): Promise<void> {
    const entry = await this.entry(id);
    if (isOn) entry.keep = true;
    else delete entry.keep;
    this.save();
  }

  /** Where the copy goes the first time: next to the note, or where new notes go if there is none. */
  folderFor(docPath: string): string {
    const { vault, fileManager } = this.app;
    const parent = docPath ? vault.getFileByPath(docPath)?.parent?.path : undefined;
    return parent ?? fileManager.getNewFileParent(docPath).path;
  }

  /** One after the other, so that two copies never look for a free name at the same time. */
  write(id: string, format: CopyFormat, title: string, docPath: string, data: string | ArrayBuffer): Promise<Saved> {
    const next = this.writing.then(() => this.writeNow(id, format, title, docPath, data));
    this.writing = next.catch(() => {});
    return next;
  }

  private async writeNow(id: string, format: CopyFormat, title: string, docPath: string, data: string | ArrayBuffer): Promise<Saved> {
    const { vault } = this.app;
    const entry = await this.entry(id);
    const before = entry.files[format];
    const hash = hashOf(typeof data === 'string' ? data : new Uint8Array(data));
    const old = before && vault.getFileByPath(before.path);
    if (old) {
      let isOurs = false;
      if (typeof data === 'string') {
        await vault.process(old, (now) => { isOurs = hashOf(now) === before.hash; return isOurs ? data : now; });
      } else {
        isOurs = hashOf(new Uint8Array(await vault.readBinary(old))) === before.hash;
        if (isOurs) await vault.modifyBinary(old, data);
      }
      if (isOurs) {
        entry.files[format] = { path: old.path, hash };
        this.save();
        return { file: old, isNew: false };
      }
    }
    const place = await this.freePath(this.folderFor(docPath), noteTitle(title, 'Artifact'), format);
    const file = typeof data === 'string' ? await vault.create(place, data) : await vault.createBinary(place, data);
    entry.files[format] = { path: file.path, hash };
    this.save();
    return { file, isNew: true, ...(old && { left: old.path }) };
  }

  /** A link to a picture of an artifact, which is copied to where the attachments of the note go. */
  async picture(id: string, name: string, file: string, notePath: string): Promise<TFile | null> {
    const { vault, fileManager } = this.app;
    const entry = await this.entry(id);
    const known = entry.pictures?.[name];
    const there = known ? vault.getFileByPath(known) : null;
    if (there) return there;
    const data = await readFile(file).catch(() => null);
    if (!data) return null;
    const place = await fileManager.getAvailablePathForAttachment(`picture-${name.slice(0, 8)}${path.extname(file)}`, notePath);
    const made = await vault.createBinary(place, new Uint8Array(data).buffer);
    entry.pictures = { ...entry.pictures, [name]: made.path };
    this.save();
    return made;
  }

  /** A copy, or a folder with some in it, has another path now. */
  rename(from: string, to: string): void {
    const moved = (at: string): string => (at === from ? to : at.startsWith(`${from}/`) ? to + at.slice(from.length) : at);
    void this.load().then((entries) => {
      let isMoved = false;
      const move = (at: string): string => { const next = moved(at); isMoved ||= next !== at; return next; };
      for (const { files, pictures } of entries.values()) {
        for (const one of Object.values(files)) one.path = move(one.path);
        for (const [name, at] of Object.entries(pictures ?? {})) pictures![name] = move(at);
      }
      if (isMoved) this.save();
    });
  }

  /** Until everything is on the disk. */
  async close(): Promise<void> {
    await this.writing;
    await this.saving;
  }

  private async freePath(folder: string, name: string, extension: string): Promise<string> {
    for (let n = 1; ; n++) {
      const at = normalizePath(`${folder}/${name}${n > 1 ? ` ${n}` : ''}.${extension}`);
      if (!(await this.app.vault.adapter.exists(at))) return at;
    }
  }

  private async entry(id: string): Promise<Entry> {
    const entries = await this.load();
    let entry = entries.get(id);
    if (!entry) entries.set(id, entry = { files: {} });
    return entry;
  }

  private async load(): Promise<Map<string, Entry>> {
    if (this.entries) return this.entries;
    let found: [string, Entry][] = [];
    try {
      const raw = JSON.parse(await readFile(this.stateFile, 'utf8')) as Record<string, Entry>;
      found = Object.entries(raw).filter(([, one]) => typeof one?.files === 'object' && one.files !== null
        && Object.values(one.files).every((file) => typeof file?.path === 'string' && typeof file.hash === 'string'));
    } catch (e) {
      if (existsSync(this.stateFile)) console.error('Side-Ask: could not read where the copies of artifacts are', e);
    }
    return this.entries ??= new Map(found);              // another call may have been faster
  }

  private save(): void {
    const text = JSON.stringify(Object.fromEntries(this.entries!), null, 1);
    this.saving = this.saving.then(async () => {
      const next = `${this.stateFile}.new`;
      await mkdir(path.dirname(this.stateFile), { recursive: true });
      await writeFile(next, text);
      await rename(next, this.stateFile);
    }).catch((e: unknown) => console.error('Side-Ask: could not note where the copies of artifacts are', e));
  }
}

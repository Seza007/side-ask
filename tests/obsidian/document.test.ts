import { MarkdownView, TFile } from 'obsidian';
import type { App, Plugin, View, WorkspaceLeaf } from 'obsidian';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VIEW_TYPE } from '../../src/contracts';
import type * as C from '../../src/contracts';
import { DocumentTracker } from '../../src/obsidian/document';

/** Just enough of a workspace with several windows. The active leaf is the one used last. */
class Fake {
  readonly main = { name: 'main' } as unknown as Window;
  readonly popout = { name: 'popout' } as unknown as Window;
  readonly files = new Map<string, TFile>();
  readonly disk = new Map<string, string>();
  leaves: WorkspaceLeaf[] = [];
  active: WorkspaceLeaf | null = null;
  private clock = 0;
  private readonly handlers = new Map<string, ((...args: never[]) => unknown)[]>();

  private readonly on = (name: string, cb: (...args: never[]) => unknown): object => {
    this.handlers.set(name, [...this.handlers.get(name) ?? [], cb]);
    return {};
  };

  readonly app = {
    workspace: {
      leftSplit: {}, rightSplit: {}, layoutReady: true, on: this.on,
      onLayoutReady: (cb: () => void) => cb(),
      iterateAllLeaves: (cb: (leaf: WorkspaceLeaf) => void) => this.leaves.forEach(cb),
      getLeavesOfType: (type: string) => this.leaves.filter((leaf) => leaf.view.getViewType() === type),
      getMostRecentLeaf: () => this.active,
      getActiveViewOfType: () => this.active?.view ?? null,
    },
    vault: {
      on: this.on, getFileByPath: (path: string) => this.files.get(path) ?? null,
      cachedRead: async (file: TFile) => this.disk.get(file.path) ?? '',
    },
    metadataCache: { getFileCache: () => null },
  } as unknown as App;

  file(path: string, text: string): TFile {
    const file = Object.assign(new TFile(), { path, basename: path.replace(/\.\w+$/, ''), extension: path.split('.').at(-1) });
    this.files.set(path, file);
    this.disk.set(path, text);
    return file;
  }

  open(win: Window, file: TFile | null, live?: string): WorkspaceLeaf {
    const leaf = { getContainer: () => ({ win }), getRoot: () => ({}), getViewState: () => ({}) } as unknown as WorkspaceLeaf;
    const view = file ? new MarkdownView(leaf) : {} as View;
    const text = live ?? (file && this.disk.get(file.path)) ?? '';
    Object.assign(view, {
      leaf, file, containerEl: { isShown: () => true, contains: () => false },
      getViewType: () => (file ? 'markdown' : VIEW_TYPE), getMode: () => 'source',
      editor: { getValue: () => text, getCursor: () => ({ line: 0, ch: 0 }) },
    });
    leaf.view = view;
    this.leaves.push(leaf);
    return leaf;
  }

  use(leaf: WorkspaceLeaf): void {
    this.active = Object.assign(leaf, { activeTime: ++this.clock });
    this.emit('active-leaf-change', leaf);
  }

  move(leaf: WorkspaceLeaf, win: Window): void {
    leaf.getContainer = () => ({ win }) as ReturnType<WorkspaceLeaf['getContainer']>;
    this.emit('layout-change');
  }

  close(leaf: WorkspaceLeaf): void {
    this.leaves = this.leaves.filter((other) => other !== leaf);
    this.emit('layout-change');
  }

  emit(name: string, ...args: unknown[]): void {
    for (const cb of this.handlers.get(name) ?? []) cb(...args as never[]);
  }
}

const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
const paths = (fn: { mock: { calls: [C.DocSnapshot][] } }): string[] => fn.mock.calls.map(([snap]) => snap.path);

describe('DocumentTracker with several windows', () => {
  let f: Fake;
  let docs: DocumentTracker;
  let a: TFile;
  let b: TFile;
  let inMain: WorkspaceLeaf;
  let inPopout: WorkspaceLeaf;
  const mainSeen = vi.fn<(snap: C.DocSnapshot) => void>();
  const popoutSeen = vi.fn<(snap: C.DocSnapshot) => void>();
  const anySeen = vi.fn<(snap: C.DocSnapshot) => void>();

  beforeEach(async () => {
    f = new Fake();
    vi.stubGlobal('window', f.main);
    a = f.file('a.md', 'alpha');
    b = f.file('b.md', 'beta');
    f.file('c.md', 'gamma');
    inMain = f.open(f.main, a);
    inPopout = f.open(f.popout, b);
    docs = new DocumentTracker(f.app, { registerMarkdownPostProcessor: () => {} } as unknown as Plugin);
    docs.onload();
    f.use(inMain);
    docs.current(f.popout);
    await docs.refresh(f.popout);
    await settle();
    docs.onChange(mainSeen, f.main);
    docs.onChange(popoutSeen, f.popout);
    docs.onChange(anySeen);
    for (const seen of [mainSeen, popoutSeen, anySeen]) seen.mockClear();
  });

  afterEach(() => vi.unstubAllGlobals());

  it('keeps the note of each window, and defaults to the window used last', async () => {
    expect(docs.current(f.main).path).toBe('a.md');
    expect(docs.current(f.popout).path).toBe('b.md');
    expect(docs.current().path).toBe('a.md');
    f.use(inPopout);
    await settle();
    expect(docs.current().path).toBe('b.md');
    expect(docs.current(f.main).path).toBe('a.md');
    expect(mainSeen).not.toHaveBeenCalled();
    expect(popoutSeen).not.toHaveBeenCalled();
    expect(paths(anySeen)).toEqual(['b.md']);
  });

  it('tells only the listeners of the window whose note changed', async () => {
    f.use(f.open(f.popout, f.files.get('c.md')!));
    await settle();
    expect(paths(popoutSeen)).toEqual(['c.md']);
    expect(mainSeen).not.toHaveBeenCalled();
  });

  it('notices a file opened in a leaf that is not active', async () => {
    Object.assign(inPopout.view, { file: f.files.get('c.md') });
    f.emit('layout-change');
    await settle();
    expect(paths(popoutSeen)).toEqual(['c.md']);
    expect(docs.current().path).toBe('a.md');
  });

  it('pins each window on its own and follows a rename', async () => {
    docs.pin('b.md', f.popout);
    expect(docs.pinnedPath(f.popout)).toBe('b.md');
    expect(docs.pinnedPath(f.main)).toBeNull();
    f.use(f.open(f.popout, f.files.get('c.md')!));
    await settle();
    expect(docs.current(f.popout).path).toBe('b.md');
    f.files.delete('b.md');
    f.files.set('z.md', Object.assign(b, { path: 'z.md', basename: 'z' }));
    f.emit('rename', b, 'b.md');
    await settle();
    expect(docs.pinnedPath(f.popout)).toBe('z.md');
    f.files.delete('z.md');
    f.emit('delete', b);
    expect(docs.pinnedPath(f.popout)).toBeNull();
  });

  it('lets a window that holds only Side-Ask follow the window used last', async () => {
    f.open(f.popout, null);
    f.close(inPopout);
    await settle();
    expect(paths(popoutSeen)).toEqual(['a.md']);
    f.use(f.open(f.main, f.files.get('c.md')!));
    await settle();
    expect(paths(popoutSeen)).toEqual(['a.md', 'c.md']);
  });

  it('follows a note that is dragged to another window', async () => {
    f.close(inPopout);
    f.open(f.main, f.files.get('c.md')!);
    f.move(inMain, f.popout);
    await settle();
    expect(docs.current(f.popout).path).toBe('a.md');
    expect(docs.current(f.main).path).toBe('c.md');
  });

  it('forgets a closed window', async () => {
    f.use(inPopout);
    await settle();
    f.leaves = [inMain];
    f.active = inMain;
    f.emit('window-close', { win: null }, f.popout);
    await settle();
    expect(docs.current().path).toBe('a.md');
    popoutSeen.mockClear();
    docs.pin('c.md', f.popout);
    docs.onChange(popoutSeen, f.popout);
    await settle();
    expect(popoutSeen).not.toHaveBeenCalled();
    const { states, listeners } = docs as unknown as { states: Map<Window, unknown>; listeners: Map<Window, unknown> };
    expect([...states.keys()]).toEqual([f.main]);
    expect([...listeners.keys()]).toEqual([f.main]);
  });

  it('reads any note: live text first, then the disk', async () => {
    f.close(inPopout);
    f.open(f.popout, b, 'beta, not saved');
    expect(await docs.read('b.md')).toMatchObject({ kind: 'markdown', text: 'beta, not saved' });
    expect(await docs.read('c.md')).toMatchObject({ path: 'c.md', text: 'gamma' });
    f.file('d.pdf', '');
    expect(await docs.read('d.pdf')).toMatchObject({ kind: 'pdf', title: 'd', text: '' });
    expect(await docs.read('gone.md')).toBeNull();
  });
});

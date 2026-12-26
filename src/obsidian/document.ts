import { Component, MarkdownView, Notice, TFile, View } from 'obsidian';
import type { App, MarkdownPostProcessorContext, Plugin, WorkspaceLeaf } from 'obsidian';
import { ARTIFACT_VIEW_TYPE, VIEW_TYPE } from '../contracts';
import type * as C from '../contracts';
import { hashText, newId } from '../core/ids';
import { locate } from '../core/locate';

const NO_DOCUMENT: C.DocSnapshot = { path: '', title: '', kind: 'none', text: '', hash: hashText(''), headings: [] };

/**
 * Rendered sections of reading views and embeds. Line numbers are not kept here, because they
 * change while the element stays: ask `getSectionInfo` each time.
 */
const sections = new WeakMap<Node, MarkdownPostProcessorContext>();

/** Current 1-based lines of a rendered section, or null if it is not a section of that note. */
export function sectionRange(el: HTMLElement, docPath: string): C.SourceRange | null {
  const ctx = sections.get(el);
  if (!ctx || ctx.sourcePath !== docPath) return null;           // an embed has its own line numbers
  const info = ctx.getSectionInfo(el);
  return info && { startLine: info.lineStart + 1, endLine: info.lineEnd + 1 };
}

/** The file a leaf shows, also when Obsidian has not loaded the leaf yet. */
export function leafPath(leaf: WorkspaceLeaf): string | undefined {
  const file = fileOf(leaf.view);
  if (file) return file.path;
  const path = leaf.getViewState().state?.file;
  return typeof path === 'string' ? path : undefined;
}

/** Loaded Markdown views of a note, the most recently used one first. */
export function markdownViews(app: App, docPath: string): MarkdownView[] {
  const recent = app.workspace.getMostRecentLeaf();
  return app.workspace.getLeavesOfType('markdown')
    .sort((a, b) => Number(b === recent) - Number(a === recent))
    .map((leaf) => leaf.view)
    .filter((view): view is MarkdownView => view instanceof MarkdownView && view.file?.path === docPath);
}

/** Text including unsaved edits. In reading mode the hidden editor may be out of date. */
export function viewText(view: MarkdownView): string {
  return view.getMode() === 'source' ? view.editor.getValue() : view.getViewData();
}

/** The window a leaf is in, also when Obsidian has not loaded the leaf yet. */
export function windowOf(leaf: WorkspaceLeaf): Window {
  return leaf.getContainer()?.win ?? leaf.view.containerEl.ownerDocument.defaultView ?? window;
}

/** The window in use. The active leaf comes first, because the most recent one is never in a sidebar. */
export function currentWindow({ workspace }: App): Window {
  const leaf = workspace.getActiveViewOfType(View)?.leaf ?? workspace.getMostRecentLeaf();
  return leaf ? windowOf(leaf) : window;
}

/** Leaves in the main area of one or every window, without Side-Ask. Those in sight come first, then the last used. */
export function contentLeaves({ workspace }: App, win?: Window): WorkspaceLeaf[] {
  const { leftSplit, rightSplit } = workspace;
  const leaves: WorkspaceLeaf[] = [];
  workspace.iterateAllLeaves((leaf) => {
    const root = leaf.getRoot();
    if (root === leftSplit || root === rightSplit || leaf.view.getViewType() === VIEW_TYPE) return;
    if (!win || windowOf(leaf) === win) leaves.push(leaf);
  });
  const shown = (leaf: WorkspaceLeaf): number => Number(leaf.view.containerEl.isShown());
  const used = (leaf: WorkspaceLeaf): number => (leaf as { activeTime?: number }).activeTime ?? 0;     // undocumented
  return leaves.sort((a, b) => shown(b) - shown(a) || used(b) - used(a));
}

/** Slides and documents are made from a note, so side questions stay with that note while one is in use. */
const holdsNotes = (leaf: WorkspaceLeaf): boolean => leaf.view.getViewType() !== ARTIFACT_VIEW_TYPE;

type Listener = (snap: C.DocSnapshot) => void;

interface WindowState {
  /** The last leaf that held a document; clicking Side-Ask or another side panel keeps it. */
  leaf: WorkspaceLeaf | null;
  pinned: string | null;
  snap: C.DocSnapshot;
  announced: string;
  reads: number;
}

/**
 * Follows the document of every window on its own. A window that holds nothing but Side-Ask has no
 * document, so it goes along with the window in which a document was used last.
 */
export class DocumentTracker extends Component implements C.DocumentSource {
  private readonly states = new Map<Window, WindowState>();
  private readonly listeners = new Map<Window, Set<Listener>>();
  /** Late callers must not bring one of these back. `Window.closed` turns true too late for that. */
  private readonly closed = new WeakSet<Window>();
  /** For callers that name no window. */
  private readonly globalListeners = new Set<Listener>();
  private globalAnnounced = identity(NO_DOCUMENT, null);
  /** Where a document was used last. */
  private activeWin: Window = window;    // `rootSplit.win` is the same, but missing while Obsidian starts

  constructor(
    private readonly app: App,
    private readonly plugin: Plugin,
  ) {
    super();
  }

  override onload(): void {
    const { workspace, vault } = this.app;

    this.plugin.registerMarkdownPostProcessor((el, ctx) => { sections.set(el, ctx); });
    if (workspace.layoutReady) {
      // Enabled while notes are open: their sections were rendered without the processor above.
      for (const { view } of workspace.getLeavesOfType('markdown')) {
        if (view instanceof MarkdownView && view.getMode() === 'preview') view.previewMode.rerender(true);
      }
    }

    this.registerEvent(workspace.on('active-leaf-change', (leaf) => this.follow(leaf)));
    this.registerEvent(workspace.on('file-open', () => {
      this.follow(workspace.getActiveViewOfType(View)?.leaf ?? null);
      this.reconcile();
    }));
    this.registerEvent(workspace.on('layout-change', () => this.reconcile()));
    // Obsidian has already cleared `win` of the first argument.
    this.registerEvent(workspace.on('window-close', (_, win) => this.forget(win)));
    this.registerEvent(vault.on('delete', (file) => {
      let unpinned = false;
      for (const state of this.states.values()) {
        if (state.pinned === null || !isWithin(state.pinned, file.path)) continue;
        state.pinned = null;
        unpinned = true;
      }
      if (unpinned) new Notice('The pinned note was deleted. Side-Ask follows the active note again.');
      this.updateAll();
    }));
    this.registerEvent(vault.on('rename', (file, oldPath) => {
      for (const state of this.states.values()) {
        if (state.pinned !== null && isWithin(state.pinned, oldPath)) {
          state.pinned = file.path + state.pinned.slice(oldPath.length);
        }
      }
      this.updateAll();
    }));

    workspace.onLayoutReady(() => {
      this.activeWin = this.recentWindow();
      this.state(this.activeWin);
      this.reconcile();
      this.updateAll();
    });
  }

  override onunload(): void {
    this.states.clear();
    this.listeners.clear();
    this.globalListeners.clear();
  }

  /** Up to date for an open note. For a note that is only on disk: as of the last refresh. */
  current(win: Window = this.activeWin): C.DocSnapshot {
    const state = this.state(win);
    state.snap = this.readNow(win, this.target(win)) ?? state.snap;
    return state.snap;
  }

  async refresh(win: Window = this.activeWin): Promise<C.DocSnapshot> {
    const state = this.state(win);
    const read = ++state.reads;
    const file = this.target(win);
    const snap = this.readNow(win, file) ?? this.markdownSnapshot(file!, await this.app.vault.cachedRead(file!));
    if (read === state.reads) {
      state.snap = snap;
      this.announce(win, state);
    }
    return snap;
  }

  /** Any file, whichever window it is open in. Null if it does not exist. */
  async read(docPath: string): Promise<C.DocSnapshot | null> {
    const file = this.app.vault.getFileByPath(docPath);
    if (!file) return null;
    if (kindOf(file) !== 'markdown') return this.nameOnly(file);
    const view = markdownViews(this.app, docPath)[0];
    return this.markdownSnapshot(file, view ? viewText(view) : await this.app.vault.cachedRead(file), view);
  }

  /** Called when another document (or name, or pin state) applies, not on every edit. */
  onChange(cb: Listener, win?: Window): () => void {
    if (!win) {
      this.globalListeners.add(cb);
      return () => { this.globalListeners.delete(cb); };
    }
    let listeners = this.listeners.get(win);
    if (!listeners) {
      listeners = new Set();
      if (!this.closed.has(win)) this.listeners.set(win, listeners);
    }
    listeners.add(cb);
    return () => {
      listeners.delete(cb);
      if (listeners.size === 0 && this.listeners.get(win) === listeners) this.listeners.delete(win);
    };
  }

  pin(path: string | null, win: Window = this.activeWin): void {
    this.state(win).pinned = path;
    this.update(win);
  }

  pinnedPath(win: Window = this.activeWin): string | null {
    return this.state(win).pinned;
  }

  /** The leaf whose document a window is about, unless one is pinned. */
  documentLeaf(win: Window = this.activeWin): WorkspaceLeaf | null {
    // Only a window without a document of its own looks elsewhere.
    return this.state(win).leaf ?? this.state(this.activeWin).leaf;
  }

  /** Reads the selection of the document in use, which need not be the pinned one. */
  captureSelection(win: Window = this.activeWin): C.QuoteRef | null {
    const view = this.selectionView(win);
    const file = fileOf(view);
    if (!view || !file) return null;

    if (view instanceof MarkdownView) {
      const snap = this.markdownSnapshot(file, viewText(view), view);
      if (view.getMode() === 'source') {
        const text = view.editor.getSelection();
        if (text.trim()) {
          const from = view.editor.getCursor('from');
          const to = view.editor.getCursor('to');
          // A selection that ends before the first character of a line does not include that line.
          const endLine = to.ch === 0 && to.line > from.line ? to.line : to.line + 1;
          return quote(snap, text, { startLine: from.line + 1, endLine });
        }
      }
      // Reading view, or a rendered block in Live Preview.
      const selected = domSelection(view);
      return selected && quote(snap, selected.text, renderedRange(selected, snap));
    }

    if (kindOf(file) !== 'pdf') return null;
    const selected = domSelection(view);
    if (!selected) return null;
    const pages = selected.ends.map(pageOf).filter((page) => page > 0);
    return {
      id: newId(), docPath: file.path, text: selected.text,
      ...(pages.length > 0 && { page: Math.min(...pages) }),
    };
  }

  // ------------------------------------------------------------------------------------ following

  /** The state is made when a window is first asked about, and goes when the window closes. */
  private state(win: Window): WindowState {
    let state = this.states.get(win);
    if (!state) {
      state = { leaf: null, pinned: null, snap: NO_DOCUMENT, announced: identity(NO_DOCUMENT, null), reads: 0 };
      if (!this.closed.has(win)) {
        state.leaf = contentLeaves(this.app, win).find(holdsNotes) ?? null;
        this.states.set(win, state);
      }
    }
    return state;
  }

  private forget(win: Window): void {
    this.closed.add(win);
    this.states.delete(win);
    this.listeners.delete(win);
    if (this.activeWin !== win) return;
    this.activeWin = this.recentWindow();
    this.update(this.activeWin);
  }

  private recentWindow(): Window {
    const leaf = contentLeaves(this.app)[0];
    return leaf ? windowOf(leaf) : window;
  }

  /** Makes a leaf the document of its window, if it is one that holds documents. */
  private follow(leaf: WorkspaceLeaf | null): void {
    if (!leaf || leaf.view.getViewType() === VIEW_TYPE || !holdsNotes(leaf)) return;
    const { leftSplit, rightSplit } = this.app.workspace;
    const root = leaf.getRoot();
    // Outline, backlinks and the like report a file too, but they are not the document.
    if ((root === leftSplit || root === rightSplit) && !(leaf.view instanceof MarkdownView)) return;
    this.activeWin = windowOf(leaf);
    this.state(this.activeWin).leaf = leaf;
    this.update(this.activeWin);
  }

  /** After leaves were closed or moved, or a file was opened in a leaf that is not the active one. */
  private reconcile(): void {
    const open = new Set<WorkspaceLeaf>();
    this.app.workspace.iterateAllLeaves((leaf) => { open.add(leaf); });
    for (const [win, state] of this.states) {
      if (!state.leaf || !open.has(state.leaf) || windowOf(state.leaf) !== win) {
        state.leaf = contentLeaves(this.app, win).find(holdsNotes) ?? null;
      }
    }
    // Its last document may have been closed or moved away.
    if (!this.state(this.activeWin).leaf) this.activeWin = this.recentWindow();
    for (const [win, state] of this.states) {
      if ((this.target(win)?.path ?? '') !== state.snap.path) this.update(win);
    }
  }

  /** Runs after all handlers of the current event, so that a rename has moved the threads first. */
  private update(win: Window): void {
    const windows = [win];
    if (win === this.activeWin) {
      for (const [other, state] of this.states) if (other !== win && !state.leaf) windows.push(other);
    }
    for (const each of windows) {
      void Promise.resolve()
        .then(() => this.refresh(each))
        .catch((error: unknown) => console.error('Side-Ask: could not read the note', error));
    }
  }

  private updateAll(): void {
    for (const win of this.states.keys()) this.update(win);
  }

  private announce(win: Window, state: WindowState): void {
    const now = identity(state.snap, state.pinned);
    if (now !== state.announced) {
      state.announced = now;
      for (const listener of [...this.listeners.get(win) ?? []]) listener(state.snap);
    }
    if (win === this.activeWin && now !== this.globalAnnounced) {
      this.globalAnnounced = now;
      for (const listener of [...this.globalListeners]) listener(state.snap);
    }
  }

  // -------------------------------------------------------------------------------------- reading

  private target(win: Window): TFile | null {
    const { pinned } = this.state(win);
    return (pinned === null ? null : this.app.vault.getFileByPath(pinned)) ?? fileOf(this.documentLeaf(win)?.view);
  }

  /** Null if the text must be read from disk. */
  private readNow(win: Window, file: TFile | null): C.DocSnapshot | null {
    if (!file) return NO_DOCUMENT;
    if (kindOf(file) !== 'markdown') return this.nameOnly(file);
    const own = this.documentLeaf(win)?.view;
    const views = markdownViews(this.app, file.path);
    const view = own instanceof MarkdownView && own.file === file
      ? own : views.find(({ leaf }) => windowOf(leaf) === win) ?? views[0];
    return view ? this.markdownSnapshot(file, viewText(view), view) : null;
  }

  private nameOnly(file: TFile): C.DocSnapshot {
    return { ...NO_DOCUMENT, path: file.path, title: file.basename, kind: kindOf(file) };
  }

  private markdownSnapshot(file: TFile, text: string, view?: MarkdownView): C.DocSnapshot {
    const headings = this.app.metadataCache.getFileCache(file)?.headings ?? [];
    const known = [...this.states.values()].find(({ snap }) => snap.text === text)?.snap.hash;
    return {
      path: file.path,
      title: file.basename,
      kind: 'markdown',
      text,
      hash: known ?? hashText(text),
      headings: headings.map((h) => ({ level: h.level, text: h.heading, line: h.position.start.line + 1 })),
      ...(view?.getMode() === 'source' && { cursorLine: view.editor.getCursor('head').line + 1 }),
    };
  }

  // ------------------------------------------------------------------------------------ selection

  private selectionView(win: Window): View | null {
    const sel = win.getSelection();
    if (sel && !sel.isCollapsed) {
      const { anchorNode, focusNode } = sel;
      let found: View | null = null;
      this.app.workspace.iterateAllLeaves((leaf) => {
        if (found || leaf.view.getViewType() === VIEW_TYPE || !holdsNotes(leaf) || windowOf(leaf) !== win) return;
        const { containerEl } = leaf.view;
        if (containerEl.contains(anchorNode) || containerEl.contains(focusNode)) found = leaf.view;
      });
      if (found) return found;
    }
    return this.documentLeaf(win)?.view ?? null;
  }
}

/** What the panel shows of a document. Equal means that there is nothing to announce. */
function identity(snap: C.DocSnapshot, pinned: string | null): string {
  return JSON.stringify([snap.kind, snap.path, snap.title, pinned]);
}

function fileOf(view: View | null | undefined): TFile | null {
  const file = (view as { file?: unknown } | null | undefined)?.file;
  return file instanceof TFile ? file : null;
}

function kindOf(file: TFile): 'markdown' | 'pdf' | 'other' {
  const extension = file.extension.toLowerCase();
  return extension === 'md' ? 'markdown' : extension === 'pdf' ? 'pdf' : 'other';
}

/** Whether `path` is that file, or lies in that folder. */
function isWithin(path: string, fileOrFolder: string): boolean {
  return path === fileOrFolder || path.startsWith(fileOrFolder + '/');
}

function quote(snap: C.DocSnapshot, text: string, range: C.SourceRange | undefined): C.QuoteRef {
  const heading = range && snap.headings.findLast((h) => h.line <= range.startLine)?.text;
  return {
    id: newId(), docPath: snap.path, text, docHash: snap.hash,
    ...(range && { range }),
    ...(heading && { heading }),
  };
}

interface DomSelection { text: string; ends: Node[] }

/** The selection in the view's own window, if it touches the view. */
function domSelection(view: View): DomSelection | null {
  const selection = view.containerEl.ownerDocument.defaultView?.getSelection();
  const text = selection?.toString() ?? '';
  if (!selection || !text.trim()) return null;
  const ends = [selection.anchorNode, selection.focusNode]
    .filter((node): node is Node => node !== null && view.containerEl.contains(node));
  return ends.length > 0 ? { text, ends } : null;
}

function renderedRange({ text, ends }: DomSelection, snap: C.DocSnapshot): C.SourceRange | undefined {
  const found = ends.map((node) => rangeAt(node, snap.path)).filter((range) => range !== null);
  if (found.length === 0) {
    // Without a hint only the same words will do; a similar passage elsewhere would mislead.
    const match = locate(text, undefined, snap.text);
    return match && match.score >= 0.99 ? match.range : undefined;
  }
  const rough: C.SourceRange = {
    startLine: Math.min(...found.map((range) => range.startLine)),
    endLine: Math.max(...found.map((range) => range.endLine)),
  };
  const match = locate(text, rough, snap.text)?.range;
  return match && match.startLine >= rough.startLine && match.endLine <= rough.endLine ? match : rough;
}

function rangeAt(node: Node, docPath: string): C.SourceRange | null {
  for (let at: Node | null = node; at; at = at.parentNode) {
    const range = sectionRange(at as HTMLElement, docPath);
    if (range) return range;
  }
  return null;
}

function pageOf(node: Node): number {
  // `instanceof Element` is false for nodes of a pop-out window.
  const el = node.nodeType === 1 ? node as Element : node.parentElement;
  return Number(el?.closest('.page[data-page-number]')?.getAttribute('data-page-number') ?? 0);
}

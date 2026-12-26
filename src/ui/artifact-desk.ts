import { execFileSync } from 'node:child_process';
import { accessSync, constants, readdirSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { Component, FileSystemAdapter, FuzzySuggestModal, Notice, View } from 'obsidian';
import type { App, TFile, WorkspaceLeaf } from 'obsidian';
import { COPY_FORMATS, docCopy, pageCopy, placePictures } from '../artifacts/copy';
import type { CopyFormat } from '../artifacts/copy';
import { Runtime } from '../artifacts/runtime';
import { ArtifactService } from '../artifacts/service';
import type { ArtifactInfo, ArtifactKind, Gathered, GatherOptions } from '../artifacts/service';
import { ARTIFACT_VIEW_TYPE, STUDIO } from '../contracts';
import type * as C from '../contracts';
import { estimateTokens } from '../core/context';
import { buildPath, findBinary } from '../core/env';
import { hashText, newId } from '../core/ids';
import { resolveModel } from '../core/settings';
import { Copies } from '../obsidian/copies';
import type { Saved } from '../obsidian/copies';
import { contentLeaves, currentWindow, windowOf } from '../obsidian/document';
import type { DocumentTracker } from '../obsidian/document';
import { formatSources } from '../core/prompt';
import { asksToFind, searchWords } from '../core/find';
import { pickPassages } from '../core/passages';
import { noteMaterial, textMaterial } from '../obsidian/material';
import type { SourceShelf } from '../sources/shelf';
import { ArtifactView } from './artifact-view';
import type { ArtifactHost } from './artifact-view';
import { noticeWithButton } from './controls';
import { KINDS } from './make-form';
import type { MakeChoice, MakeContext, MakeDraft } from './make-form';
import { MakeModal } from './make-modal';
import { withoutThinking } from './model-picker';
import { exportPage } from './page-export';
import { guardPages } from './page-frame';

export interface DeskHost {
  readonly app: App;
  readonly settings: C.PluginSettings;
  readonly docs: DocumentTracker;
  readonly sources: SourceShelf;
  saveSettings(): Promise<void>;
  refreshModels(subscriptionId: string): Promise<void>;
  /** Sends one question to a model and reads the whole answer. */
  stream(ref: C.ModelRef, request: Omit<C.ChatRequest, 'modelId' | 'effort'>, signal: AbortSignal, onText: (delta: string) => void): Promise<{ cut: boolean }>;
}

/** An answer that slides, a document or a page are made of. */
export interface AnswerSource { question: string; answer: string }

const LISTEN_MS = 5000;
const MIN_NODE = [22, 18];
const MAX_TITLE = 70;
/** Tokens for all sources together, when something is made and when it is changed. */
const SOURCES_ROOM = 40_000;
const CHANGE_ROOM = 10_000;

/** Opens slides, documents and pages in tabs of their own, has models write them, and shows what agents make. */
export class ArtifactDesk extends Component implements ArtifactHost {
  readonly artifacts: ArtifactService;
  readonly vaultId: string;
  readonly copies: Copies;
  readonly drafts: ArtifactHost['drafts'] = new Map();
  readonly draft: MakeDraft;
  private readonly runtime: Runtime;
  private node: string | null = null;
  private unguard: () => void = () => {};

  constructor(private readonly host: DeskHost) {
    super();
    const { app } = host;
    const root = dataRoot();
    // A free topic comes first there, so the note goes along only if it is asked to.
    this.draft = { kind: 'slides', text: '', model: null, withSource: false, withSources: true, find: false, save: host.settings.saveArtifacts };
    // The folder of the vault names it. Two copies of a vault must not share what they remember.
    const { adapter } = app.vault;
    this.vaultId = hashText(adapter instanceof FileSystemAdapter ? adapter.getBasePath() : app.vault.getName()).slice(0, 16);
    this.runtime = new Runtime({ root: path.join(root, 'open-artifacts'), findNode: () => this.findNode() });
    this.copies = new Copies(app, path.join(root, 'vaults', `${this.vaultId}-copies.json`));
    this.artifacts = new ArtifactService({
      runtime: this.runtime,
      stateFile: path.join(root, 'vaults', `${this.vaultId}.json`),
      home: process.env.OPEN_ARTIFACTS_HOME || path.join(homedir(), '.agents', 'open-artifacts'),
      workspace: path.join(homedir(), 'OpenArtifacts'),
      ask: (ref, { system, user }, onText, signal) => {
        const flatPromptWithSystem = `<system>\n${system}\n</system>\n\n${user}`;
        return host.stream(ref, {
          requestId: newId(), system, turns: [{ role: 'user', content: user }],
          flatPrompt: user, flatPromptWithSystem, estimatedTokens: estimateTokens(flatPromptWithSystem),
        }, signal, onText);
      },
      model: () => this.usualModel(),
      models: () => this.models(),
      gather: (doc, request, options, signal, tell) => this.gather(doc, request, options, signal, tell),
      searchFor: (request) => (asksToFind(request) ? searchWords(request) || null : null),
      modelOf: (id) => {
        const ref = this.models().refs.get(id);
        return ref ? withoutThinking(host.settings, ref) : null;
      },
      written: (id) => void this.refreshCopy(id),
      show: (artifact, isNew) => {
        if (isNew && !host.settings.openNewArtifacts) return;
        this.show(artifact, { isNew }).catch((e: unknown) => console.error('Side-Ask: could not show an artifact', e));
      },
    });
  }

  get settings(): C.PluginSettings {
    return this.host.settings;
  }

  /** The program that agents start to get the same slides, documents and pages. */
  get launcher(): { node: string; script: string } | null {
    const node = this.runtime.isInstalled ? this.findNode() : null;
    return node ? { node, script: this.runtime.launcher } : null;
  }

  override onload(): void {
    this.unguard = guardPages(this.artifacts, this.vaultId);
    // Nothing is started just to listen. Once an agent has started the program, listening costs little.
    this.registerInterval(window.setInterval(() => {
      const { artifacts, host: { settings } } = this;
      if (settings.openNewArtifacts && artifacts.state === 'off' && artifacts.isRunning) artifacts.ready().catch(() => { /* the pane tells it */ });
    }, LISTEN_MS));
  }

  override onunload(): void {
    this.unguard();
  }

  settingsChanged(): void {
    // A model whose account is gone or turned off is not chosen any more.
    const isThere = (ref: C.ModelRef): boolean => this.settings.subscriptions.some(({ id, enabled }) => id === ref.subscriptionId && enabled !== false);
    if (this.draft.model && !isThere(this.draft.model)) this.draft.model = null;
    for (const draft of this.drafts.values()) if (draft.model && !isThere(draft.model)) delete draft.model;
    for (const view of this.views()) view.settingsChanged();
  }

  // --------------------------------------------------------------------------------------- showing

  /** The first page of Studio, in a tab of its own. An artifact that is open stays open. */
  async openStudio(win: Window = currentWindow(this.host.app)): Promise<void> {
    const { workspace } = this.host.app;
    const leaf = this.leaves(win).find((one) => idIn(one) === null) ?? this.place(win);
    await leaf.setViewState({ type: ARTIFACT_VIEW_TYPE, active: true, state: { id: null } });
    await workspace.revealLeaf(leaf);
  }

  async show({ id, title }: Pick<ArtifactInfo, 'id' | 'title'>, { isNew = false, win = currentWindow(this.host.app) } = {}): Promise<void> {
    const { workspace } = this.host.app;
    const state = { type: ARTIFACT_VIEW_TYPE, state: { id, title } };
    const open = this.leaves().filter((leaf) => idIn(leaf) === id);
    if (isNew) {
      if (open.length > 0) return;
      // The person did not ask for it here, so what they do goes on, with the focus where it is.
      const before = workspace.getActiveViewOfType(View)?.leaf;
      const focused = win.document.activeElement as HTMLElement | null;
      const leaf = this.place(win);
      await leaf.setViewState({ ...state, active: false });
      // This also brings back the tab in use, if the new one came to stand over it.
      if (before && (workspace.getActiveViewOfType(View)?.leaf !== before || !before.view.containerEl.isShown())) {
        workspace.setActiveLeaf(before);
        focused?.focus?.();
      }
      if (!leaf.view.containerEl.isShown()) noticeWithButton(`An agent has made “${title}”`, 'Show', () => void workspace.revealLeaf(leaf));
      return;
    }
    const shown = open.find((leaf) => windowOf(leaf) === win) ?? open[0];
    const leaf = shown ?? this.leaves(win).find((one) => idIn(one) === null) ?? this.place(win);
    if (!shown) await leaf.setViewState({ ...state, active: true });
    await workspace.revealLeaf(leaf);
    // It may be open in another window, which would stay behind this one.
    const there = windowOf(leaf);
    if (there !== win) there.focus();
  }

  /** A new tab in the widest column of the window: slides and pages need the room. An empty tab is used up. */
  private place(win: Window): WorkspaceLeaf {
    const { workspace } = this.host.app;
    const leaves = contentLeaves(this.host.app, win);
    const width = (leaf: WorkspaceLeaf): number => (leaf.view.containerEl.isShown() ? leaf.view.containerEl.offsetWidth : 0);
    const widest = leaves.reduce<WorkspaceLeaf | undefined>((best, leaf) => (best && width(best) >= width(leaf) ? best : leaf), undefined);
    if (!widest) return workspace.getLeaf('tab');
    return widest.view.getViewType() === 'empty' ? widest : workspace.createLeafInParent(widest.parent, -1);
  }

  /** In the main area of one or every window, the one used last first. */
  private leaves(win?: Window): WorkspaceLeaf[] {
    return contentLeaves(this.host.app, win).filter((leaf) => leaf.getViewState().type === ARTIFACT_VIEW_TYPE);
  }

  private views(): ArtifactView[] {
    return this.host.app.workspace.getLeavesOfType(ARTIFACT_VIEW_TYPE).flatMap(({ view }) => (view instanceof ArtifactView ? [view] : []));
  }

  // ---------------------------------------------------------------------------------------- making

  async openMaker(kind: ArtifactKind, win: Window, from?: AnswerSource): Promise<void> {
    const { host } = this;
    if (this.artifacts.state === 'missing') {
      await this.openStudio(win);                          // it has the button that installs the editor
      return;
    }
    const { path, context } = await this.noteFor(win);
    const source = from ? { label: 'Use the answer to ', title: shorten(from.question) || 'your question' } : context.source;
    new MakeModal(host.app, {
      settings: host.settings, context: { ...context, source },
      draft: { ...this.draft, kind, text: '', withSource: true, find: false, save: host.settings.saveArtifacts, model: null },
      usualModel: () => this.usualModel(),
      onMake: (choice) => this.make(choice, win, path, from),
      onToggleFavorite: (ref) => this.toggleFavorite(ref),
      onRefresh: (subscriptionId) => host.refreshModels(subscriptionId),
    }).open();
  }

  async noteFor(win: Window, chosen?: string): Promise<{ path: string; context: MakeContext }> {
    const { app, docs, sources } = this.host;
    // One that is gone meanwhile is not offered.
    const file = chosen ? app.vault.getFileByPath(chosen) : null;
    const doc = file ? { path: file.path, title: file.basename, kind: file.extension === 'md' ? 'markdown' : 'other' } : docs.current(win);
    // A canvas is only known by its name.
    const isPdf = doc.path.toLowerCase().endsWith('.pdf');
    const isReadable = doc.path !== '' && (doc.kind === 'markdown' || isPdf);
    const found = doc.path ? await sources.list(doc.path).catch(() => []) : [];
    return {
      path: doc.path,
      context: {
        source: isReadable ? { label: isPdf ? 'Use the PDF ' : 'Use the note ', title: doc.title } : null,
        sources: found.filter(({ off }) => !off).length,
        canFind: doc.path !== '' && sources.canFind(),
        place: doc.path ? 'next to the note' : 'in the vault',
      },
    };
  }

  chooseNote(onChoose: (path: string) => void): void {
    new NoteChooser(this.host.app, onChoose).open();
  }

  makeNew(choice: MakeChoice, win: Window, docPath: string): Promise<void> {
    return this.make(choice, win, docPath);
  }

  private async make({ kind, request, model, withSource, withSources, find, save }: MakeChoice, win: Window, docPath: string, from?: AnswerSource): Promise<void> {
    const { app, settings, docs } = this.host;
    let title = shorten(request);
    let material = '';
    let pictures: ReturnType<typeof noteMaterial>['pictures'] = [];
    if (withSource && from) {
      title = shorten(from.question) || title;
      material = `Question: ${from.question}\n\nAnswer:\n\n${from.answer}`;
    } else if (withSource) {
      const doc = await docs.read(docPath);
      if (!doc) throw new Error('The note no longer exists.');
      if (doc.kind === 'markdown') ({ material, pictures } = noteMaterial(app, doc, request));
      else {
        const text = await this.host.sources.readNote(docPath);
        if (!text?.trim()) throw new Error('This PDF has no text that can be read. It may be a scan.');
        material = textMaterial('PDF', doc.title, text, request);
      }
      ({ title } = doc);
    }
    // The request may only say how to make it, and the title what it is about.
    const typed = request === KINDS[kind].request ? '' : searchWords(request);
    const words = withSource ? `${title} ${typed}`.trim() : typed || title;
    const made = await this.artifacts.make({ kind, title, request, material, pictures, model, ...(docPath && { doc: docPath }), sources: withSources, ...(find && { find: words }) });
    if (save) await this.copies.keep(made.id, true);
    if (!isSame(settings.artifactModel, model) || settings.saveArtifacts !== save) {
      settings.artifactModel = { ...model };
      settings.saveArtifacts = save;
      this.host.saveSettings().catch((e: unknown) => console.error('Side-Ask: could not save the choices for artifacts', e));
    }
    await this.show(made, { win });
  }

  // ---------------------------------------------------------------------------------------- copies

  /** Saves what an artifact is now as a file next to its note, and tells where. `win`: its note counts if the artifact has none. */
  async saveCopy(id: string, format: CopyFormat, win: Window): Promise<void> {
    const wait = new Notice('Saving a copy…', 0);
    try {
      this.tellSaved(await this.writeCopy(id, format, this.artifacts.docOf(id) || this.host.docs.current(win).path));
    } catch (e) {
      console.error('Side-Ask: could not save a copy of an artifact', e);
      new Notice(`The copy could not be saved: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      wait.hide();
    }
  }

  /** After a model has changed an artifact whose copy is to stay up to date. */
  private async refreshCopy(id: string): Promise<void> {
    try {
      if (!(await this.copies.isKept(id))) return;
      const saved = await this.writeCopy(id, null, this.artifacts.docOf(id));
      if (saved.isNew) this.tellSaved(saved);
    } catch (e) {
      console.error('Side-Ask: could not save a copy of an artifact', e);
      new Notice(`The copy in the vault could not be saved: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  private tellSaved({ file, isNew, left }: Saved): void {
    const text = left ? `You have changed “${left}”, so the new copy is “${file.path}”.` : isNew ? `Saved as “${file.path}”.` : `“${file.path}” is up to date.`;
    noticeWithButton(text, 'Open', () => {
      this.host.app.workspace.openLinkText(file.path, '', 'tab').catch((e: unknown) => console.error('Side-Ask: could not open a copy', e));
    });
  }

  private async writeCopy(id: string, wanted: CopyFormat | null, docPath: string): Promise<Saved> {
    const { copies, artifacts } = this;
    const { title, type, root } = await artifacts.about(id);
    const offered = COPY_FORMATS[type as ArtifactKind];
    if (!offered) throw new Error(`${STUDIO} can save slides, documents and pages. For this kind, use Share → Export in the artifact.`);
    const { format } = offered.find((one) => one.format === wanted) ?? offered[0]!;
    if (type === 'page') return copies.write(id, 'html', title, docPath, await pageCopy(root));
    if (format !== 'md') return copies.write(id, format, title, docPath, await exportPage(artifacts, this.vaultId, id, type, format));
    const { markdown, pictures } = docCopy(await artifacts.docText(id));
    const files = new Map<string, TFile>();
    if (pictures.length > 0) {
      const stored = await readdir(path.join(root, '_blobs')).catch(() => []);
      for (const name of pictures) {
        const file = stored.find((one) => one.startsWith(name) && !one.endsWith('.json'));
        const made = file && await copies.picture(id, name, path.join(root, '_blobs', file), docPath);
        if (made) files.set(name, made);
      }
    }
    return copies.write(id, 'md', title, docPath, placePictures(markdown, (name, words) => {
      const file = files.get(name);
      return file ? `![${words}](<${file.path}>)` : null;
    }));
  }

  /** The sources of a note for one request, and the note itself if something is changed. A search that fails does not stop the work. */
  private async gather(docPath: string, request: string, { withNote, find, model }: GatherOptions, signal: AbortSignal, tell: (text: string) => void): Promise<Gathered> {
    const { sources, docs } = this.host;
    const told: string[] = [];
    if (!docPath) return { text: '', told: find ? ['Nothing was searched, because it is not known which note this belongs to.'] : [] };
    if (find) {
      const show = (): void => { const job = sources.job(docPath); if (job) tell(job.text); };
      const stopListening = sources.onChange((path) => { if (path === docPath) show(); });
      const stop = (): void => sources.job(docPath)?.stop();
      signal.addEventListener('abort', stop, { once: true });
      try {
        const added = await sources.find(docPath, find, model);
        told.push(`Added to the sources of the note: ${added.map(({ name }) => `“${name}”`).join(', ')}.`);
      } catch (e) {
        signal.throwIfAborted();
        told.push(e instanceof Error ? e.message : 'The search failed.');
      } finally {
        stopListening();
        signal.removeEventListener('abort', stop);
      }
    }
    const room = withNote ? CHANGE_ROOM : SOURCES_ROOM;
    const loaded = await sources.load(docPath);
    const picked = pickPassages(loaded.map(({ source, text }) => ({ id: source.id, name: source.name, text })), request, room);
    const parts = picked.map((one, n) => {
      const { source } = loaded[n]!;
      return { ...one, n: source.n, from: sources.refOf(docPath, source) };
    });
    let note = '';
    if (withNote) {
      const text = (await sources.readNote(docPath).catch(() => null)) ?? '';
      const title = (await docs.read(docPath))?.title;
      if (text && title) note = textMaterial('Note', title, text, request, CHANGE_ROOM);
    }
    return { text: [note, parts.length > 0 && formatSources(parts)].filter(Boolean).join('\n\n'), told };
  }

  /** For everything new, until another one is chosen. */
  usualModel(): C.ModelRef | null {
    const ref = resolveModel(this.settings, this.settings.artifactModel);
    return ref && withoutThinking(this.settings, ref);
  }

  toggleFavorite(ref: C.ModelRef): void {
    const { settings } = this.host;
    const rest = settings.favorites.filter((one) => one.subscriptionId !== ref.subscriptionId || one.modelId !== ref.modelId);
    settings.favorites = rest.length < settings.favorites.length ? rest : [...rest, { ...ref }];
    this.host.saveSettings().catch((e: unknown) => {
      console.error('Side-Ask: could not save the settings', e);
      new Notice('Could not save the Side-Ask settings');
    });
  }

  refreshModels(subscriptionId: string): Promise<void> {
    return this.host.refreshModels(subscriptionId);
  }

  /** Every model of every account that is on, for the menu that a page shows. */
  private models(): { models: { id: string; label: string; group: string }[]; default?: { model: string }; refs: Map<string, C.ModelRef> } {
    const refs = new Map<string, C.ModelRef>();
    const models = this.settings.subscriptions.filter(({ enabled }) => enabled).flatMap((sub) =>
      [...sub.models, ...sub.manualModels].flatMap(({ id: modelId, label }) => {
        const id = idOfModel({ subscriptionId: sub.id, modelId });
        if (refs.has(id)) return [];
        refs.set(id, { subscriptionId: sub.id, modelId });
        return [{ id, label: label || modelId, group: sub.label }];
      }));
    const usual = this.usualModel();
    return { models, ...(usual && refs.has(idOfModel(usual)) && { default: { model: idOfModel(usual) } }), refs };
  }

  // ----------------------------------------------------------------------------------- the program

  private findNode(): string | null {
    if (this.node && isExecutable(this.node)) return this.node;
    const home = homedir();
    let nvmVersions: string[] = [];
    try {
      nvmVersions = readdirSync(path.join(home, '.nvm', 'versions', 'node'));
    } catch { /* it is not installed */ }
    const { platform, env: { PATH } } = process;
    const dirs = buildPath({ ...(PATH !== undefined && { envPath: PATH }), home, platform, extra: this.settings.extraPathDirs, nvmVersions });
    this.node = dirs.map((dir) => findBinary([platform === 'win32' ? 'node.exe' : 'node'], [dir], isExecutable))
      .find((file) => file !== null && isNewEnough(file)) ?? null;
    return this.node;
  }
}

/** Every note and PDF of the vault, the ones changed last first. */
class NoteChooser extends FuzzySuggestModal<TFile> {
  constructor(app: App, private readonly onChoose: (path: string) => void) {
    super(app);
    this.setPlaceholder('Choose a note or a PDF');
  }

  override getItems(): TFile[] {
    return this.app.vault.getFiles().filter(({ extension }) => /^(?:md|pdf)$/i.test(extension)).sort((a, b) => b.stat.mtime - a.stat.mtime);
  }

  override getItemText({ path: at }: TFile): string {
    return at.replace(/\.md$/, '');
  }

  override onChooseItem({ path: at }: TFile): void {
    this.onChoose(at);
  }
}

const idOfModel = ({ subscriptionId, modelId }: C.ModelRef): string => `${subscriptionId}/${modelId}`;

/** The artifact in a tab, also when Obsidian has not loaded the tab yet. Null for the list. */
function idIn(leaf: WorkspaceLeaf): string | null {
  const id = leaf.getViewState().state?.id;
  return typeof id === 'string' ? id : null;
}

function isSame(a: C.ModelRef | undefined, b: C.ModelRef): boolean {
  return a?.subscriptionId === b.subscriptionId && a.modelId === b.modelId && a.effort === b.effort;
}

function shorten(text: string): string {
  const line = text.trim().split('\n')[0]!.replace(/\s+/g, ' ');
  return line.length > MAX_TITLE ? `${line.slice(0, MAX_TITLE).replace(/\s\S*$/, '')}…` : line;
}

function isExecutable(file: string): boolean {
  try {
    accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function isNewEnough(node: string): boolean {
  try {
    const [major = 0, minor = 0] = execFileSync(node, ['--version'], { encoding: 'utf8', timeout: 3000, windowsHide: true }).trim().slice(1).split('.').map(Number);
    return major > MIN_NODE[0]! || (major === MIN_NODE[0] && minor >= MIN_NODE[1]!);
  } catch {
    return false;
  }
}

/** The user's folder for data of programs, outside the vault, so that nothing in it is synced. */
function dataRoot(): string {
  const home = homedir();
  switch (process.platform) {
    case 'win32': return path.join(process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'side-ask', 'data');
    case 'darwin': return path.join(home, 'Library', 'Application Support', 'side-ask');
    default: return path.join(process.env.XDG_DATA_HOME || path.join(home, '.local', 'share'), 'side-ask');
  }
}

import { homedir } from 'node:os';
import path from 'node:path';
import { normalizePath, parseYaml, Plugin, View } from 'obsidian';
import type { WorkspaceLeaf, WorkspaceWindow } from 'obsidian';
import { ChatController, describeModel } from './chat/controller';
import { ARTIFACT_VIEW_TYPE, STUDIO } from './contracts';
import type * as C from './contracts';
import { estimateTokens } from './core/context';
import { redact } from './core/errors';
import { asksToFind } from './core/find';
import { newId } from './core/ids';
import { parseSettings } from './core/settings';
import { highlightExtension } from './editor/highlight';
import { registerCommands } from './obsidian/commands';
import { contentLeaves, currentWindow, DocumentTracker, windowOf } from './obsidian/document';
import { SecretStore } from './obsidian/secrets';
import { detectSubscriptions } from './providers/detect';
import { killAll } from './providers/process';
import { getProvider } from './providers/registry';
import { SkillLibrary } from './skills/library';
import { SourceShelf } from './sources/shelf';
import { SourceStore } from './store/sources';
import { ThreadStore } from './store/threads';
import { ArtifactDesk } from './ui/artifact-desk';
import type { AnswerSource } from './ui/artifact-desk';
import { ArtifactView, ARTIFACT_ICON } from './ui/artifact-view';
import { PanelMemory } from './ui/panel-memory';
import { ReadingSelectionButton } from './ui/selection-button';
import { SideAskSettingTab } from './ui/settings-tab';
import { tellAdded, tellFailed } from './ui/sources-popover';
import { SideAskView, VIEW_TYPE } from './ui/view';
import type { SideAskHost } from './ui/view';
import { isPanelShown, PANEL_ICON, panelLeaf, shownSidebarTabs, sidebarOf, WindowToggles } from './ui/window-toggle';

const TIMEOUTS = { firstEventMs: 180_000, idleMs: 300_000 };
const MAX_RECENTS = 8;
const POPOUT_STEP_MS = 50;
const POPOUT_STEPS = 20;
const PANEL_PX = 340;
const PANEL_PERCENT = { min: 34, max: 50 };
const TEST_SYSTEM = 'You are concise.';
const TEST_PROMPT = 'Reply with only the word OK.';

export default class SideAskPlugin extends Plugin implements SideAskHost {
  /** Changed in place, never replaced: an open model picker keeps reading this object. */
  declare settings: C.PluginSettings;
  secrets!: SecretStore;
  store!: ThreadStore;
  docs!: DocumentTracker;
  controller!: ChatController;
  memory!: PanelMemory;
  skills!: SkillLibrary;
  /** Missing if it could not be set up. Side questions work without it. */
  desk: ArtifactDesk | null = null;
  sources!: SourceShelf;

  private sourceStore!: SourceStore;
  private readonly finding = new Set<string>();                      // ids of answers

  private readonly workRoot = cacheRoot();
  /** Ends tests, detection and model lists, which the controller does not know about. */
  private readonly lifetime = new AbortController();
  private readonly creatingLeaf = new Map<Window, Promise<WorkspaceLeaf | null>>();
  /** Windows that got a panel, or had one. Closing it there is up to the user. */
  private readonly popoutsHandled = new WeakSet<Window>();
  private readonly popoutTimers = new Map<Window, number>();
  /** The sidebar tab that was in sight before the panel was opened over it. */
  private readonly covered = new WeakMap<WorkspaceLeaf, WorkspaceLeaf>();
  /** Windows whose panel was a column next to the notes when it was hidden, and its width in percent. */
  private readonly columns = new WeakMap<Window, number | null>();

  override async onload(): Promise<void> {
    const settings = parseSettings(await this.loadData());
    if (this.lifetime.signal.aborted) return;            // turned off while the file was read
    this.settings = settings;

    const { vault, workspace } = this.app;
    const pluginDir = this.manifest.dir ?? `${vault.configDir}/plugins/side-ask`;
    this.secrets = new SecretStore(this.app);
    this.store = new ThreadStore(vault.adapter, normalizePath(`${pluginDir}/threads`));
    this.docs = this.addChild(new DocumentTracker(this.app, this));
    this.skills = new SkillLibrary({ home: homedir(), settings: () => this.settings, vault: vault.adapter, parseYaml });
    this.sourceStore = new SourceStore(vault.adapter, normalizePath(`${pluginDir}/threads/sources`), () => this.store.ready());
    this.sources = new SourceShelf({
      app: this.app, store: this.sourceStore, docs: this.docs,
      settings: () => this.settings,
      canSearch: (kind) => getProvider(kind).canSearch === true,
      describe: (ref) => describeModel(this.settings, ref).label,
      stream: (ref, request, signal, onText) => this.stream(ref, request, signal, onText),
    });
    this.controller = new ChatController({
      settings: () => this.settings,
      store: this.store,
      docs: this.docs,
      provider: getProvider,
      resolveSecret: (id) => this.secrets.get(id),
      skill: (ref) => this.skills.instructions(ref),
      sources: (docPath) => this.sources.load(docPath),
      canFind: () => this.sources.canFind(),
      workRoot: this.workRoot,
      recordRecent: (ref) => this.recordRecent(ref),
    });
    this.memory = new PanelMemory((id) => this.controller.thread(id));
    this.register(this.controller.subscribe((event) => {
      if (event.type !== 'turn-end' || event.outcome !== 'complete') return;
      const [question, answer] = this.controller.thread(event.threadId)?.messages.slice(-2) ?? [];
      // The user has asked for it already.
      if (answer?.find && question && asksToFind(question.text)) void this.findSources(event.threadId, answer.id);
    }));

    this.registerEvent(vault.on('rename', (file, oldPath) => this.renameDoc(oldPath, file.path)));
    this.registerEvent(workspace.on('quit', (tasks) => tasks.addPromise(this.shutDown(true))));

    this.registerEditorExtension(highlightExtension);
    // Last of the parts: panels of a saved layout may be built during this call.
    this.registerView(VIEW_TYPE, (leaf) => new SideAskView(leaf, this));
    this.addRibbonIcon(PANEL_ICON, 'Show or hide Side-Ask', () => {
      void this.togglePanel(window);      // the ribbon belongs to the main window
    });
    this.addSettingTab(new SideAskSettingTab(this));
    this.setUpDesk();
    registerCommands(this);
    this.addChild(new ReadingSelectionButton(this));
    this.addChild(new WindowToggles(this));

    this.registerEvent(workspace.on('window-open', (wsWin, win) => this.schedulePopoutOpen(wsWin, win)));
    // Obsidian has already cleared `win` of the first argument.
    this.registerEvent(workspace.on('window-close', (_, win) => this.cancelPopoutOpen(win)));
    workspace.onLayoutReady(() => {
      // Windows of a saved layout, or from before the plugin was turned on.
      const windows = new Set<WorkspaceWindow>();
      workspace.iterateAllLeaves((leaf) => {
        const container = leaf.getContainer();
        if (container.win !== window) windows.add(container as WorkspaceWindow);
      });
      for (const wsWin of windows) this.schedulePopoutOpen(wsWin, wsWin.win);
    });
  }

  /** Slides, documents and pages are an extra. Whatever goes wrong with them, side questions go on. */
  private setUpDesk(): void {
    try {
      const desk = this.addChild(new ArtifactDesk(this));
      this.registerView(ARTIFACT_VIEW_TYPE, (leaf) => new ArtifactView(leaf, desk));
      this.addRibbonIcon(ARTIFACT_ICON, `Open ${STUDIO}`, () => {
        desk.openStudio(window).catch((e: unknown) => console.error('Side-Ask: could not open Studio', e));
      });
      this.desk = desk;
      // After the plugin was turned off and on, tabs in the background show the name of the type until they are loaded.
      this.app.workspace.onLayoutReady(() => {
        for (const leaf of this.app.workspace.getLeavesOfType(ARTIFACT_VIEW_TYPE)) {
          if (leaf.isDeferred && leaf.getDisplayText() === ARTIFACT_VIEW_TYPE) void leaf.loadIfDeferred();
        }
      });
    } catch (e) {
      console.error('Side-Ask: slides and documents are not available', e);
    }
  }

  override onunload(): void {
    void this.shutDown(false);
  }

  /** Never rejects. Partial answers reach the store before it is flushed. */
  private async shutDown(immediate: boolean): Promise<void> {
    this.lifetime.abort();
    for (const win of [...this.popoutTimers.keys()]) this.cancelPopoutOpen(win);
    if (!this.controller) return;                        // onload did not get that far
    // Disposing first makes a killed process count as cancelled, not as failed.
    const disposed = this.controller.dispose(immediate);
    const killed = killAll(immediate);
    this.sources.close();
    const deskClosed = this.desk?.artifacts.close();
    try {
      await disposed;
      await this.store.flush();
      await this.sourceStore.flush();
      await killed;
      await deskClosed;
      await this.desk?.copies.close();
    } catch (e) {
      console.error('Side-Ask: could not save everything while closing', e);
    }
  }

  // ---------------------------------------------------------------------------------------- panel

  /** Opens the panel of a window, or finds the open one. Resolves when it is ready to use. */
  async openView(reveal = true, targetWin?: Window): Promise<SideAskView | null> {
    const { workspace } = this.app;
    const win = targetWin ?? currentWindow(this.app);
    const before = reveal ? shownSidebarTabs(this.app) : [];
    let creating = this.creatingLeaf.get(win);           // two quick calls must share one new leaf
    let leaf = creating ? null : panelLeaf(this.app, win);
    if (!leaf) {
      if (!creating) {
        creating = this.createLeaf(win, reveal).finally(() => this.creatingLeaf.delete(win));
        this.creatingLeaf.set(win, creating);
      }
      leaf = await creating;
    }
    if (!leaf) return null;
    if (reveal) {
      await workspace.revealLeaf(leaf);
      if (!before.includes(leaf)) {
        const under = before.find((other) => other.parent === leaf.parent);
        if (under) this.covered.set(leaf, under);
        else this.covered.delete(leaf);                  // the sidebar was closed
      }
    }
    await leaf.loadIfDeferred();
    return leaf.view instanceof SideAskView ? leaf.view : null;
  }

  /** Shows the panel of a window, or hides it if it is in sight. */
  async togglePanel(win: Window = currentWindow(this.app)): Promise<void> {
    if (isPanelShown(this.app, win)) await this.hidePanel(win);
    else (await this.openView(true, win))?.focusComposer();
  }

  /** What was typed, quoted and shown stays. The focus goes back to the note. */
  async hidePanel(win: Window): Promise<void> {
    const { workspace } = this.app;
    const leaf = panelLeaf(this.app, win);
    if (!leaf) return;
    const note = this.docs.documentLeaf(win) ?? contentLeaves(this.app, win)[0];
    const sidebar = sidebarOf(this.app, leaf);
    if (!sidebar) {
      this.columns.set(win, columnWidth(leaf));
      leaf.detach();
    } else {
      this.columns.delete(win);
      const under = this.covered.get(leaf);
      // The user may have closed or moved that tab meanwhile.
      const back = under && under.parent === leaf.parent && workspace.getLeavesOfType(under.view.getViewType()).includes(under);
      if (back) await workspace.revealLeaf(under);
      else sidebar.collapse();
    }
    if (note) workspace.setActiveLeaf(note, { focus: true });
  }

  private async createLeaf(win: Window, active: boolean): Promise<WorkspaceLeaf | null> {
    const { workspace } = this.app;
    if (win !== window || this.columns.has(win)) {
      const anchor = rightmost(contentLeaves(this.app, win));
      if (anchor) return this.createColumnLeaf(win, anchor, active);
      if (win !== window) return null;
    }
    const leaf = workspace.getRightLeaf(false);
    await leaf?.setViewState({ type: VIEW_TYPE, active });
    return leaf;
  }

  /** A pop-out window has no sidebar, so the panel becomes a column to the right of `anchor`. */
  private async createColumnLeaf(win: Window, anchor: WorkspaceLeaf, active: boolean): Promise<WorkspaceLeaf> {
    const { workspace } = this.app;
    const before = workspace.getActiveViewOfType(View)?.leaf;
    const reading = contentLeaves(this.app, win)[0] ?? anchor;
    const leaf = workspace.createLeafBySplit(anchor, 'vertical', false);
    this.popoutsHandled.add(win);
    sizePanel(leaf, win, this.columns.get(win));
    if (!active) {
      // The split made the new leaf the active one. Undone at once, nobody else gets to see that.
      const here = !before || windowOf(before) === win;
      const focused = reading.view.containerEl.contains(win.document.activeElement);
      workspace.setActiveLeaf(reading, { focus: here && !focused });
      if (!here) workspace.setActiveLeaf(before);        // the user is busy in another window
    }
    await leaf.setViewState({ type: VIEW_TYPE, active });
    return leaf;
  }

  /** Obsidian reports a window before anything is in it. */
  private schedulePopoutOpen(wsWin: WorkspaceWindow, win: Window, steps = POPOUT_STEPS): void {
    if (!this.settings.openInPopoutWindows || this.lifetime.signal.aborted || win === window) return;
    if (this.popoutsHandled.has(win) || this.popoutTimers.has(win)) return;
    this.popoutTimers.set(win, window.setTimeout(() => {
      this.popoutTimers.delete(win);
      if (wsWin.win !== win || this.popoutsHandled.has(win)) return;               // closed, or opened by a command
      if (this.app.workspace.getLeavesOfType(VIEW_TYPE).some((leaf) => windowOf(leaf) === win)) {
        this.popoutsHandled.add(win);                    // Side-Ask itself was moved here, or the layout was restored
      } else if (contentLeaves(this.app, win).length > 0) {
        this.popoutsHandled.add(win);
        this.openView(false, win).catch((e: unknown) => console.error('Side-Ask: could not open in a new window', e));
      } else if (steps > 1) {
        this.schedulePopoutOpen(wsWin, win, steps - 1);
      }
    }, POPOUT_STEP_MS));
  }

  private cancelPopoutOpen(win: Window): void {
    window.clearTimeout(this.popoutTimers.get(win));
    this.popoutTimers.delete(win);
  }

  openSettings(): void {
    // Missing from obsidian.d.ts.
    const { setting } = this.app as unknown as { setting?: { open(): void; openTabById(id: string): unknown } };
    setting?.open();
    setting?.openTabById(this.manifest.id);
  }

  // ------------------------------------------------------------------------------------- settings

  /** Rejects if the file cannot be written, so that a form can stay open. */
  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
    for (const { view } of this.app.workspace.getLeavesOfType(VIEW_TYPE)) {
      if (view instanceof SideAskView) view.settingsChanged();
    }
    this.desk?.settingsChanged();
  }

  private recordRecent(ref: C.ModelRef): void {
    const { recents } = this.settings;
    const others = recents.filter((r) => r.subscriptionId !== ref.subscriptionId || r.modelId !== ref.modelId);
    recents.splice(0, recents.length, ref, ...others.slice(0, MAX_RECENTS - 1));
    void this.saveSettings().catch((e: unknown) => console.error('Side-Ask: could not save the recent models', e));
  }

  // ------------------------------------------------------------------------------------ providers

  async refreshModels(subscriptionId: string): Promise<void> {
    const find = (): C.Subscription | undefined => this.settings.subscriptions.find((sub) => sub.id === subscriptionId);
    const sub = find();
    if (!sub) throw new Error('This subscription no longer exists.');
    const models = await getProvider(sub.kind).listModels(this.context(sub, this.lifetime.signal));
    if (this.lifetime.signal.aborted) throw new Error('Side-Ask was turned off.');
    // An edit replaces the object. The list may then belong to another account.
    if (find() !== sub) throw new Error('The subscription changed meanwhile. Refresh the models again.');
    // A CLI that fails also lists nothing. Keep what was known.
    if (models.length === 0) throw new Error('No models were listed. Test the connection, or add models by hand.');
    sub.models = models;
    sub.modelsFetchedAt = Date.now();
    await this.saveSettings();
  }

  detect(signal: AbortSignal): Promise<C.DetectedSubscription[]> {
    return detectSubscriptions({
      home: homedir(),
      extraPathDirs: [...this.settings.extraPathDirs],
      existing: this.settings.subscriptions,
      workRoot: this.workRoot,
      signal: AbortSignal.any([signal, this.lifetime.signal]),
    });
  }

  /** `sub` may be a draft that is not in the settings. */
  async probe(sub: C.Subscription, signal: AbortSignal): Promise<C.ProbeResult> {
    return getProvider(sub.kind).probe(this.context(sub, signal));
  }

  /** `sub` may be a draft that is not in the settings. */
  async sendTest(sub: C.Subscription, modelId: string, signal: AbortSignal): Promise<C.ProbeResult> {
    const flatPromptWithSystem = `<system>\n${TEST_SYSTEM}\n</system>\n\n${TEST_PROMPT}`;
    const request: C.ChatRequest = {
      requestId: newId(), modelId, system: TEST_SYSTEM,
      turns: [{ role: 'user', content: TEST_PROMPT }],
      flatPrompt: TEST_PROMPT, flatPromptWithSystem,
      estimatedTokens: estimateTokens(flatPromptWithSystem),
    };
    let text = '';
    try {
      // Read to the end, so that the provider can clean up.
      for await (const event of getProvider(sub.kind).send(request, this.context(sub, signal))) {
        if (event.type === 'text') text += event.delta;
        else if (event.type === 'error') return { ok: false, error: event.error };
        else if (event.type === 'done' && event.reason === 'cancelled') return failed('unknown', 'The test was stopped.');
      }
    } catch (e) {
      const secrets = [sub.apiKeySecretId, ...sub.env.map((entry) => entry.secretId)]
        .map((id) => id && this.secrets.get(id)).filter((value): value is string => !!value);
      return failed('unknown', redact(e instanceof Error ? e.message : String(e), secrets) || 'The test failed without a reason.');
    }
    return text.trim() ? { ok: true } : failed('bad-output', 'The model returned an empty answer.');
  }

  /** For slides, documents and pages: one question outside of any thread. Rejects with a message for the user. */
  async stream(ref: C.ModelRef, request: Omit<C.ChatRequest, 'modelId' | 'effort'>, signal: AbortSignal, onText: (delta: string) => void): Promise<{ cut: boolean }> {
    const sub = this.settings.subscriptions.find(({ id, enabled }) => id === ref.subscriptionId && enabled);
    if (!sub) throw new Error('The subscription of this model was removed or turned off. Choose another model.');
    let failure: C.SideAskError | null = null;
    let cut = false;
    // Read to the end, so that the provider can clean up.
    for await (const event of getProvider(sub.kind).send({ ...request, modelId: ref.modelId, ...(ref.effort && { effort: ref.effort }) }, this.context(sub, signal))) {
      if (event.type === 'text') onText(event.delta);
      else if (event.type === 'error') failure = event.error;
      else if (event.type === 'done' && event.reason === 'cancelled') throw new Error('Stopped.');
      else if (event.type === 'done') cut = event.reason === 'truncated';
    }
    if (failure) {
      // There is no place for details below the message, so a message that says nothing gets the reason behind it.
      const reason = failure.code === 'unknown' ? failure.detail?.trim().split('\n')[0]?.slice(0, 200) : '';
      throw new Error(reason ? `${failure.message} ${reason}` : failure.message);
    }
    return { cut };
  }

  openMaker(from: AnswerSource, win: Window): void {
    this.desk?.openMaker('slides', win, from).catch((e: unknown) => console.error('Side-Ask: could not ask what to make', e));
  }

  async findSources(threadId: string, messageId: string): Promise<void> {
    const { controller, sources } = this;
    const message = controller.thread(threadId)?.messages.find(({ id }) => id === messageId);
    const docPath = controller.thread(threadId)?.docPath;
    if (!message?.find || docPath === undefined || this.finding.has(messageId)) return;
    this.finding.add(messageId);
    try {
      const added = await sources.find(docPath, message.find, message.model);
      const now = controller.thread(threadId);
      // With the sources, the same question gets a better answer. Not if that would cost the user their highlights.
      const canAskAgain = now?.messages.at(-1)?.id === messageId && !message.annotations?.length && message.model !== undefined;
      tellAdded(this, now?.docPath ?? docPath, added, canAskAgain ? () => {
        const thread = controller.thread(threadId);
        if (thread?.messages.at(-1)?.id !== messageId || controller.active().some((turn) => turn.threadId === threadId)) return;
        controller.retry(threadId, message.model!).catch((e: unknown) => console.error('Side-Ask: could not ask again', e));
      } : undefined);
    } catch (e) {
      tellFailed(e);
    } finally {
      this.finding.delete(messageId);
    }
  }

  /** Forgets the sources of notes that are gone. `existing` are the paths that are not. */
  deleteOrphanedSources(existing: ReadonlySet<string>): Promise<void> {
    return this.sourceStore.deleteOrphaned(existing);
  }

  private context(subscription: C.Subscription, signal: AbortSignal): C.ProviderContext {
    return {
      subscription,
      signal: AbortSignal.any([signal, this.lifetime.signal]),
      resolveSecret: (id) => this.secrets.get(id),
      workRoot: this.workRoot,
      extraPathDirs: [...this.settings.extraPathDirs],
      timeouts: { ...TIMEOUTS },
    };
  }

  // -------------------------------------------------------------------------------------- renames

  private renameDoc(from: string, to: string): void {
    // At once: the document tracker announces the new path right after this event.
    this.controller.renameDoc(from, to);
    this.store.renameDoc(from, to)
      .catch((e: unknown) => console.error('Side-Ask: could not move the threads of a renamed note', e));
    this.sources.renameDoc(from, to);
    this.sourceStore.renameDoc(from, to)
      .catch((e: unknown) => console.error('Side-Ask: could not move the sources of a renamed note', e));
    this.desk?.artifacts.renameDoc(from, to);
    this.desk?.copies.rename(from, to);
  }
}

/** The leaf at the right edge of its window. Of several, the one that comes first in the list. */
function rightmost(leaves: WorkspaceLeaf[]): WorkspaceLeaf | undefined {
  const right = (leaf: WorkspaceLeaf): number => leaf.view.containerEl.getBoundingClientRect().right;       // 0 if hidden
  return leaves.reduce<WorkspaceLeaf | undefined>((best, leaf) => (best && right(best) >= right(leaf) ? best : leaf), undefined);
}

/** Undocumented parts of a split and of a group of tabs. */
interface Item { dimension?: number | null; children?: Item[]; parent?: Item; setDimension?(percent: number | null): void }

function columnOf(leaf: WorkspaceLeaf): Item | undefined {
  return leaf.parent as unknown as Item | undefined;
}

/** The share of its column in percent. Null if the columns are equal, because then they have no dimension. */
function columnWidth(leaf: WorkspaceLeaf): number | null {
  const tabs = columnOf(leaf);
  const sizes = (tabs?.parent?.children ?? []).map((column) => column.dimension);
  const sum = sizes.reduce<number>((total, size) => total + (size ?? NaN), 0);
  return tabs?.dimension && sum > 0 ? (tabs.dimension / sum) * 100 : null;
}

/**
 * Gives the panel its `width` in percent back, or makes it about as wide as a sidebar.
 * Obsidian has no public way, so without it the halves stay equal.
 */
function sizePanel(leaf: WorkspaceLeaf, win: Window, width?: number | null): void {
  const tabs = columnOf(leaf);
  const columns = tabs?.parent?.children;
  if (!tabs || !columns || columns.length < 2 || !columns.every((column) => typeof column.setDimension === 'function')) return;
  const { min, max } = PANEL_PERCENT;
  const percent = width ?? Math.min(max, Math.max(min, (PANEL_PX / win.innerWidth) * 100));
  const others = columns.filter((column) => column !== tabs);
  // Equal columns have no dimension. The others keep their proportions.
  const sizes = others.map((column) => column.dimension ?? 100 / columns.length);
  const sum = sizes.reduce((total, size) => total + size, 0);
  others.forEach((column, n) => column.setDimension?.((sizes[n]! / sum) * (100 - percent)));
  tabs.setDimension?.(percent);
}

function failed(code: C.ErrorCode, message: string): C.ProbeResult {
  return { ok: false, error: { code, message } };
}

/** The user's cache folder, outside the vault, so that nothing in it is synced. */
function cacheRoot(): string {
  const home = homedir();
  switch (process.platform) {
    case 'win32': return path.join(process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'side-ask');
    case 'darwin': return path.join(home, 'Library', 'Caches', 'side-ask');
    default: return path.join(process.env.XDG_CACHE_HOME || path.join(home, '.cache'), 'side-ask');
  }
}

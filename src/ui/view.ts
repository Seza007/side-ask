import { ItemView, Menu, Notice, Platform, Scope } from 'obsidian';
import type { App, WorkspaceLeaf } from 'obsidian';
import { MAX_ATTACHMENTS, MAX_SKILLS, VIEW_TYPE } from '../contracts';
import type * as C from '../contracts';
import { usedSkills } from '../chat/controller';
import type { ChatController } from '../chat/controller';
import { estimateTokens } from '../core/context';
import { fenced, fences } from '../core/diagram';
import type { Fence } from '../core/diagram';
import { newId } from '../core/ids';
import { impliedQuestion } from '../core/prompt';
import { resolveModel } from '../core/settings';
import { contentLeaves, leafPath, windowOf } from '../obsidian/document';
import type { DocumentTracker } from '../obsidian/document';
import { saveThread } from '../obsidian/export';
import type { SecretStore } from '../obsidian/secrets';
import type { SkillLibrary } from '../skills/library';
import type { SourceShelf } from '../sources/shelf';
import type { ThreadStore } from '../store/threads';
import { excerpt } from './annotations';
import { AttachError, readFile } from './attach';
import { Composer } from './composer';
import { ConfirmModal } from './confirm';
import { iconButton, noticeWithButton, setLabel } from './controls';
import { askForDiagram } from './diagram';
import { openListPicker } from './list-picker';
import type { PickerItem } from './list-picker';
import { citationLabel } from './markdown';
import { AssistantMessage, noteName, UserMessage } from './message';
import type { ArtifactDesk } from './artifact-desk';
import type { MessageHost } from './message';
import { closePopoverOf } from './popover';
import type { PanelMemory } from './panel-memory';
import { starSkill } from './skill-menu';
import { openSource, openSources } from './sources-popover';
import { dress } from './surface';
import { NEWS_TEXT, TabStrip } from './tab-strip';
import { confirmDelete, openThreadList } from './threads-popover';
import { PANEL_ICON } from './window-toggle';

export { VIEW_TYPE };

export interface SideAskHost {
  readonly app: App; readonly settings: C.PluginSettings;
  readonly controller: ChatController; readonly docs: DocumentTracker; readonly secrets: SecretStore;
  readonly store: ThreadStore;
  readonly skills: SkillLibrary;
  readonly sources: SourceShelf;
  /** Searches the web for what an answer proposed, and tells the user what came of it. */
  findSources(threadId: string, messageId: string): Promise<void>;
  readonly memory: PanelMemory;         // outlives the panel, which is gone when it is hidden
  togglePanel(win?: Window): Promise<void>;
  hidePanel(win: Window): Promise<void>;
  saveSettings(): Promise<void>;        // persists, then notifies open views
  refreshModels(subscriptionId: string): Promise<void>;
  detect(signal: AbortSignal): Promise<C.DetectedSubscription[]>;
  probe(sub: C.Subscription, signal: AbortSignal): Promise<C.ProbeResult>;
  sendTest(sub: C.Subscription, modelId: string, signal: AbortSignal): Promise<C.ProbeResult>;
  openSettings(): void;
  deleteOrphanedSources(existing: ReadonlySet<string>): Promise<void>;
  readonly desk: ArtifactDesk | null;   // makes slides and documents, if that is available
  openMaker(from: { question: string; answer: string }, win: Window): void;
  /** One question outside of any thread. */
  stream(ref: C.ModelRef, request: Omit<C.ChatRequest, 'modelId' | 'effort'>, signal: AbortSignal, onText: (delta: string) => void): Promise<{ cut: boolean }>;
}

const NEAR_BOTTOM = 80;
const NO_DRAFT: C.Draft = { text: '', quotes: [], excerpts: [], skills: [], attachments: [] };

/** The DOM of the panel, built in onOpen. */
interface Panel {
  title: HTMLElement; partial: HTMLElement; unsaved: HTMLElement;
  pin: HTMLButtonElement; threads: HTMLButtonElement; more: HTMLButtonElement; tabs: TabStrip;
  scroller: HTMLElement; list: HTMLElement; empty: HTMLElement;
  jump: HTMLButtonElement; onboarding: HTMLElement; composer: Composer;
}

/** A message at the top of what the user reads, and how far it is from the top of the panel. */
interface Place { messageId: string; top: number }

export class SideAskView extends ItemView {
  private readonly host: SideAskHost;
  private readonly messageHost: MessageHost;
  private panel: Panel | null = null;
  private docPath = '';                 // the note the panel is about
  private thread: C.Thread | null = null;                            // null while the next one is loaded
  private typed = '';                   // meanwhile
  private threadPath = '';              // thread.docPath when last seen, to notice a rename
  private opening: Promise<C.Thread> | null = null;
  private choice = 0;                   // goes up with everything that is chosen to be shown, so that the last one wins
  private reading = 0;                  // files that are on their way into a draft
  private readonly messages = new Map<string, UserMessage | AssistantMessage>();
  private stick = true;                 // follow new text; off while the user reads further up
  private readonly places = new Map<string, Place>();                // where the user was in other threads
  private place: Place | null = null;   // held until the user scrolls, because messages are drawn bit by bit
  private phase: C.ActiveTurn['phase'] | null = null;
  private popover: { close(restoreFocus: boolean): void } | null = null;
  private detecting: AbortController | null = null;
  private lastFollowActiveDoc: boolean;
  private cleanups: (() => void)[] = [];
  private boundWindow: Window | null = null;
  private observer: ResizeObserver | null = null;
  private unfollow: () => void = () => {};                           // the document of the window

  constructor(leaf: WorkspaceLeaf, host: SideAskHost) {
    super(leaf);
    this.host = host;
    this.lastFollowActiveDoc = host.settings.followActiveDoc;
    this.navigation = false;
    this.scope = new Scope(host.app.scope);
    // Obsidian would open a link of the note with this key, and keep it from the composer.
    this.scope.register(['Mod'], 'Enter', () => undefined);
    // It also takes Escape as the wish to go back to the note, in a pop-out even before the panel gets the key.
    this.scope.register([], 'Escape', (event) => {
      if (usesEscape(event)) event.preventDefault();
    });
    this.messageHost = {
      app: host.app,
      settings: () => host.settings,
      docPath: () => this.thread?.docPath ?? this.docPath,
      retry: (edited, onStart) => this.askAgain(edited, onStart),
      openSettings: () => host.openSettings(),
      pickModel: () => this.openPicker(),
      annotate: (messageId, annotations) => {
        if (this.thread) host.controller.setAnnotations(this.thread.id, messageId, annotations);
      },
      askAbout: (messageId, passage, note) => this.askAbout(messageId, passage, note),
      attachmentUrl: (ref) => host.controller.attachmentUrl(ref),
      ...(host.desk && { makeOf: (question: string, answer: string) => host.openMaker({ question, answer }, this.ownWindow()) }),
      redraw: (messageId, block, problem, signal) => this.redraw(messageId, block, problem, signal),
      openSource: (source) => {
        const ref = host.sources.refOf(this.docPath, source);        // a note may have another name by now
        openSource(host.app, { kind: source.kind, ref }, this.ownWindow());
      },
      find: (messageId) => {
        if (this.thread) void host.findSources(this.thread.id, messageId);
      },
      goTo: (messageId) => {
        this.place = null;
        this.messages.get(messageId)?.el.scrollIntoView({ block: 'start' });
      },
    };
  }

  getViewType(): string {
    return VIEW_TYPE;
  }

  getDisplayText(): string {
    return 'Side-Ask';
  }

  override getIcon(): string {
    return PANEL_ICON;
  }

  // --------------------------------------------------------------------------------- life cycle

  override async onOpen(): Promise<void> {
    const { controller } = this.host;
    const panel = this.panel = this.build();

    this.cleanups.push(
      () => this.observer?.disconnect(),
      controller.subscribe((event) => this.onEvent(event)),
      this.host.sources.onChange((docPath) => {
        if (docPath === this.docPath) this.showSources();
      }),
      () => this.unfollow(),
      this.containerEl.onWindowMigrated(() => this.checkWindow()),
    );
    // A tab that arrives behind another one reports its move only when it is shown.
    this.registerEvent(this.app.workspace.on('layout-change', () => this.checkWindow()));
    this.registerEvent(this.app.workspace.on('window-close', () => this.closeIfLost()));

    this.checkWindow();
    this.settingsChanged();
    await this.opening;
  }

  override async onClose(): Promise<void> {
    this.popover?.close(false);
    closePopoverOf(this.contentEl);
    this.detecting?.abort();
    for (const cleanup of this.cleanups.splice(0)) cleanup();
    this.clearMessages();
    const { panel } = this;
    this.panel = null;
    this.boundWindow = null;
    this.opening = null;
    if (panel) this.removeChild(panel.composer);
    this.contentEl.empty();
  }

  /**
   * Asked each time, because the panel can be dragged to another window. The leaf knows it at once;
   * its elements get there only with the next layout.
   */
  private ownWindow(): Window {
    return windowOf(this.leaf);
  }

  /** Obsidian forgets to close the views in the second column of a pop-out window that closes. */
  private closeIfLost(): void {
    let attached = false;
    this.app.workspace.iterateAllLeaves((leaf) => { attached ||= leaf === this.leaf; });
    // Not detach(): then "Undo close tab" would bring back the panel instead of the note.
    if (!attached) void this.leaf.setViewState({ type: 'empty' });
  }

  /** Ties the panel to the window it is in now, if that is another one than before. */
  private checkWindow(): void {
    const { panel } = this;
    const win = this.ownWindow();
    if (!panel || win === this.boundWindow) return;
    this.boundWindow = win;
    this.popover?.close(false);          // popovers belong to the old window
    closePopoverOf(this.contentEl);
    this.observeSize(panel);
    this.followWindow();
  }

  /** An observer of one window reports nothing about elements in another. */
  private observeSize(panel: Panel): void {
    this.observer?.disconnect();
    let width = 0;
    this.observer = new (this.ownWindow() as typeof globalThis & Window).ResizeObserver(() => {
      // The composer floats over the messages, so they need as much room below them. It is 0 while hidden.
      this.contentEl.setCssProps({ '--sa-composer-height': `${panel.composer.el.offsetHeight}px` });
      this.followText();
      if (panel.scroller.clientWidth === width) return;
      width = panel.scroller.clientWidth;
      if (width === 0) closePopoverOf(this.contentEl);               // the sidebar was closed, or shows another tab
      panel.tabs.reveal();
    });
    this.observer.observe(panel.list);
    // Not the content box: that shrinks with the room that is set here.
    this.observer.observe(panel.scroller, { box: 'border-box' });
    this.observer.observe(panel.composer.el, { box: 'border-box' });
  }

  /** Every window has its own document and pin. */
  private followWindow(): void {
    const { docs, settings } = this.host;
    const win = this.ownWindow();
    this.unfollow();
    this.unfollow = docs.onChange((snap) => this.onDoc(snap), win);
    const snap = docs.current(win);
    if (!settings.followActiveDoc && docs.pinnedPath(win) === null && snap.path) docs.pin(snap.path, win);
    // The same note keeps its thread: it need not be the latest one.
    if (this.opening && snap.path === this.docPath) this.showHeader();
    else this.loadNote(snap);
  }

  override onResize(): void {
    super.onResize();
    this.panel?.composer.resize();
  }

  // -------------------------------------------------------------------------- called by commands

  /**
   * Puts a passage next to the next question. `tab` says where that is asked: in the tab that is shown,
   * in a `free` one, which is another one while that is answering, or always in a `new` one.
   */
  async addQuote(q: C.QuoteRef, tab: 'shown' | 'free' | 'new' = 'shown'): Promise<void> {
    const { controller, docs } = this.host;
    const win = this.ownWindow();
    // The panel may still be on its way to the note of the window. A pinned note collects quotes from every note.
    if (docs.pinnedPath(win) === null) this.onDoc(docs.current(win));
    const thread = await this.opening;
    if (!thread) return;
    if (tab === 'new' ? !controller.isBlank(thread.id) : tab === 'free' && controller.news(thread.id) === 'answering') this.newThread();
    const same = (other: C.QuoteRef): boolean => other.docPath === q.docPath && other.text === q.text
      && other.range?.startLine === q.range?.startLine && other.page === q.page;
    await this.changeDraft(({ quotes }) => (quotes.some(same) ? {} : { quotes: [...quotes, q] }));
    this.focusComposer();
  }

  /** Sends `prompt` with the quotes of the draft. Text that the user has typed stays in the composer. */
  async ask(prompt: string): Promise<void> {
    await this.submit(prompt, true);
  }

  focusComposer(): void {
    if (this.needsSetup()) this.panel?.onboarding.querySelector('button')?.focus();
    else this.panel?.composer.focus();
  }

  openPicker(): void {
    if (this.needsSetup()) this.focusComposer();
    else this.panel?.composer.openPicker();
  }

  openSources(): void {
    if (this.needsSetup()) this.focusComposer();
    else this.panel?.composer.openSources();
  }

  openSkills(): void {
    if (this.needsSetup()) this.focusComposer();
    else this.panel?.composer.openSkills();
  }

  settingsChanged(): void {
    const { panel } = this;
    if (!panel) return;
    dress(this.contentEl, this.host.settings);
    const follow = this.host.settings.followActiveDoc;
    if (follow !== this.lastFollowActiveDoc) {
      this.lastFollowActiveDoc = follow;
      const { docs } = this.host;
      const win = this.ownWindow();
      if (!follow && docs.pinnedPath(win) === null && this.docPath) docs.pin(this.docPath, win);
      else if (follow && docs.pinnedPath(win) !== null) docs.pin(null, win);
      this.showHeader();
    }
    const setup = this.needsSetup();
    panel.onboarding.toggle(setup);
    panel.composer.el.toggle(!setup);
    panel.composer.setModel(this.model());
    panel.composer.resize();
    this.showEmptyState();
  }

  // ------------------------------------------------------------------------------------- building

  private build(): Panel {
    const { controller } = this.host;
    const root = this.contentEl;
    root.empty();
    root.addClass('side-ask');

    const top = root.createDiv({ cls: 'side-ask-header side-ask-glass' });
    const header = top.createDiv({ cls: 'side-ask-header-row' });
    const pin = iconButton(header, 'pin', 'Pinned. Follow the active note');
    pin.addClass('is-active');
    pin.addEventListener('click', () => this.togglePin());
    const title = header.createDiv({ cls: 'side-ask-title' });
    const partial = header.createSpan({ cls: 'side-ask-badge', text: 'Partial note' });
    const unsaved = header.createSpan({
      cls: 'side-ask-badge mod-warning', text: 'Not saved',
      title: 'This side question could not be written to disk. It is lost when Obsidian closes.',
    });
    const threads = iconButton(header, 'history', 'All side questions');
    threads.setAttribute('aria-haspopup', 'dialog');
    threads.setAttribute('aria-expanded', 'false');
    threads.addEventListener('click', () => {
      if (this.popover) this.popover.close(true);
      else void this.openThreads();
    });
    iconButton(header, 'plus', 'New side question').addEventListener('click', () => this.newThread());
    const more = iconButton(header, 'ellipsis', 'More');
    more.setAttribute('aria-haspopup', 'menu');
    more.addEventListener('click', () => this.openMenu(more));
    iconButton(header, 'x', 'Hide Side-Ask').addEventListener('click', () => void this.host.hidePanel(this.ownWindow()));

    const scrollerId = `side-ask-${newId()}`;
    const tabs = new TabStrip(top, scrollerId, {
      onOpen: (id, byKey) => {
        this.showTab(id);
        if (!byKey) this.focusComposer();
      },
      onClose: (id) => this.closeTabs([id]),
      onMenu: (id, at) => this.openTabMenu(id, at),
    });

    const scroller = root.createDiv({
      cls: 'side-ask-messages', attr: { id: scrollerId, role: 'region', 'aria-label': 'Conversation', tabindex: '0' },
    });
    for (const type of ['wheel', 'pointerdown', 'keydown'] as const) {
      scroller.addEventListener(type, () => { this.place = null; }, { passive: true, capture: true });
    }
    let lastTop = 0;
    scroller.addEventListener('scroll', () => {
      const { scrollTop, scrollHeight, clientHeight } = scroller;
      const left = scrollHeight - scrollTop - clientHeight;
      if (this.place) this.stick = false;                            // not the user, but followText()
      else if (left < 2) this.stick = true;
      // The event comes late, so text may have grown since. Only going up means the user left the end.
      else if (scrollTop < lastTop) this.stick = false;
      else if (left < NEAR_BOTTOM) this.stick = true;
      lastTop = scrollTop;
      this.showJump();
    }, { passive: true });
    // Opening a fold must not push its first line out of view.
    scroller.addEventListener('click', (event) => {
      if ((event.target as Element).closest('summary')) this.stick = false;
    });
    const empty = scroller.createDiv({ cls: 'side-ask-empty' });
    const list = scroller.createDiv({ cls: 'side-ask-list' });
    const jump = iconButton(root, 'arrow-down', 'Jump to the latest');
    jump.addClasses(['side-ask-jump', 'side-ask-glass']);
    jump.addEventListener('click', () => {
      this.stick = true;
      this.followText();
      this.focusComposer();             // the button is gone now
    });
    jump.hide();

    const onboarding = this.buildOnboarding(root);
    const composer = this.addChild(new Composer(root, {
      settings: () => this.host.settings,
      skills: this.host.skills,
      docPath: () => this.docPath,
      impliedQuestion: (draft) => impliedQuestion(draft, usedSkills(this.thread), this.docPath !== ''),
      onDraft: (change) => {
        if (this.thread) controller.setDraft(this.thread.id, change);
        else this.typed = change.text ?? this.typed;
      },
      onSend: (question, inNewTab) => void (inNewTab ? this.askInNewTab(question) : this.submit(question, false)),
      onBusy: () => new Notice(`Side-Ask is still answering. ${Platform.isMacOS ? 'Cmd' : 'Ctrl'}+Enter asks in a new tab.`),
      onPreset: (prompt) => {
        const quoted = this.thread !== null && controller.draft(this.thread.id).quotes.length > 0;
        void this.ask(quoted ? prompt : withSection(prompt, this.host.docs.current(this.ownWindow())));
      },
      onSkill: (skill) => this.toggleSkill(skill),
      onFiles: (files) => void this.attach(files),
      onDetach: (id) => {
        if (this.thread) controller.detach(this.thread.id, id);
      },
      attachmentUrl: (ref) => controller.attachmentUrl(ref),
      openSources: (at) => openSources({ ...at, host: this.host, docPath: this.docPath, model: () => this.model() }),
      onStop: () => {
        if (this.thread) controller.stop(this.thread.id);
      },
      onModel: (ref) => {
        if (this.thread) this.host.memory.picks.set(this.thread.id, ref);
        composer.setModel(ref);
      },
      onToggleFavorite: (ref) => {
        const { settings } = this.host;
        const rest = settings.favorites.filter((f) => f.subscriptionId !== ref.subscriptionId || f.modelId !== ref.modelId);
        settings.favorites = rest.length < settings.favorites.length ? rest : [...rest, { ...ref }];
        void this.saveSettings();
      },
      onToggleFavoriteSkill: (id) => {
        starSkill(this.host.settings, id);
        void this.saveSettings();
      },
      onRefreshModels: (subscriptionId) => this.host.refreshModels(subscriptionId),
    }));
    return { title, partial, unsaved, pin, threads, more, tabs, scroller, list, empty, jump, onboarding, composer };
  }

  private buildOnboarding(root: HTMLElement): HTMLElement {
    const card = root.createDiv({ cls: 'side-ask-onboarding', attr: { role: 'group', 'aria-label': 'Set up Side-Ask' } });
    card.createDiv({ cls: 'side-ask-onboarding-title', text: 'Connect a subscription' });
    card.createEl('p', { text: 'Side-Ask answers with the AI tools you are already signed in to on this computer, such as Claude or Codex.' });
    const status = card.createEl('p', { cls: 'side-ask-onboarding-status', attr: { role: 'status' } });
    status.hide();
    const buttons = card.createDiv({ cls: 'side-ask-onboarding-buttons' });
    const detect = buttons.createEl('button', { cls: 'mod-cta', type: 'button', text: 'Detect local CLIs' });
    const open = buttons.createEl('button', { type: 'button', text: 'Open Settings' });
    open.addEventListener('click', () => this.host.openSettings());
    detect.addEventListener('click', () => void this.detect(detect, status));
    return card;
  }

  /** Shows what is installed. Adding needs the user's choice, which the settings ask for. */
  private async detect(button: HTMLButtonElement, status: HTMLElement): Promise<void> {
    const abort = this.detecting = new AbortController();
    button.disabled = true;
    status.show();
    status.setText('Looking for installed CLIs…');
    try {
      const found = await this.host.detect(abort.signal);
      if (abort.signal.aborted) return;
      status.setText(found.length > 0
        ? `Found ${found.map((d) => d.suggestedLabel).join(', ')}. Choose in Settings which to add.`
        : 'No supported CLI was found. You can add a subscription by hand in Settings.');
      if (found.length > 0) this.host.openSettings();
    } catch (e) {
      if (abort.signal.aborted) return;
      console.error('Side-Ask: detection failed', e);
      status.setText('Detection did not finish. You can add a subscription by hand in Settings.');
    } finally {
      button.disabled = false;
    }
  }

  private needsSetup(): boolean {
    return this.host.settings.subscriptions.length === 0;
  }

  private async saveSettings(): Promise<void> {
    try {
      await this.host.saveSettings();
    } catch (e) {
      console.error('Side-Ask: could not save the settings', e);
      new Notice('Could not save the Side-Ask settings');
    }
  }

  // ------------------------------------------------------------------------------- note and thread

  private onDoc(snap: C.DocSnapshot): void {
    if (snap.path === this.docPath) {
      this.showHeader();
      return;
    }
    const { settings, docs } = this.host;
    const win = this.ownWindow();
    if (!settings.followActiveDoc && docs.pinnedPath(win) === null) {
      if (this.docPath) return;
      if (snap.path) docs.pin(snap.path, win);
    }
    this.loadNote(snap);
  }

  private loadNote(snap: C.DocSnapshot): void {
    const { controller, memory } = this.host;
    closePopoverOf(this.contentEl);      // first, because a note on a highlight is saved when it closes
    this.popover?.close(false);
    this.docPath = snap.path;
    this.panel?.composer.setPlaceholder(snap.path ? 'Ask about this note, or type / for skills' : 'Ask a question…');
    this.showWhenOpen(controller.openLatest(snap.path, memory.last(this.ownWindow(), snap.path)?.id));
  }

  /** Shows a thread once it is loaded, unless something else was opened meanwhile. */
  private showWhenOpen(opening: Promise<C.Thread>): void {
    this.keepPlace();
    const { typed, opening: before } = this;
    this.thread = null;                  // what is typed from now on is for the next one
    this.typed = '';
    this.choice++;
    // The thread that it was typed for does not show up any more, but keeps it.
    if (typed) before?.then((thread) => this.addText(thread, typed), () => {});
    this.opening = opening;
    this.panel?.composer.setDraft(NO_DRAFT);
    this.panel?.composer.setBusy(false);
    this.showHeader();
    this.showTabs();
    opening.then((thread) => {
      if (this.opening === opening && this.panel) this.showThread(thread);
    }, (e: unknown) => {
      console.error('Side-Ask: could not open a thread', e);
      new Notice('Could not open the side question');
    });
  }

  /** For a thread that is in memory. */
  private showNow(thread: C.Thread): void {
    this.choice++;
    this.opening = Promise.resolve(thread);
    this.showThread(thread);
  }

  private showThread(thread: C.Thread): void {
    const { controller, memory } = this.host;
    if (thread !== this.thread) {
      this.keepPlace();
      this.clearMessages();
    }
    this.thread = thread;
    this.threadPath = thread.docPath;
    memory.show(this.ownWindow(), thread.id);
    const { typed } = this;
    this.typed = '';
    if (typed) this.addText(thread, typed);
    this.panel?.composer.setDraft(controller.draft(thread.id));
    this.place = this.places.get(thread.id) ?? null;
    this.stick = !this.place;
    this.renderMessages();
    this.panel?.composer.setModel(this.model());
    this.showHeader();
    this.showTabs();
    this.followText();
    this.showNews();
  }

  /** Puts what was typed while a thread was loading behind what waits in it. */
  private addText({ id }: C.Thread, typed: string): void {
    const { controller } = this.host;
    const { text } = controller.draft(id);
    controller.setDraft(id, { text: text ? `${text} ${typed}` : typed });
  }

  /** Remembers where the user is reading. Not if that is the end, because there every thread opens. */
  private keepPlace(): void {
    const { panel, thread } = this;
    if (!panel || !thread || !panel.scroller.isShown()) return;
    this.places.delete(thread.id);
    if (this.stick) return;
    const { top } = panel.scroller.getBoundingClientRect();
    const line = top + panel.scroller.clientHeight / 3;
    for (const [messageId, { el }] of this.messages) {
      const rect = el.getBoundingClientRect();
      if (rect.bottom > line) {
        this.places.set(thread.id, { messageId, top: rect.top - top });
        return;
      }
    }
  }

  private model(thread = this.thread): C.ModelRef | null {
    return resolveModel(this.host.settings, (thread && this.host.memory.picks.get(thread.id)) ?? thread?.lastModel);
  }

  /** Has the chosen model draw a block of an answer as a diagram, and puts that in its place. */
  private async redraw(messageId: string, block: Fence, problem: string | undefined, signal: AbortSignal): Promise<void> {
    const { controller } = this.host;
    const { thread } = this;
    const message = thread?.messages.find(({ id }) => id === messageId);
    if (!thread || !message) return;
    const model = this.model(thread) ?? message.model;
    if (!model) throw new Error('Choose a model first.');
    const source = await askForDiagram(async ({ system, user }) => {
      let answer = '';
      const flatPromptWithSystem = `<system>\n${system}\n</system>\n\n${user}`;
      await this.host.stream(model, {
        requestId: newId(), system, turns: [{ role: 'user', content: user }],
        flatPrompt: user, flatPromptWithSystem, estimatedTokens: estimateTokens(flatPromptWithSystem),
      }, signal, (delta) => {
        answer += delta;
      });
      return answer;
    }, block, message.text, problem);
    signal.throwIfAborted();
    const before = fences(message.text).find(({ info, body }) => info === block.info && body === block.body);
    const from = before && message.text.slice(before.from, before.to);
    const to = before && fenced(source, before.prefix);
    if (!from || !to || !controller.replaceInAnswer(thread.id, messageId, from, to)) throw new Error('The answer has changed in the meantime.');
    noticeWithButton('Drawn as a diagram', 'Undo', () => void controller.replaceInAnswer(thread.id, messageId, to, from));
  }

  // ------------------------------------------------------------------------------------------ tabs

  /** Opens another side question in a tab of its own. The others stay as they are, and go on answering. */
  newThread(): void {
    const { controller } = this.host;
    if (this.thread) controller.openTab(this.thread.id);
    const thread = this.emptyThread();
    controller.openTab(thread.id);
    this.showNow(thread);
    this.focusComposer();
  }

  /** With the model that is chosen now. */
  private emptyThread(): C.Thread {
    const { controller, memory } = this.host;
    const model = this.model();
    const thread = controller.newThread(this.docPath);
    if (model) memory.picks.set(thread.id, model);
    return thread;
  }

  /** The open tabs of the note. The thread that came with the note is shown with them, but is none until it is used. */
  private tabs(): C.Thread[] {
    const tabs = this.host.controller.tabs(this.docPath);
    const { thread } = this;
    return !thread || tabs.includes(thread) ? tabs : [thread, ...tabs];
  }

  private showTab(id: string): void {
    const thread = this.host.controller.thread(id);
    if (thread && thread !== this.thread) this.showNow(thread);
  }

  /** Goes `by` tabs to the right, and on from the other end. */
  stepTab(by: 1 | -1): void {
    const tabs = this.tabs();
    const at = tabs.findIndex((tab) => tab === this.thread);
    const next = tabs.at((at + by) % Math.max(tabs.length, 1));
    if (next) this.showTab(next.id);
    this.focusComposer();
  }

  closeTab(): void {
    if (this.thread) this.closeTabs([this.thread.id]);
    this.focusComposer();
  }

  /** The threads stay in the list of all side questions. One that was never sent is gone, so that can be undone. */
  private closeTabs(ids: string[]): void {
    const { controller, memory } = this.host;
    const threads = ids.flatMap((id) => controller.thread(id) ?? []);
    if (threads.length === 0) return;
    const isUnsent = ({ id, messages }: C.Thread): boolean => messages.length === 0 && !controller.isBlank(id);
    const unsent = threads.filter(isUnsent);
    if (this.thread && ids.includes(this.thread.id)) this.showNow(this.neighbour(ids) ?? this.emptyThread());
    const undo = threads.map(({ id }) => {
      memory.forget(this.ownWindow(), id);
      return controller.closeTab(id);
    });
    if (unsent.length === 0) return;
    noticeWithButton(unsent.length === 1 ? 'Closed a question that was not sent' : `Closed ${unsent.length} questions that were not sent`, 'Undo', () => {
      for (const reopen of undo) reopen();
      void this.openThread(unsent[0]!.id);
    });
  }

  /** The tab that takes over when others go: the next one, or else the one before. */
  private neighbour(gone: string[]): C.Thread | null {
    const ids = this.panel?.tabs.ids ?? [];
    const at = ids.indexOf(this.thread?.id ?? '');
    for (const id of [...ids.slice(at + 1), ...ids.slice(0, Math.max(at, 0)).reverse()]) {
      const thread = gone.includes(id) ? null : this.host.controller.thread(id);
      if (thread?.docPath === this.docPath) return thread;
    }
    return null;
  }

  private showTabs(): void {
    const { panel, thread } = this;
    if (!panel) return;
    const { controller } = this.host;
    const tabs = this.tabs();
    const isShown = tabs.length > 1;
    if (this.contentEl.hasClass('has-tabs') !== isShown) {
      this.contentEl.toggleClass('has-tabs', isShown);
      panel.scroller.setAttribute('role', isShown ? 'tabpanel' : 'region');
      this.followText();                 // the header takes more room, or less
    }
    const hadFocus = panel.tabs.el.contains(panel.tabs.el.ownerDocument.activeElement);
    panel.tabs.show(tabs.map((tab) => ({ id: tab.id, title: controller.label(tab), news: controller.news(tab.id) })), thread?.id);
    if (hadFocus && !isShown) this.focusComposer();                  // the strip is gone

    // What the tabs do not tell: news of other notes, and of threads whose tab was closed.
    const news = controller.withNews().filter(({ id }) => !tabs.some((tab) => tab.id === id)).map((other) => other.news);
    const first = (['answering', 'failed', 'answered'] as const).find((kind) => news.includes(kind));
    panel.threads.toggleClass('is-live', first === 'answering');
    panel.threads.toggleClass('is-new', first === 'answered' || first === 'failed');
    setLabel(panel.threads, first ? `All side questions (${NEWS_TEXT[first].toLowerCase()})` : 'All side questions');
  }

  /** The panel shows how the last turn ended, so that is not new any more. */
  private showNews(): void {
    const reason = this.thread && this.host.controller.seen(this.thread.id);
    // Nothing else tells this, because the old answer is still there.
    if (reason) new Notice(`The retry failed, so the old answer stays. ${reason}`);
  }

  private togglePin(): void {
    const { docs } = this.host;
    const win = this.ownWindow();
    const { path } = docs.current(win);
    if (docs.pinnedPath(win) !== null) docs.pin(null, win);
    else if (path) docs.pin(path, win);
    else new Notice('Open a note to pin it');
    this.showHeader();
  }

  // ---------------------------------------------------------------------------------------- asking

  /** Moves the question, with all that goes with it, to a tab of its own. */
  private async askInNewTab(question: string): Promise<void> {
    const { controller } = this.host;
    const thread = await this.opening;
    if (!thread || thread !== this.thread) return;                   // the user went on to another note
    if (thread.messages.length > 0) {
      const draft = controller.draft(thread.id);
      controller.setDraft(thread.id, { text: '', quotes: [], excerpts: [], attachments: [] });
      this.newThread();
      await this.changeDraft(() => draft);
    }
    await this.submit(question, false);
  }

  private async submit(question: string, fromCommand: boolean): Promise<void> {
    const { controller } = this.host;
    const { opening } = this;
    if (!question.trim() || !opening) return;
    if (this.reading > 0) {
      new Notice('Side-Ask is still reading a file. Ask again in a moment.');
      return;
    }
    // Enter may come before the thread of a new note is loaded. What waits in that thread stays there then.
    const keepText = fromCommand || !this.thread;
    if (!fromCommand) this.typed = '';   // that is the question
    const thread = await opening;
    const draft = controller.draft(thread.id);
    const refuse = (): void => {
      // Do not lose a question that came from a command.
      if (keepText && !draft.text.trim()) controller.setDraft(thread.id, { text: question });
    };
    if (controller.active().some((turn) => turn.threadId === thread.id)) {
      refuse();
      new Notice('Side-Ask is still answering. Stop it or wait for the answer.');
      return;
    }
    const model = this.model(thread);
    if (!model) {
      refuse();
      this.openPicker();
      return;
    }

    // Skills stay for the next question, as the model does.
    const { quotes, excerpts, skills, attachments } = draft;
    controller.setDraft(thread.id, { text: keepText ? draft.text : '', quotes: [], excerpts: [], skills, attachments: [] });
    this.toEnd(thread);
    try {
      const turn = controller.send({ threadId: thread.id, question: question.trim(), quotes, excerpts, skills, attachments, model });
      this.host.memory.picks.delete(thread.id);     // the thread remembers it from now on
      await turn;
    } catch (e) {
      controller.setDraft(thread.id, { text: keepText && draft.text.trim() ? draft.text : question, quotes, excerpts, attachments });
      this.reportMisuse(e);
    }
  }

  /** Follows the text of an answer that starts now, if the user still looks at that thread. */
  private toEnd(thread: C.Thread): void {
    this.places.delete(thread.id);
    if (thread !== this.thread) return;
    this.place = null;
    this.stick = true;
  }

  /** Also for a thread that is still being loaded. */
  private async changeDraft(change: (draft: C.Draft) => Partial<C.Draft>): Promise<void> {
    const { controller } = this.host;
    const thread = this.thread ?? await this.opening;
    if (thread) controller.setDraft(thread.id, change(controller.draft(thread.id)));
  }

  /** For the thread that is shown now, also if the user goes on to another one while the files are read. */
  private async attach(files: File[]): Promise<void> {
    const { controller } = this.host;
    this.reading++;
    this.panel?.composer.setReading(true);
    try {
      const thread = this.thread ?? await this.opening;
      if (!thread) return;
      for (const file of files) {
        if (controller.draft(thread.id).attachments.length >= MAX_ATTACHMENTS) {
          new Notice(`A question can have ${MAX_ATTACHMENTS} attachments. The others were left out.`);
          break;
        }
        try {
          const read = await readFile(file);
          controller.attach(thread.id, read.file, read.bytes);
          if (read.cut) new Notice(`“${read.file.name}” is too long. Only its start is kept.`);
        } catch (e) {
          if (!(e instanceof AttachError)) console.error('Side-Ask: could not attach a file', e);
          new Notice(e instanceof AttachError ? e.message : 'Could not attach the file');
        }
      }
    } finally {
      this.reading--;
      this.panel?.composer.setReading(this.reading > 0);
    }
  }

  private askAbout(messageId: string, passage: string, note = ''): void {
    void this.changeDraft(({ text, excerpts }) => {
      const known = excerpts.some((other) => other.messageId === messageId && other.text === passage);
      return {
        ...(!known && { excerpts: [...excerpts, { id: newId(), messageId, text: passage }] }),
        ...(note && !text.trim() && { text: note }),
      };
    });
    this.focusComposer();
  }

  private toggleSkill({ id, name }: C.SkillInfo): void {
    void this.changeDraft(({ skills }) => {
      const rest = skills.filter((other) => other.id !== id);
      if (rest.length < skills.length) return { skills: rest };
      if (skills.length < MAX_SKILLS) return { skills: [...skills, { id, name }] };
      new Notice(`A question can use ${MAX_SKILLS} skills. Remove one first.`);
      return {};
    });
  }

  /** The new answer replaces the old one with everything that was marked in it. */
  private askAgain(edited?: string, onStart?: () => void): void {
    const count = this.thread?.messages.at(-1)?.annotations?.length ?? 0;
    if (count === 0) {
      void this.retry(edited, onStart);
      return;
    }
    new ConfirmModal(this.app, {
      title: 'Replace this answer?',
      body: `A new answer deletes the ${count === 1 ? 'highlight' : `${count} highlights`} in this one, and the notes on ${count === 1 ? 'it' : 'them'}. To keep them, ask in a new message instead.`,
      action: 'Replace answer',
      onConfirm: async () => void this.retry(edited, onStart),
    }).open();
  }

  private async retry(edited?: string, onStart?: () => void): Promise<void> {
    const { thread } = this;
    const model = this.model();
    if (!thread) return;
    if (!model) {
      this.openPicker();
      return;
    }
    onStart?.();
    this.toEnd(thread);
    this.focusComposer();               // the clicked button is about to go
    try {
      const turn = this.host.controller.retry(thread.id, model, edited);
      this.host.memory.picks.delete(thread.id);
      await turn;
    } catch (e) {
      this.reportMisuse(e);
    }
  }

  private reportMisuse(e: unknown): void {
    console.error('Side-Ask: could not ask', e);
    new Notice('Side-Ask could not send the question');
  }

  // --------------------------------------------------------------------------------------- updates

  private onEvent(event: C.ControllerEvent): void {
    const { thread } = this;
    if (!this.panel) return;
    const threadId = event.type === 'turn' ? event.turn.threadId : 'threadId' in event ? event.threadId : null;
    if (thread && thread.id === threadId) this.update(thread, event);
    if (event.type !== 'turn') this.showTabs();                      // text that comes in is no news for them
  }

  /** Something happened in the thread that is shown. */
  private update(thread: C.Thread, event: C.ControllerEvent): void {
    const { controller } = this.host;
    switch (event.type) {
      case 'draft':
        this.panel?.composer.setDraft(controller.draft(thread.id));
        break;
      case 'deleted': {
        const next = this.neighbour([thread.id]);
        if (next) this.showNow(next);
        else this.showWhenOpen(controller.openLatest(this.docPath));
        break;
      }
      case 'thread':
        if (thread.docPath !== this.threadPath) {                    // the note was renamed
          if (this.docPath === this.threadPath) this.docPath = thread.docPath;
          this.threadPath = thread.docPath;
        }
        this.renderMessages();
        this.showHeader();
        break;
      case 'turn': {
        const newPhase = event.turn.phase !== this.phase;
        this.phase = event.turn.phase;
        const view = this.messages.get(event.turn.assistantMessageId);
        if (view instanceof AssistantMessage) view.showTurn(event.turn);
        else this.renderMessages();     // the first sign of a retry
        if (newPhase) this.showHeader();     // what was sent is known now
        break;
      }
      case 'turn-end':
        this.renderMessages();
        this.showNews();
        break;
    }
  }

  /** Brings the list in line with the thread. A retry has no message of its own until it has text. */
  private renderMessages(): void {
    const { panel, thread } = this;
    if (!panel || !thread) return;
    const turn = this.host.controller.active().find((t) => t.threadId === thread.id);
    const wanted: { id: string; msg?: C.ChatMessage }[] = thread.messages.map((msg) => ({ id: msg.id, msg }));
    if (turn && !wanted.some(({ id }) => id === turn.assistantMessageId)) wanted.push({ id: turn.assistantMessageId });

    for (const [id, view] of this.messages) {
      if (wanted.some((w) => w.id === id)) continue;
      this.removeChild(view);
      view.el.remove();
      this.messages.delete(id);
    }
    wanted.forEach(({ id, msg }, n) => {
      let view = this.messages.get(id);
      if (!view) {
        view = this.addChild(msg?.role === 'user'
          ? new UserMessage(panel.list, this.messageHost, msg) : new AssistantMessage(panel.list, this.messageHost));
        this.messages.set(id, view);
      }
      if (panel.list.children[n] !== view.el) panel.list.insertBefore(view.el, panel.list.children[n] ?? null);
      const isLast = n >= thread.messages.length - 2;                // the last question or its answer
      if (view instanceof UserMessage) view.show((isLast && turn?.edited) || msg!.text, isLast && !turn);
      else if (turn?.assistantMessageId === id) view.showTurn(turn);
      else if (msg) view.showFinal(msg, thread.messages[n - 1], isLast && !turn, isLast && !!turn);
    });
    panel.composer.setBusy(turn !== undefined);
    panel.composer.update();            // what Enter asks can depend on the last question
    this.showEmptyState();
  }

  private clearMessages(): void {
    for (const view of this.messages.values()) {
      this.removeChild(view);
      view.el.remove();
    }
    this.messages.clear();
    this.phase = null;
  }

  /** Stays at the end, or at the place where the user was. */
  private followText(): void {
    const scroller = this.panel?.scroller;
    const el = this.messages.get(this.place?.messageId ?? '')?.el;
    if (scroller && this.stick) scroller.scrollTop = scroller.scrollHeight;
    else if (scroller && this.place && el) {
      scroller.scrollTop += el.getBoundingClientRect().top - scroller.getBoundingClientRect().top - this.place.top;
    }
    this.showJump();
  }

  private showJump(): void {
    const { panel } = this;
    if (!panel) return;
    const { scrollTop, scrollHeight, clientHeight } = panel.scroller;
    panel.jump.toggle(!this.stick && scrollHeight - scrollTop - clientHeight >= NEAR_BOTTOM);
  }

  private showSources(): void {
    const { sources } = this.host;
    this.panel?.composer.setSources(sources.known(this.docPath), sources.job(this.docPath) !== null);
  }

  private showHeader(): void {
    const { panel, thread } = this;
    if (!panel) return;
    this.showSources();
    const { docs, controller } = this.host;
    const win = this.ownWindow();
    const snap = docs.current(win);
    const name = snap.path === this.docPath && snap.title ? snap.title : noteName(this.docPath);
    panel.title.setText(name || 'No note open');
    panel.title.title = this.docPath;

    const { partialRanges, cutFiles, unsaved } = thread ? controller.threadStatus(thread.id) : { partialRanges: null, cutFiles: [], unsaved: false };
    panel.partial.toggle(partialRanges !== null || cutFiles.length > 0);
    panel.partial.setText(partialRanges ? 'Partial note' : cutFiles.length > 1 ? 'Partial files' : 'Partial file');
    setLabel(panel.partial, [
      partialRanges && `The note is too long to send whole. Sent last: ${partialRanges.map(citationLabel).join(', ')}.`,
      ...cutFiles.map(({ name, parts }) => `“${name}” is long. The ${parts!.sent} of ${parts!.of} parts that fit the question best were sent.`),
    ].filter(Boolean).join(' '));
    panel.unsaved.toggle(unsaved);

    panel.pin.toggle(docs.pinnedPath(win) !== null);
  }

  private showEmptyState(): void {
    const { panel } = this;
    if (!panel) return;
    panel.empty.toggle(this.thread?.messages.length === 0 && !this.needsSetup());
    const { kind } = this.host.docs.current(this.ownWindow());
    const hints: Record<C.DocSnapshot['kind'], [title: string, hint: string]> = {
      markdown: ['Ask about this note', 'Select a passage in it to quote it here, or type / to use a skill.'],
      pdf: ['Ask about this PDF', 'Side-Ask sees its name and the passages you quote. To have all of its text read, add it in Sources.'],
      other: ['Ask about this file', 'Side-Ask sees only its name.'],
      none: ['Ask a question', 'Open a note to ask about it.'],
    };
    const [title, hint] = hints[kind];
    if (panel.empty.firstChild?.textContent === title) return;
    panel.empty.empty();
    panel.empty.createDiv({ cls: 'side-ask-empty-title', text: title });
    panel.empty.createDiv({ text: hint });
  }

  // --------------------------------------------------------------------------------------- threads

  private async openThreads(rename?: string): Promise<void> {
    const { panel } = this;
    if (!panel) return;
    this.popover?.close(false);
    let popover: SideAskView['popover'] = null;
    await openThreadList({
      root: this.contentEl, button: panel.threads, host: this.host,
      docPath: this.docPath, current: () => this.thread, ...(rename && { rename }),
      onOpen: (docPath, id) => void (docPath === this.docPath ? this.openThread(id) : this.goToThread(docPath, id)),
      onCloseTabs: (ids) => this.closeTabs(ids),
      onClose: () => {
        if (this.popover === popover) this.popover = null;
      },
    }, (close) => {
      this.popover = popover = { close };
    });
  }

  private openMenu(button: HTMLElement): void {
    const { docs, controller } = this.host;
    const { thread } = this;
    const pinned = docs.pinnedPath(this.ownWindow()) !== null;
    const isEmpty = !thread || thread.messages.length === 0;
    const isLive = controller.active().some((turn) => turn.threadId === thread?.id);
    const marks = thread?.messages.reduce((sum, message) => sum + (message.annotations?.length ?? 0), 0) ?? 0;

    const menu = new Menu();
    const add = (title: string, icon: string, isDisabled: boolean, run: () => void, isWarning = false): void => {
      menu.addItem((item) => item.setTitle(title).setIcon(icon).setDisabled(isDisabled).setWarning(isWarning).onClick(run));
    };
    add(pinned ? 'Follow the active note' : 'Pin to this note', pinned ? 'pin-off' : 'pin', false, () => this.togglePin());
    menu.addSeparator();
    add(marks > 0 ? `Highlights and notes (${marks})` : 'Highlights and notes', 'highlighter', marks === 0, () => this.openMarks(button));
    add('Save as a note', 'file-plus', isEmpty || isLive, () => void this.saveThread());
    add('Rename', 'pencil', isEmpty, () => void this.openThreads(thread?.id));
    add('Delete', 'trash-2', isEmpty || isLive, () => {
      if (thread) confirmDelete(this.host, thread.docPath, { id: thread.id, title: thread.title, count: thread.messages.length });
    }, true);
    menu.addSeparator();
    add('Settings', 'settings', false, () => this.host.openSettings());
    const rect = button.getBoundingClientRect();
    menu.showAtPosition({ x: rect.right, y: rect.bottom + 4, left: true }, button.ownerDocument);
  }

  private openTabMenu(id: string, at: { x: number; y: number }): void {
    const { controller } = this.host;
    const thread = controller.thread(id);
    if (!thread) return;
    const count = thread.messages.length;
    const others = this.tabs().map((tab) => tab.id).filter((other) => other !== id);
    const menu = new Menu();
    menu.addItem((item) => item.setTitle('Close').setIcon('x').onClick(() => this.closeTabs([id])));
    menu.addItem((item) => item.setTitle('Close others').setIcon('copy-x').setDisabled(others.length === 0).onClick(() => {
      this.showTab(id);
      this.closeTabs(others);
    }));
    menu.addSeparator();
    menu.addItem((item) => item.setTitle('Rename').setIcon('pencil').setDisabled(count === 0).onClick(() => void this.openThreads(id)));
    menu.addItem((item) => item.setTitle('Delete').setIcon('trash-2').setWarning(true)
      .setDisabled(count === 0 || controller.news(id) === 'answering')
      .onClick(() => confirmDelete(this.host, thread.docPath, { id, title: thread.title, count })));
    menu.showAtPosition(at, this.contentEl.ownerDocument);
  }

  /** Lists what was marked in the thread, by question. */
  private openMarks(button: HTMLElement): void {
    const { thread } = this;
    if (!thread) return;
    openListPicker<PickerItem & { messageId: string }>({
      anchor: button, settings: this.host.settings,
      label: 'Highlights and notes', search: 'Search highlights and notes', list: 'Highlights and notes',
      groups: (query) => {
        const words = query.toLowerCase().split(/\s+/).filter(Boolean);
        return thread.messages.flatMap(({ id: messageId, annotations = [] }, n) => {
          const items = [...annotations].sort((a, b) => a.start - b.start)
            .map(({ id, text, markdown, note = '' }) => ({ id, messageId, label: excerpt(markdown ?? text), detail: note }))
            .filter(({ label, detail }) => words.every((word) => `${label} ${detail}`.toLowerCase().includes(word)));
          return items.length > 0 ? [{ id: messageId, label: excerpt(thread.messages[n - 1]?.text ?? ''), items }] : [];
        });
      },
      nothing: (query) => `No highlight or note has “${query}”`,
      onPick: ({ id, messageId }) => {
        this.place = null;
        const view = this.messages.get(messageId);
        if (view instanceof AssistantMessage && !view.goToMark(id)) view.el.scrollIntoView({ block: 'start' });
      },
      onClose: () => undefined,
    });
  }

  private async saveThread(): Promise<void> {
    if (!this.thread) return;
    try {
      const file = await saveThread(this.app, this.thread);
      noticeWithButton(`Saved as “${file.basename}”`, 'Open note', () => void this.app.workspace.openLinkText(file.path, '', true));
    } catch (e) {
      console.error('Side-Ask: could not save a thread as a note', e);
      new Notice('Could not save this as a note');
    }
  }

  /** Opens a thread of this note in a tab. One with nothing in it makes room for that. */
  private async openThread(id: string): Promise<void> {
    const { controller } = this.host;
    this.focusComposer();
    const mine = ++this.choice;
    const thread = await controller.open(this.docPath, id);
    if (!thread) {
      new Notice('That side question could not be read');
      return;
    }
    // The user went on to another note or tab.
    if (!this.panel || this.choice !== mine || thread.docPath !== this.docPath) return;
    const { thread: before } = this;
    const isInTheWay = before !== null && before !== thread && controller.isBlank(before.id);
    if (before && !isInTheWay) controller.openTab(before.id);
    controller.openTab(id);
    this.showNow(thread);
    if (isInTheWay) controller.closeTab(before.id);
  }

  /** Goes to another note, and to a thread there. */
  private async goToThread(docPath: string, id: string): Promise<void> {
    const { app, controller, docs, memory } = this.host;
    const { workspace } = app;
    const win = this.ownWindow();
    const mine = ++this.choice;
    if (!await controller.open(docPath, id)) {
      new Notice('That side question could not be read');
      return;
    }
    if (!this.panel || this.choice !== mine) return;             // the user went on to something else
    controller.openTab(id);
    memory.show(win, id);                // the panel follows the note, and shows this thread then
    if (docs.pinnedPath(win) !== null || !docPath) docs.pin(docPath || null, win);
    if (!docPath) {
      await docs.refresh(win);          // announces the end of the pin now, not after the thread is shown
      if (this.docPath !== '') this.loadNote({ ...docs.current(win), path: '', title: '', kind: 'none' });
      return;
    }
    const open = contentLeaves(app, win).find((leaf) => leafPath(leaf) === docPath);
    if (open) workspace.setActiveLeaf(open, { focus: true });
    else await workspace.openLinkText(docPath, '');
  }
}

// ---------------------------------------------------------------------------------------- helpers

/** Whether Escape closes or stops something in the panel or in one of its popovers. */
function usesEscape({ target, isComposing }: KeyboardEvent): boolean {
  const el = target as Element | null;
  if (!el?.closest) return false;
  if (isComposing) return !!el.closest('.side-ask-ui');              // it ends the composition, nothing else
  return !!el.closest('.side-ask-popover, .side-ask-threads, .side-ask-question-input, .side-ask-composer.is-busy')
    || !!el.ownerDocument.querySelector('.side-ask-selection-btn');  // these buttons never have the focus
}

/** Without a quote, a preset is about the section at the cursor. Names it, so that the model need not guess. */
function withSection(prompt: string, doc: C.DocSnapshot): string {
  const { cursorLine, headings } = doc;
  if (doc.kind !== 'markdown' || cursorLine === undefined) return prompt;
  const at = headings.findLastIndex((h) => h.line <= cursorLine);
  const heading = headings[at];
  if (!heading) return prompt;
  const next = headings.slice(at + 1).find((h) => h.level <= heading.level);
  const range = { startLine: heading.line, endLine: next ? next.line - 1 : doc.text.split('\n').length };
  return `${prompt}\n\nThis is about the section “${heading.text}” (${citationLabel(range)}).`;
}

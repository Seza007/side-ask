import { Component, ItemView, Menu, Notice, setIcon } from 'obsidian';
import type { ViewStateResult, WorkspaceLeaf } from 'obsidian';
import { canWrite } from '../artifacts/service';
import type { ArtifactInfo, ArtifactKind, ArtifactService, Job } from '../artifacts/service';
import { COPY_FORMATS } from '../artifacts/copy';
import type { CopyFormat } from '../artifacts/copy';
import { DOWNLOAD_MB } from '../artifacts/runtime';
import { describeModel } from '../chat/controller';
import { ARTIFACT_VIEW_TYPE, STUDIO } from '../contracts';
import type * as C from '../contracts';
import { ArtifactBar } from './artifact-bar';
import { iconButton } from './controls';
import { MakeForm } from './make-form';
import type { MakeChoice, MakeContext, MakeDraft } from './make-form';
import { renderPassage } from './markdown';
import { PageFrame } from './page-frame';
import { dress } from './surface';

export const ARTIFACT_ICON = 'shapes';

export interface ArtifactHost {
  readonly settings: C.PluginSettings;
  readonly artifacts: ArtifactService;
  readonly vaultId: string;
  readonly copies: { isKept(id: string): Promise<boolean>; keep(id: string, isOn: boolean): Promise<void> };
  saveCopy(id: string, format: CopyFormat, win: Window): Promise<void>;
  /** What was typed below each artifact and not sent, and the model chosen there for one that an agent still has. */
  readonly drafts: Map<string, { text?: string; model?: C.ModelRef }>;
  /** What is chosen on the first page. */
  readonly draft: MakeDraft;
  usualModel(): C.ModelRef | null;
  /** The note that something can be made from. `path`: the one that the person has chosen. */
  noteFor(win: Window, path?: string): Promise<{ path: string; context: MakeContext }>;
  chooseNote(onChoose: (path: string) => void): void;
  makeNew(choice: MakeChoice, win: Window, docPath: string): Promise<void>;
  toggleFavorite(ref: C.ModelRef): void;
  refreshModels(subscriptionId: string): Promise<void>;
}

/** Who made an artifact, by the name that the program knows them under. */
const MAKERS: Record<string, string> = {
  obsidian: STUDIO, 'claude-code': 'Claude Code', codex: 'Codex', antigravity: 'Antigravity', opencode: 'OpenCode', cursor: 'Cursor',
  gemini: 'Gemini', 'gemini-cli': 'Gemini', 'command-code': 'Command Code', commandcode: 'Command Code', cli: 'Terminal',
};
const TYPES: Record<string, { name: string; icon: string }> = {
  slides: { name: 'Slides', icon: 'presentation' }, docs: { name: 'Document', icon: 'file-text' }, sheets: { name: 'Sheet', icon: 'table' },
  page: { name: 'Page', icon: 'panel-top' }, design: { name: 'Design', icon: 'palette' }, whiteboard: { name: 'Whiteboard', icon: 'pen-tool' },
  data: { name: 'Dashboard', icon: 'chart-column' }, motion: { name: 'Film', icon: 'clapperboard' }, 'design-system': { name: 'Design system', icon: 'swatch-book' },
};
const OTHER = { name: 'Artifact', icon: 'file' };

/** One tab of Studio: its first page, where something new is made and all others are listed, or one artifact with its editor. */
export class ArtifactView extends ItemView {
  id: string | null = null;
  private title = '';
  private hash = '';
  private page: PageFrame | null = null;
  private job: HTMLElement | null = null;
  private stage: HTMLElement | null = null;
  private stopListening: () => void = () => {};
  private listed: ArtifactInfo[] | null = null;
  private query = '';
  private listing = 0;
  private installing: { share: number; abort: AbortController } | null = null;
  private installProblem = '';
  private lastState = '';
  private wasReady = false;
  private wasMissing = false;
  private refreshing: number | null = null;
  private drawnJob = '';
  private bar: ArtifactBar | null = null;
  private form: MakeForm | null = null;
  /** What the answer of a model has started, for as long as it is shown. */
  private answer: Component | null = null;
  /** The note that the person has chosen on the first page. Empty: the one in use. */
  private chosenNote = '';
  private notes = 0;
  private readonly homeAction: HTMLElement;
  private readonly saveAction: HTMLElement;

  constructor(leaf: WorkspaceLeaf, private readonly host: ArtifactHost) {
    super(leaf);
    this.navigation = true;
    this.homeAction = this.addAction('house', `${STUDIO} home: make something new, or open another`, () => this.show(null));
    this.saveAction = this.addAction('save', 'Save next to the note', () => void this.openSaveMenu());
  }

  getViewType(): string {
    return ARTIFACT_VIEW_TYPE;
  }

  getDisplayText(): string {
    return this.id === null ? STUDIO : this.title || 'Artifact';
  }

  override getIcon(): string {
    return ARTIFACT_ICON;
  }

  override getState(): Record<string, unknown> {
    return { ...super.getState(), id: this.id, title: this.title, hash: this.hash };
  }

  override async setState(state: unknown, result: ViewStateResult): Promise<void> {
    const { id, title, hash } = (state ?? {}) as { id?: unknown; title?: unknown; hash?: unknown };
    const next = typeof id === 'string' && /^[\w-]+$/.test(id) ? id : null;
    const isOther = next !== this.id;
    this.id = next;
    this.title = typeof title === 'string' ? title : '';
    if (isOther) this.hash = typeof hash === 'string' ? hash : '';
    if (isOther) result.history = true;
    await super.setState(state, result);
    if (this.stage && isOther) this.draw();
  }

  /** Shows one artifact, or the list. The Back button of Obsidian leads back. */
  show(id: string | null, title = ''): void {
    if (id === this.id && this.stage?.hasChildNodes()) return;
    void this.leaf.setViewState({ type: ARTIFACT_VIEW_TYPE, active: true, state: { id, title } });
  }

  override async onOpen(): Promise<void> {
    const { contentEl, host } = this;
    contentEl.empty();
    contentEl.addClass('side-ask-artifacts');
    dress(contentEl, host.settings);
    this.stage = contentEl.createDiv({ cls: 'side-ask-stage' });
    this.job = contentEl.createDiv({ cls: 'side-ask-job', attr: { role: 'status' } });
    this.wasReady = host.artifacts.state === 'ready';
    this.stopListening = host.artifacts.onChange(() => this.changed());
    this.registerEvent(this.app.workspace.on('css-change', () => this.page?.sendTheme()));
    // The page belongs to its window. In another one it has to be built again.
    this.register(this.contentEl.onWindowMigrated(() => {
      if (this.id !== null) this.draw();
      else {
        this.form?.closePicker();                                // it hangs in the window before
        void this.readNote();                                    // each window has its own note
      }
    }));
    this.registerInterval(window.setInterval(() => this.tick(), 1000));
    // Another note may be in use when the person comes back here.
    this.registerEvent(this.app.workspace.on('active-leaf-change', (leaf) => { if (leaf === this.leaf) void this.readNote(); }));
    this.draw();
  }

  private tick(): void {
    const job = this.id === null ? undefined : this.host.artifacts.jobs.get(this.id);
    if (job?.state === 'running') this.job?.querySelector('.side-ask-job-time')?.setText(elapsed(job));
  }

  override async onClose(): Promise<void> {
    this.stopListening();
    this.installing?.abort.abort();
    this.clear();
    this.stage = null;
    this.contentEl.empty();
  }

  private clear(): void {
    this.page?.destroy();
    this.page = null;
    this.bar?.destroy();
    this.bar = null;
    this.form?.closePicker();
    this.form = null;
  }

  settingsChanged(): void {
    dress(this.contentEl, this.host.settings);
    this.bar?.update();
    this.form?.show();
  }

  // ------------------------------------------------------------------------------------- all of it

  private changed(): void {
    const { artifacts } = this.host;
    const { state } = artifacts;
    this.drawJob();
    this.bar?.update();
    const isBack = state === 'ready' && !this.wasReady && this.lastState !== '';
    this.wasReady = state === 'ready';
    // The line that a page talks over ended, and with it the address that the page came from.
    if (this.id !== null && this.page && isBack && this.lastState === 'broken') {
      void this.page.load();
      this.ensureBar(this.id);
    }
    if (state === 'failed') this.lastState = 'broken';
    else if (state === 'ready') this.lastState = 'fine';
    if (this.wasMissing && state !== 'missing') this.draw();       // it was installed from another tab
    else if (this.id === null && state === 'ready') this.refreshSoon();
  }

  /** A model at work reports every step, and the list need not be read for each. */
  private refreshSoon(): void {
    this.refreshing ??= window.setTimeout(() => {
      this.refreshing = null;
      if (this.id === null && this.stage) void this.refreshList();
    }, 500);
  }

  private draw(): void {
    const { stage } = this;
    if (!stage) return;
    this.clear();
    stage.empty();
    this.contentEl.toggleClass('is-list', this.id === null);
    this.homeAction.toggle(this.id !== null);
    this.saveAction.toggle(this.id !== null);
    this.drawTitle();
    this.drawJob();
    this.wasMissing = this.host.artifacts.state === 'missing';
    if (this.wasMissing) this.drawInstall(stage);
    else if (this.id === null) this.drawList(stage);
    else this.drawPage(stage, this.id);
  }

  private drawTitle(): void {
    (this.leaf as WorkspaceLeaf & { updateHeader?(): void }).updateHeader?.();                 // not in the documentation
    (this as unknown as { titleEl?: HTMLElement }).titleEl?.setText(this.getDisplayText());
  }

  // ------------------------------------------------------------------------------------- one of them

  private drawPage(stage: HTMLElement, id: string): void {
    const cover = stage.createDiv({ cls: 'side-ask-cover' });
    const covered = (text: string): void => { cover.empty(); cover.createDiv({ cls: 'side-ask-cover-text', text }); cover.show(); };
    covered('Opening…');
    this.page = new PageFrame(stage, this.host.artifacts, this.host.vaultId, id, this.hash, {
      title: (title) => {
        if (title === this.title) return;
        this.title = title;
        this.drawTitle();
        this.app.workspace.requestSaveLayout();
      },
      place: (hash) => { this.hash = hash; this.bar?.moved(); this.app.workspace.requestSaveLayout(); },
      home: () => this.show(null),
      ask: () => this.bar?.focus(),
      loading: (isLoading) => { if (isLoading) covered('Opening…'); else cover.hide(); },
      failed: (message) => {
        cover.empty();
        cover.show();
        this.drawMessage(cover, 'This could not be opened', message, [
          { text: 'Try again', isMain: true, run: () => { void this.page?.load(); this.ensureBar(id); } },
          { text: 'Show all', run: () => this.show(null) },
        ]);
      },
    });
    void this.page.load();
    this.ensureBar(id);
  }

  /** A field that leads nowhere would be a lie, so the kind has to be known first. */
  private ensureBar(id: string): void {
    const { page } = this;
    void this.host.artifacts.typeOf(id).then((type) => {
      if (this.page === page && !this.bar && canWrite(type)) this.drawBar(id);
    }, () => { /* the page tells what is wrong */ });
  }

  /** What to change, where, and which model does it. */
  private drawBar(id: string): void {
    const { host } = this;
    const { artifacts, drafts } = host;
    const note = (change: { text?: string; model?: C.ModelRef }): void => { drafts.set(id, { ...drafts.get(id), ...change }); };
    this.bar = new ArtifactBar(this.contentEl, {
      settings: host.settings,
      draft: () => drafts.get(id)?.text ?? '',
      onDraft: (text) => note({ text }),
      model: () => (artifacts.isOwn(id) ? null : drafts.get(id)?.model) ?? artifacts.modelOf(id),
      onModel: (model) => {
        // An artifact that an agent has made stays with that agent until something is asked here.
        if (!artifacts.isOwn(id)) {
          note({ model });
          this.bar?.update();
          return;
        }
        artifacts.setModel(id, model, this.title).catch((e: unknown) => {
          console.error('Side-Ask: could not give an artifact to another model', e);
          new Notice(`The model could not take this over: ${e instanceof Error ? e.message : String(e)}`);
        });
      },
      job: () => artifacts.jobs.get(id),
      place: () => artifacts.placeOf(id),
      send: (text, context) => {
        const model = artifacts.isOwn(id) ? undefined : drafts.get(id)?.model;
        return artifacts.ask(id, text, { ...(this.id === id && { title: this.title }), ...(context && { context }), ...(model && { model }) });
      },
      stop: () => artifacts.stop(id),
      onToggleFavorite: (ref) => host.toggleFavorite(ref),
      onRefresh: (subscriptionId) => host.refreshModels(subscriptionId),
    });
  }

  /** What a copy in the vault can be, and whether it follows the artifact. */
  private async openSaveMenu(): Promise<void> {
    const { id, host, saveAction } = this;
    if (id === null) return;
    try {
      const [{ type }, isKept] = await Promise.all([host.artifacts.about(id), host.copies.isKept(id)]);
      if (this.id !== id || !this.stage) return;                 // something else is shown by now
      const formats = COPY_FORMATS[type as ArtifactKind];
      if (!formats) {
        new Notice(`${STUDIO} can save slides, documents and pages. For this kind, use Share → Export in the artifact.`);
        return;
      }
      const isBusy = host.artifacts.jobs.get(id)?.state === 'running';
      const menu = new Menu();
      if (isBusy) menu.addItem((item) => item.setTitle('The model is still writing').setDisabled(true));
      for (const { format, label } of formats) {
        menu.addItem((item) => item.setTitle(`Save as ${label} (.${format})`).setIcon('save').setDisabled(isBusy)
          .onClick(() => void host.saveCopy(id, format, this.containerEl.win)));
      }
      menu.addSeparator();
      menu.addItem((item) => item.setTitle(`Save again after every change (.${formats[0]!.format})`).setChecked(isKept).onClick(() => {
        host.copies.keep(id, !isKept)
          .then(() => (isKept || isBusy ? undefined : host.saveCopy(id, formats[0]!.format, this.containerEl.win)))
          .catch((e: unknown) => console.error('Side-Ask: could not keep a copy up to date', e));
      }));
      const { left, bottom } = saveAction.getBoundingClientRect();
      menu.showAtPosition({ x: left, y: bottom }, this.containerEl.doc);
    } catch (e) {
      new Notice(`This cannot be saved now: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /** What a model does with this artifact, or how the last time went. */
  private drawJob(): void {
    const { job: el, id, host } = this;
    if (!el) return;
    const job = id === null ? undefined : host.artifacts.jobs.get(id);
    el.toggle(job !== undefined);
    // Drawn again only when it says something else, or a screen reader would read it again.
    const { name } = job ? describeModel(host.settings, job.model) : { name: '' };
    const drawn = job ? JSON.stringify([id, name, job.state, job.step, job.text, job.problems, job.startedAt]) : '';
    if (drawn === this.drawnJob && el.hasChildNodes() === (job !== undefined)) return;
    this.drawnJob = drawn;
    if (this.answer) this.removeChild(this.answer);
    this.answer = null;
    if (!job || id === null) { el.empty(); return; }
    const { activeElement } = el.ownerDocument;
    const focused = el.contains(activeElement) ? nameOf(activeElement!) : null;
    el.empty();
    el.toggleClass('is-running', job.state === 'running');
    el.toggleClass('is-failed', job.state === 'failed');
    const text = el.createDiv({ cls: 'side-ask-job-text' });
    if (job.state === 'done') this.drawAnswer(text, job.text);
    else text.createSpan({ text: job.state === 'running' ? stepText(name, job) : job.text });
    // Some models think for minutes, and the seconds show that the work goes on. A screen reader hears only the steps.
    if (job.state === 'running') text.createSpan({ cls: 'side-ask-job-time', text: elapsed(job), attr: { 'aria-hidden': 'true' } });
    if (job.state !== 'running' && job.problems.length > 0) text.createDiv({ cls: 'side-ask-job-problems', text: job.problems.join('\n') });
    const buttons = el.createDiv({ cls: 'side-ask-job-buttons' });
    const add = (label: string, run: () => void): void => {
      buttons.createEl('button', { cls: 'side-ask-action', type: 'button', text: label }).addEventListener('click', run);
    };
    if (job.state === 'running') add('Stop', () => host.artifacts.stop(id));
    else {
      if (job.state === 'failed' && job.retry) add('Try again', job.retry);
      iconButton(buttons, 'x', 'Close this message').addEventListener('click', () => host.artifacts.dismiss(id));
    }
    if (job.state === 'running' && job.step.step === 'writing' && job.step.total > 0) {
      el.style.setProperty('--sa-share', `${Math.round((job.step.done / job.step.total) * 100)}%`);
    } else el.style.removeProperty('--sa-share');
    if (focused !== null) {
      const all = buttons.findAll('button');
      (all.find((button) => nameOf(button) === focused) ?? all.at(-1))?.focus();                 // the last one starts nothing
    }
  }

  /** A question about an artifact can have a long answer, with formulas and lists. */
  private drawAnswer(text: HTMLElement, markdown: string): void {
    const el = text.createDiv({ cls: 'side-ask-job-answer' });
    this.answer = this.addChild(new Component());
    renderPassage({ app: this.app, settings: () => this.host.settings }, markdown, el, '', this.answer).catch((e: unknown) => {
      console.error('Side-Ask: could not render an answer', e);
      el.setText(markdown);
    });
  }

  // ---------------------------------------------------------------------------------------- the list

  /** Something new comes first, and below it all that there is. */
  private drawList(stage: HTMLElement): void {
    const { host } = this;
    stage.createEl('h2', { cls: 'side-ask-studio-title', text: 'What do you want to make?' });
    let docPath = '';
    this.form = new MakeForm(stage.createDiv({ cls: 'side-ask-studio-new' }), {
      settings: host.settings, draft: host.draft, usualModel: () => host.usualModel(),
      context: { source: null, sources: 0, canFind: false, place: 'in the vault' },
      onMake: (choice) => host.makeNew(choice, this.containerEl.win, choice.withSource ? docPath : ''),
      onDone: () => {},
      onChooseSource: () => host.chooseNote((path) => {
        this.chosenNote = path;
        host.draft.withSource = true;
        void this.readNote();
      }),
      onToggleFavorite: (ref) => host.toggleFavorite(ref),
      onRefresh: (subscriptionId) => host.refreshModels(subscriptionId),
    });
    this.onNote = (path) => { docPath = path; };
    void this.readNote();

    const top = stage.createDiv({ cls: 'side-ask-artifact-top' });
    top.createEl('h3', { text: 'Your artifacts' });
    const search = top.createEl('input', { cls: 'side-ask-artifact-search', type: 'search', placeholder: 'Search by title or kind', attr: { 'aria-label': 'Search your artifacts' } });
    search.value = this.query;
    search.addEventListener('input', () => { this.query = search.value; this.fillList(); });
    stage.createDiv({ cls: 'side-ask-artifact-list', attr: { role: 'list' } });
    this.fillList();
    void this.refreshList();
    if (this.app.workspace.getActiveViewOfType(ArtifactView) === this) this.form.focus();
  }

  private onNote: (path: string) => void = () => {};

  /** Which note is offered on the first page. */
  private async readNote(): Promise<void> {
    if (!this.form) return;
    const run = ++this.notes;
    const { form } = this;
    const { path, context } = await this.host.noteFor(this.containerEl.win, this.chosenNote || undefined);
    if (run !== this.notes || form !== this.form) return;
    this.onNote(path);
    form.setContext(context);
  }

  private async refreshList(): Promise<void> {
    const run = ++this.listing;
    try {
      const found = await this.host.artifacts.list();
      if (run !== this.listing) return;
      this.listed = found;
      this.fillList();
    } catch (e) {
      if (run !== this.listing || this.id !== null) return;
      const list = this.stage?.querySelector<HTMLElement>('.side-ask-artifact-list');
      if (!list) return;
      list.empty();
      this.drawMessage(list, 'The editor does not answer', e instanceof Error ? e.message : String(e), [{ text: 'Try again', isMain: true, run: () => this.draw() }]);
    }
  }

  private fillList(): void {
    const list = this.stage?.querySelector<HTMLElement>('.side-ask-artifact-list');
    if (!list) return;
    const focused = list.contains(list.ownerDocument.activeElement) ? (list.ownerDocument.activeElement as HTMLElement).dataset.id : undefined;
    list.empty();
    if (!this.listed) {
      for (let n = 0; n < 4; n++) list.createDiv({ cls: 'side-ask-artifact-row is-loading', attr: { 'aria-hidden': 'true' } });
      return;
    }
    const words = this.query.toLowerCase().split(/\s+/).filter(Boolean);
    const found = this.listed.filter(({ title, type }) => words.every((word) => `${title} ${(TYPES[type] ?? OTHER).name}`.toLowerCase().includes(word)));
    if (found.length === 0) {
      if (words.length > 0) this.drawMessage(list, `Nothing matches “${this.query.trim()}”`, 'Search by title or kind.', []);
      else {
        this.drawMessage(list, 'Nothing here yet', 'Slides, documents and interactive pages that you or your agents make are listed here.', []);
      }
      return;
    }
    for (const { id, title, type, updatedAt, owner } of found) {
      const { name, icon } = TYPES[type] ?? OTHER;
      const row = list.createDiv({ attr: { role: 'listitem' } }).createEl('button', { cls: 'side-ask-artifact-row', type: 'button', attr: { 'data-id': id } });
      setIcon(row.createSpan({ cls: 'side-ask-artifact-icon' }), icon);
      const text = row.createSpan({ cls: 'side-ask-artifact-text' });
      text.createSpan({ cls: 'side-ask-artifact-title', text: title });
      const isBusy = this.host.artifacts.jobs.get(id)?.state === 'running';
      const maker = owner.split(':')[0]!;
      text.createSpan({ cls: 'side-ask-artifact-detail', text: [name, isBusy ? 'being written' : ago(updatedAt), maker && (MAKERS[maker] ?? maker)].filter(Boolean).join(' · ') });
      setIcon(row.createSpan({ cls: 'side-ask-artifact-go' }), 'chevron-right');
      row.addEventListener('click', (event) => {
        if (event.ctrlKey || event.metaKey) this.app.workspace.getLeaf('tab').setViewState({ type: ARTIFACT_VIEW_TYPE, active: true, state: { id, title } }).catch((e: unknown) => console.error('Side-Ask: could not open an artifact', e));
        else this.show(id, title);
      });
      if (id === focused) row.focus();
    }
  }

  // ----------------------------------------------------------------------------------- installation

  private drawInstall(stage: HTMLElement): void {
    stage.empty();
    const { installing } = this;
    if (installing) {
      const box = stage.createDiv({ cls: 'side-ask-notice' });
      box.createEl('h3', { text: 'Installing…' });
      const bar = box.createEl('progress', { attr: { max: '1', 'aria-label': 'Download' } });
      bar.value = installing.share;
      this.button(box.createDiv({ cls: 'side-ask-notice-buttons' }), 'Cancel', false, () => installing.abort.abort());
      return;
    }
    this.drawMessage(stage, 'Make slides, documents and pages in Obsidian',
      this.installProblem || `This uses Open Artifacts, a free open-source editor that runs on your computer. Side-Ask downloads one checked version (${DOWNLOAD_MB} MB, 125 MB on disk) into its own folder outside the vault.`,
      [{ text: this.installProblem ? 'Try again' : 'Install the editor', isMain: true, run: () => void this.install() }]);
  }

  private async install(): Promise<void> {
    const abort = new AbortController();
    this.installing = { share: 0, abort };
    this.installProblem = '';
    this.draw();
    try {
      await this.host.artifacts.install((share) => {
        if (this.installing) this.installing.share = share;
        const bar = this.stage?.querySelector('progress');
        if (bar) bar.value = share;
      }, abort.signal);
    } catch (e) {
      if (!abort.signal.aborted) this.installProblem = `The installation did not work: ${e instanceof Error ? e.message : String(e)}`;
    }
    this.installing = null;
    this.draw();
  }

  // ----------------------------------------------------------------------------------------- pieces

  private drawMessage(parent: HTMLElement, title: string, text: string, buttons: { text: string; isMain?: boolean; run(): void }[]): void {
    const box = parent.createDiv({ cls: 'side-ask-notice' });
    box.createEl('h3', { text: title });
    box.createEl('p', { text });
    if (buttons.length === 0) return;
    const row = box.createDiv({ cls: 'side-ask-notice-buttons' });
    for (const { text: label, isMain, run } of buttons) this.button(row, label, isMain === true, run);
  }

  private button(parent: HTMLElement, text: string, isMain: boolean, run: () => void): void {
    parent.createEl('button', { cls: isMain ? 'mod-cta' : '', type: 'button', text }).addEventListener('click', run);
  }
}

const nameOf = (button: Element): string => button.getAttribute('aria-label') || button.textContent || '';

/** Nothing for the first seconds: most steps are over by then. */
function elapsed({ startedAt }: Job): string {
  const seconds = Math.floor((Date.now() - startedAt) / 1000);
  if (seconds < 10) return '';
  return seconds < 60 ? `${seconds} s` : `${Math.floor(seconds / 60)} min ${seconds % 60} s`;
}

function stepText(name: string, { step }: Job): string {
  switch (step.step) {
    case 'thinking': return `${name} is thinking…`;
    case 'writing': return step.total > 0 ? `${name} writes “${step.what}” (${Math.min(step.done + 1, step.total)} of ${step.total})` : `${name} writes ${step.what}…`;
    case 'checking': return 'Checking the result…';
    case 'fixing': return `${name} repairs ${step.count === 0 ? 'the page' : step.count === 1 ? 'one slide' : `${step.count} slides`}…`;
    case 'gathering': return step.text;
  }
}

function ago(time: string): string {
  const minutes = Math.round((Date.now() - Date.parse(time)) / 60_000);
  if (!Number.isFinite(minutes)) return '';
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;
  if (minutes < 24 * 60) return `${Math.round(minutes / 60)} h ago`;
  return new Date(time).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
}

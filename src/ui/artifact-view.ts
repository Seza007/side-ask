import { ItemView, Menu, Notice, setIcon, setTooltip } from 'obsidian';
import type { ViewStateResult, WorkspaceLeaf } from 'obsidian';
import type { ArtifactInfo, ArtifactKind, ArtifactService, Job } from '../artifacts/service';
import { COPY_FORMATS } from '../artifacts/copy';
import type { CopyFormat } from '../artifacts/copy';
import { DOWNLOAD_MB } from '../artifacts/runtime';
import { describeModel } from '../chat/controller';
import { ARTIFACT_VIEW_TYPE } from '../contracts';
import type * as C from '../contracts';
import { iconButton } from './controls';
import { KINDS } from './make-modal';
import { openModelPicker } from './model-picker';
import { PageFrame } from './page-frame';
import { dress } from './surface';

export const ARTIFACT_ICON = 'presentation';

export interface ArtifactHost {
  readonly settings: C.PluginSettings;
  readonly artifacts: ArtifactService;
  readonly vaultId: string;
  readonly copies: { isKept(id: string): Promise<boolean>; keep(id: string, isOn: boolean): Promise<void> };
  saveCopy(id: string, format: CopyFormat, win: Window): Promise<void>;
  openMaker(kind: ArtifactKind, win: Window): unknown;
  toggleFavorite(ref: C.ModelRef): void;
  refreshModels(subscriptionId: string): Promise<void>;
}

/** Who made an artifact, by the name that the program knows them under. */
const MAKERS: Record<string, string> = {
  obsidian: 'Side-Ask', 'claude-code': 'Claude Code', codex: 'Codex', antigravity: 'Antigravity', opencode: 'OpenCode', cursor: 'Cursor',
  gemini: 'Gemini', 'gemini-cli': 'Gemini', 'command-code': 'Command Code', commandcode: 'Command Code', cli: 'Terminal',
};
const TYPES: Record<string, { name: string; icon: string }> = {
  slides: { name: 'Slides', icon: 'presentation' }, docs: { name: 'Document', icon: 'file-text' }, sheets: { name: 'Sheet', icon: 'table' },
  page: { name: 'Page', icon: 'panel-top' }, design: { name: 'Design', icon: 'palette' }, whiteboard: { name: 'Whiteboard', icon: 'pen-tool' },
  data: { name: 'Dashboard', icon: 'chart-column' }, motion: { name: 'Film', icon: 'clapperboard' }, 'design-system': { name: 'Design system', icon: 'swatch-book' },
};
const OTHER = { name: 'Artifact', icon: 'shapes' };

/** One pane: the list of all slides, documents and pages, or one of them with its editor. */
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
  private readonly modelAction: HTMLElement;
  private readonly saveAction: HTMLElement;

  constructor(leaf: WorkspaceLeaf, private readonly host: ArtifactHost) {
    super(leaf);
    this.navigation = true;
    this.addAction('layout-grid', 'All artifacts', () => this.show(null));
    this.addAction('plus', 'New artifact', () => this.host.openMaker('slides', this.containerEl.win));
    this.modelAction = this.addAction('cpu', 'Model', () => this.pickModel());
    this.saveAction = this.addAction('save', 'Save next to the note', () => void this.openSaveMenu());
  }

  getViewType(): string {
    return ARTIFACT_VIEW_TYPE;
  }

  getDisplayText(): string {
    return this.id === null ? 'Artifacts' : this.title || 'Artifact';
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
    this.job = contentEl.createDiv({ cls: 'side-ask-job', attr: { role: 'status' } });
    this.stage = contentEl.createDiv({ cls: 'side-ask-stage' });
    this.wasReady = host.artifacts.state === 'ready';
    this.stopListening = host.artifacts.onChange(() => this.changed());
    this.registerEvent(this.app.workspace.on('css-change', () => this.page?.sendTheme()));
    // The page belongs to its window. In another one it has to be built again.
    this.register(this.contentEl.onWindowMigrated(() => { if (this.id !== null) this.draw(); }));
    this.registerInterval(window.setInterval(() => this.tick(), 1000));
    this.draw();
  }

  private tick(): void {
    const job = this.id === null ? undefined : this.host.artifacts.jobs.get(this.id);
    if (job?.state === 'running') this.job?.querySelector('.side-ask-job-time')?.setText(elapsed(job));
  }

  override async onClose(): Promise<void> {
    this.stopListening();
    this.installing?.abort.abort();
    this.page?.destroy();
    this.page = null;
    this.stage = null;
    this.contentEl.empty();
  }

  settingsChanged(): void {
    dress(this.contentEl, this.host.settings);
    this.drawModel();
  }

  // ------------------------------------------------------------------------------------- all of it

  private changed(): void {
    const { artifacts } = this.host;
    const { state } = artifacts;
    this.drawJob();
    this.drawModel();
    const isBack = state === 'ready' && !this.wasReady && this.lastState !== '';
    this.wasReady = state === 'ready';
    // The line that a page talks over ended, and with it the address that the page came from.
    if (this.id !== null && this.page && isBack && this.lastState === 'broken') void this.page.load();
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
    this.page?.destroy();
    this.page = null;
    stage.empty();
    this.contentEl.toggleClass('is-list', this.id === null);
    this.drawTitle();
    this.drawJob();
    this.drawModel();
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
      place: (hash) => { this.hash = hash; this.app.workspace.requestSaveLayout(); },
      home: () => this.show(null),
      loading: (isLoading) => { if (isLoading) covered('Opening…'); else cover.hide(); },
      failed: (message) => {
        cover.empty();
        cover.show();
        this.drawMessage(cover, 'This could not be opened', message, [
          { text: 'Try again', isMain: true, run: () => void this.page?.load() },
          { text: 'Show all', run: () => this.show(null) },
        ]);
      },
    });
    void this.page.load();
  }

  private drawModel(): void {
    const { id, host } = this;
    this.modelAction.toggle(id !== null);
    this.saveAction.toggle(id !== null);
    if (id === null) return;
    const model = host.artifacts.isOwn(id) ? host.artifacts.modelOf(id) : null;
    setTooltip(this.modelAction, model ? `Answers here: ${describeModel(host.settings, model).label}` : 'Let one of your models answer here', { placement: 'bottom' });
  }

  /** What a copy in the vault can be, and whether it follows the artifact. */
  private async openSaveMenu(): Promise<void> {
    const { id, host, saveAction } = this;
    if (id === null) return;
    try {
      const [{ type }, isKept] = await Promise.all([host.artifacts.about(id), host.copies.isKept(id)]);
      const formats = COPY_FORMATS[type as ArtifactKind];
      if (!formats) {
        new Notice('Side-Ask can save slides, documents and pages. For this kind, use Share → Export in the artifact.');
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

  private pickModel(): void {
    const { id, host } = this;
    if (id === null) return;
    openModelPicker({
      anchor: this.modelAction, settings: host.settings, current: host.artifacts.isOwn(id) ? host.artifacts.modelOf(id) : null,
      onPick: (ref) => {
        host.artifacts.setModel(id, ref, this.title).catch((e: unknown) => {
          console.error('Side-Ask: could not give an artifact to another model', e);
          new Notice(`The model could not take this over: ${e instanceof Error ? e.message : String(e)}`);
        });
      },
      onToggleFavorite: (ref) => host.toggleFavorite(ref),
      onRefresh: (subscriptionId) => host.refreshModels(subscriptionId),
      onClose: () => {},
    });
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
    if (!job || id === null) { el.empty(); return; }
    const { activeElement } = el.ownerDocument;
    const focused = el.contains(activeElement) ? nameOf(activeElement!) : null;
    el.empty();
    el.toggleClass('is-running', job.state === 'running');
    el.toggleClass('is-failed', job.state === 'failed');
    const text = el.createDiv({ cls: 'side-ask-job-text' });
    text.createSpan({ text: job.state === 'running' ? stepText(name, job) : job.text });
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

  // ---------------------------------------------------------------------------------------- the list

  private drawList(stage: HTMLElement): void {
    const top = stage.createDiv({ cls: 'side-ask-artifact-top' });
    const search = top.createEl('input', { cls: 'side-ask-artifact-search', type: 'search', placeholder: 'Search artifacts', attr: { 'aria-label': 'Search artifacts' } });
    search.value = this.query;
    search.addEventListener('input', () => { this.query = search.value; this.fillList(); });
    for (const kind of Object.keys(KINDS) as ArtifactKind[]) {
      const button = top.createEl('button', { cls: 'side-ask-artifact-new', type: 'button' });
      setIcon(button.createSpan(), KINDS[kind].icon);
      button.createSpan({ text: `New ${KINDS[kind].many}` });
      button.addEventListener('click', () => this.host.openMaker(kind, this.containerEl.win));
    }
    stage.createDiv({ cls: 'side-ask-artifact-list', attr: { role: 'list' } });
    this.fillList();
    void this.refreshList();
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
        this.drawMessage(list, 'No artifacts yet', 'Open a note and make slides, a document or an interactive page from it. Any of your models can write them, and you can change them here.', [
          { text: 'Make slides', isMain: true, run: () => this.host.openMaker('slides', this.containerEl.win) },
        ]);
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
      row.addEventListener('click', () => this.show(id, title));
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

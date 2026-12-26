import { Component, setIcon } from 'obsidian';
import { describeModel } from '../chat/controller';
import type * as C from '../contracts';
import { PRESETS } from '../core/prompt';
import type { SkillLibrary } from '../skills/library';
import { excerpt } from './annotations';
import { filesOf } from './attach';
import { iconButton, setLabel } from './controls';
import { noteName, quoteExcerpt, quoteLabel } from './message';
import { fillEfforts, openModelPicker } from './model-picker';
import { openSkillMenu } from './skill-menu';
import { showSourceCount } from './sources-popover';

export interface ComposerHost {
  settings(): C.PluginSettings;
  readonly skills: SkillLibrary;
  docPath(): string;
  /** What to ask if nothing is typed. Null: then there is nothing to send. */
  impliedQuestion(draft: C.Draft): string | null;
  onDraft(change: Partial<C.Draft>): void;
  onSend(question: string, inNewTab: boolean): void;
  onBusy(): void;                       // the user wants to send while this thread is answering
  onPreset(prompt: string): void;
  onSkill(skill: C.SkillInfo): void;
  onFiles(files: File[]): void;
  onDetach(id: string): void;
  attachmentUrl(ref: C.AttachmentRef): string;
  /** Opens the list of sources. */
  openSources(o: { anchor: HTMLElement; toggle: HTMLElement; onClose(): void }): { close(): void };
  onStop(): void;
  onModel(ref: C.ModelRef): void;
  onToggleFavorite(ref: C.ModelRef): void;
  onToggleFavoriteSkill(id: string): void;
  onRefreshModels(subscriptionId: string): Promise<void>;
}

export class Composer extends Component {
  readonly el: HTMLElement;
  private readonly host: ComposerHost;
  private readonly chips: HTMLElement;
  private readonly presets: HTMLButtonElement[];
  private readonly input: HTMLTextAreaElement;
  private readonly skillButton: HTMLButtonElement;
  private readonly sourcesButton: HTMLButtonElement;
  private readonly modelButton: HTMLButtonElement;
  private readonly modelName: HTMLElement;
  private readonly modelAccount: HTMLElement;
  private readonly effortField: HTMLElement;
  private readonly effort: HTMLSelectElement;
  private readonly sendButton: HTMLButtonElement;
  private draft: C.Draft = { text: '', quotes: [], excerpts: [], skills: [], attachments: [] };
  private shownChips = '';
  private placeholder = '';
  private model: C.ModelRef | null = null;
  private busy = false;
  private reading = false;              // files that are on their way into the draft
  private picker: { close(): void } | null = null;
  private closing = false;

  constructor(parent: HTMLElement, host: ComposerHost) {
    super();
    this.host = host;
    this.el = parent.createDiv({ cls: 'side-ask-composer side-ask-glass' });
    const presets = this.el.createDiv({ cls: 'side-ask-presets', attr: { role: 'group', 'aria-label': 'Quick questions' } });
    this.presets = PRESETS.map((preset) => {
      const button = presets.createEl('button', { cls: 'side-ask-preset', type: 'button', text: preset.label, title: preset.prompt });
      button.addEventListener('click', () => host.onPreset(preset.prompt));
      return button;
    });
    this.chips = this.el.createDiv({ cls: 'side-ask-chips', attr: { role: 'group', 'aria-label': 'Sent with the question' } });
    this.chips.hide();

    this.input = this.el.createEl('textarea', { cls: 'side-ask-input', attr: { rows: '2', 'aria-label': 'Question' } });
    this.input.addEventListener('input', (event) => {
      this.resize();
      this.host.onDraft({ text: this.input.value });
      this.update();                    // while a thread is loading, no change of its draft does this
      const at = this.input.selectionStart - 1;
      if ((event as InputEvent).inputType === 'insertText' && (event as InputEvent).data === '/'
        && this.input.value[at] === '/' && !/\S/.test(this.input.value[at - 1] ?? '')) this.openSkills(at);
    });
    this.input.addEventListener('keydown', (event) => {
      if (event.isComposing || event.keyCode === 229) return;        // Enter accepts an IME suggestion
      if (event.key === 'Escape' && this.busy) {
        event.stopPropagation();
        this.host.onStop();
      } else if (event.key === 'Enter' && !event.shiftKey) {
        const inNewTab = event.ctrlKey || event.metaKey;
        if (!this.busy || inNewTab) this.send(inNewTab);
        else if (this.input.value.trim()) this.host.onBusy();
      } else return;
      event.preventDefault();
    });

    this.input.addEventListener('paste', (event) => {
      const files = filesOf(event.clipboardData, true);
      if (files.length === 0) return;
      event.preventDefault();
      this.host.onFiles(files);
    });
    this.takeDrops();

    const toolbar = this.el.createDiv({ cls: 'side-ask-toolbar' });
    this.skillButton = iconButton(toolbar, 'square-slash', 'Skills and quick questions');
    iconButton(toolbar, 'paperclip', 'Attach pictures or files').addEventListener('click', () => this.chooseFiles());
    this.sourcesButton = iconButton(toolbar, 'library', 'Sources and web search');
    this.modelButton = toolbar.createEl('button', { cls: 'side-ask-model', type: 'button' });
    for (const button of [this.skillButton, this.sourcesButton, this.modelButton]) {
      button.setAttribute('aria-haspopup', 'dialog');
      button.setAttribute('aria-expanded', 'false');
    }
    const names = this.modelButton.createSpan({ cls: 'side-ask-model-names' });
    this.modelName = names.createSpan({ cls: 'side-ask-model-name' });
    this.modelAccount = names.createSpan({ cls: 'side-ask-model-account' });
    setIcon(this.modelButton.createSpan({ cls: 'side-ask-model-icon' }), 'chevron-down');
    this.skillButton.addEventListener('click', () => {
      if (this.skillButton.getAttribute('aria-expanded') === 'true') this.closePicker();
      else this.openSkills();
    });
    this.sourcesButton.addEventListener('click', () => {
      if (this.sourcesButton.getAttribute('aria-expanded') === 'true') this.closePicker();
      else this.openSources();
    });
    this.modelButton.addEventListener('click', () => {
      if (this.modelButton.getAttribute('aria-expanded') === 'true') this.closePicker();
      else this.openPicker();
    });

    this.effortField = toolbar.createEl('label', { cls: 'side-ask-effort' });
    this.effortField.createSpan({ cls: 'side-ask-effort-label', text: 'Effort' });
    this.effort = this.effortField.createEl('select', { attr: { 'aria-label': 'Effort' } });
    setIcon(this.effortField.createSpan({ cls: 'side-ask-model-icon' }), 'chevron-down');
    this.effort.addEventListener('change', () => {
      if (!this.model) return;
      const { subscriptionId, modelId } = this.model;
      const effort = this.effort.value as C.Effort | '';
      this.host.onModel({ subscriptionId, modelId, ...(effort && { effort }) });
    });

    this.sendButton = toolbar.createEl('button', { cls: 'side-ask-send', type: 'button' });
    this.sendButton.addEventListener('click', () => {
      if (this.busy) this.host.onStop();
      else this.send();
    });

    this.setBusy(false, true);
    this.setModel(null);
    this.setPlaceholder('Ask a question…');
  }

  override onunload(): void {
    this.closing = true;
    this.closePicker();
  }

  setDraft(draft: C.Draft): void {
    if (this.input.value !== draft.text) this.input.value = draft.text;
    this.draft = draft;
    this.renderChips();
    this.resize();
    this.update();
  }

  /** Also call this after a change of the settings: labels and efforts are read again. */
  setModel(ref: C.ModelRef | null): void {
    this.model = ref;
    const described = ref && describeModel(this.host.settings(), ref);
    this.modelName.setText(described?.name ?? 'Choose a model');
    this.modelAccount.setText(described?.subscription?.label ?? '');
    setLabel(this.modelButton, described ? `Model: ${described.label}` : 'Choose a model');

    this.effortField.toggle(fillEfforts(this.effort, ref, described?.model));
  }

  setBusy(busy: boolean, force = false): void {
    if (busy === this.busy && !force) return;
    this.busy = busy;
    this.sendButton.empty();
    setIcon(this.sendButton, busy ? 'square' : 'arrow-up');
    setLabel(this.sendButton, busy ? 'Stop the answer' : 'Send');
    this.sendButton.toggleClass('is-stop', busy);
    this.el.toggleClass('is-busy', busy);
    for (const button of this.presets) button.disabled = busy;
    this.update();
  }

  /** Nothing can be sent meanwhile, because the file would miss its question. */
  setReading(reading: boolean): void {
    this.reading = reading;
    this.chips.setAttribute('aria-busy', String(reading));
    this.renderChips();
    this.update();
  }

  setPlaceholder(text: string): void {
    this.placeholder = text;
    this.update();
  }

  focus(): void {
    this.input.focus();
  }

  openPicker(): void {
    this.closePicker();
    this.modelButton.setAttribute('aria-expanded', 'true');
    this.picker = openModelPicker({
      anchor: this.modelButton,
      settings: this.host.settings(),
      current: this.model,
      onPick: (ref) => this.host.onModel(ref),
      onToggleFavorite: (ref) => this.host.onToggleFavorite(ref),
      onRefresh: (subscriptionId) => this.host.onRefreshModels(subscriptionId),
      onClose: () => this.pickerClosed(this.modelButton),
    });
  }

  openSources(): void {
    this.closePicker();
    this.sourcesButton.setAttribute('aria-expanded', 'true');
    this.picker = this.host.openSources({ anchor: this.el, toggle: this.sourcesButton, onClose: () => this.pickerClosed(this.sourcesButton) });
  }

  setSources(sources: readonly C.NoteSource[], isBusy: boolean): void {
    showSourceCount(this.sourcesButton, sources, isBusy);
  }

  /** `slashAt` is where a "/" was typed to open the menu. A choice takes its place. */
  openSkills(slashAt?: number): void {
    this.closePicker();
    this.skillButton.setAttribute('aria-expanded', 'true');
    const withoutSlash = (): void => {
      const { value } = this.input;
      if (slashAt === undefined || value[slashAt] !== '/') return;
      this.input.value = value.slice(0, slashAt) + value.slice(slashAt + 1);
      this.input.setSelectionRange(slashAt, slashAt);
      this.host.onDraft({ text: this.input.value });
    };
    this.picker = openSkillMenu({
      // Above the whole composer, so that what was typed stays in sight.
      anchor: this.el, toggle: this.skillButton,
      settings: this.host.settings(), library: this.host.skills, chosen: this.draft.skills,
      onPreset: (prompt) => {
        withoutSlash();
        this.host.onPreset(prompt);
      },
      onSkill: (skill) => {
        withoutSlash();
        this.host.onSkill(skill);
      },
      onToggleFavorite: (id) => this.host.onToggleFavoriteSkill(id),
      // It was a division after all.
      ...(slashAt !== undefined && {
        onSpace: () => {
          this.input.setRangeText(' ', slashAt + 1, slashAt + 1, 'end');
          this.host.onDraft({ text: this.input.value });
        },
      }),
      onClose: () => this.pickerClosed(this.skillButton),
    });
  }

  closePicker(): void {
    this.picker?.close();
  }

  private pickerClosed(button: HTMLElement): void {
    this.picker = null;
    button.setAttribute('aria-expanded', 'false');
    // The picker also closes when the user moves on to the note. Leave the focus there then.
    const doc = this.el.ownerDocument;
    const focused = doc.activeElement;
    if (!this.closing && (!focused || focused === doc.body || this.el.contains(focused))) this.focus();
  }

  /** Fits the height to the text, up to the max-height of the style sheet. */
  resize(): void {
    this.input.setCssStyles({ height: 'auto' });
    const { scrollHeight, offsetHeight, clientHeight } = this.input;
    if (scrollHeight > 0) this.input.setCssStyles({ height: `${scrollHeight + offsetHeight - clientHeight}px` });
  }

  private chooseFiles(): void {
    // In the document of the panel, so that the dialog belongs to its window.
    const chooser = this.el.createEl('input', { type: 'file', attr: { multiple: '' } });
    chooser.hide();
    chooser.addEventListener('change', () => {
      const files = [...chooser.files ?? []];
      chooser.remove();
      if (files.length > 0) this.host.onFiles(files);
      this.focus();
    });
    chooser.addEventListener('cancel', () => chooser.remove());
    chooser.click();
  }

  /** Files from outside of Obsidian. */
  private takeDrops(): void {
    const hasFiles = (event: DragEvent): boolean => event.dataTransfer?.types.includes('Files') === true;
    const over = (event: DragEvent): void => {
      if (!hasFiles(event)) return;
      event.preventDefault();
      event.stopPropagation();
      event.dataTransfer!.dropEffect = 'copy';
      this.el.addClass('is-drop');
    };
    this.el.addEventListener('dragenter', over);
    this.el.addEventListener('dragover', over);
    this.el.addEventListener('dragleave', (event) => {
      if (!this.el.contains(event.relatedTarget as Node | null)) this.el.removeClass('is-drop');
    });
    this.el.addEventListener('drop', (event) => {
      this.el.removeClass('is-drop');
      if (!hasFiles(event)) return;
      event.preventDefault();
      event.stopPropagation();
      this.host.onFiles(filesOf(event.dataTransfer, false));
      this.focus();
    });
  }

  private question(): string | null {
    return this.input.value.trim() ? this.input.value : this.host.impliedQuestion(this.draft);
  }

  private send(inNewTab = false): void {
    const question = this.reading ? null : this.question();
    if (question) this.host.onSend(question, inNewTab);
  }

  /** The placeholder says what Enter would ask. */
  update(): void {
    this.sendButton.disabled = !this.busy && (this.reading || !this.question());
    this.input.placeholder = this.host.impliedQuestion(this.draft) ?? this.placeholder;
  }

  private renderChips(): void {
    const { quotes, excerpts, skills, attachments } = this.draft;
    const docPath = this.host.docPath();
    const wanted = JSON.stringify([docPath, quotes.map((q) => [q.id, q.docPath]), excerpts.map((e) => e.id), skills, attachments.map((a) => a.id), this.reading]);
    if (wanted === this.shownChips) return;
    this.shownChips = wanted;
    this.chips.empty();
    this.chips.toggle(this.reading || quotes.length + excerpts.length + skills.length + attachments.length > 0);

    for (const ref of attachments) {
      const chip = this.addChip(ref.name, '', ref.kind === 'image' ? 'picture' : 'file', () => this.host.onDetach(ref.id));
      chip.addClass('is-attachment');
      if (ref.kind === 'image') chip.prepend(chip.createEl('img', { cls: 'side-ask-chip-picture', attr: { src: this.host.attachmentUrl(ref), alt: '' } }));
    }
    if (this.reading) this.chips.createDiv({ cls: 'side-ask-chip is-reading', text: 'Reading the file…', attr: { role: 'status' } });

    for (const quote of quotes) {
      const elsewhere = quote.docPath !== docPath ? `${noteName(quote.docPath)} ` : '';
      this.addChip(elsewhere + quoteLabel(quote), quoteExcerpt(quote), 'quote', () => this.host.onDraft({ quotes: this.draft.quotes.filter((q) => q.id !== quote.id) }));
    }
    for (const { id, text } of excerpts) {
      this.addChip('Answer', excerpt(text), 'passage', () => this.host.onDraft({ excerpts: this.draft.excerpts.filter((e) => e.id !== id) }));
    }
    for (const { id, name } of skills) {
      this.addChip(name, '', 'skill', () => this.host.onDraft({ skills: this.draft.skills.filter((skill) => skill.id !== id) })).addClass('is-skill');
    }
  }

  private addChip(label: string, text: string, kind: string, remove: () => void): HTMLElement {
    const chip = this.chips.createDiv({ cls: 'side-ask-chip', ...(text && { title: text }) });
    const icon = { skill: 'square-slash', file: 'file-text' }[kind];
    if (icon) setIcon(chip.createSpan({ cls: 'side-ask-chip-icon', attr: { 'aria-hidden': 'true' } }), icon);
    chip.createSpan({ cls: 'side-ask-chip-label', text: label });
    if (text) chip.createSpan({ cls: 'side-ask-chip-text', text });
    iconButton(chip, 'x', `Remove ${kind} ${label}`).addEventListener('click', () => {
      remove();
      this.focus();
    });
    return chip;
  }
}

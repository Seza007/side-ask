import { setIcon } from 'obsidian';
import { COPY_FORMATS } from '../artifacts/copy';
import type { ArtifactKind } from '../artifacts/service';
import type * as C from '../contracts';
import { iconButton } from './controls';
import { ModelField } from './model-field';
import type { ModelFieldOptions } from './model-field';
import { failedProbe } from './subscription-modal';

export const KINDS: Record<ArtifactKind, { name: string; many: string; icon: string; request: string; make: string }> = {
  slides: { name: 'Slides', many: 'slides', icon: 'presentation', request: 'Make a clear slide deck that teaches this.', make: 'Make slides' },
  docs: { name: 'Document', many: 'document', icon: 'file-text', request: 'Write a clear study document about this.', make: 'Make document' },
  page: { name: 'Interactive page', many: 'page', icon: 'panel-top', request: 'Build an interactive page that lets me try this out and check that I have understood it.', make: 'Make page' },
};

/** What the material is called and where it comes from. It is read only when the model starts. */
export interface Source { title: string; label: string }

/** What can go along with a request. */
export interface MakeContext {
  source: Source | null;
  /** How many sources the note has that are turned on. */
  sources: number;
  canFind: boolean;
  /** Where a copy would be saved, in words. */
  place: string;
}

/** `withSources`: the sources of the note go along. `find`: a search for more of them comes first. `save`: a copy goes into the vault. */
export interface MakeChoice { kind: ArtifactKind; request: string; model: C.ModelRef; withSource: boolean; withSources: boolean; find: boolean; save: boolean }

/** What is chosen so far. The owner keeps it, so that it can outlive the form. */
export interface MakeDraft { kind: ArtifactKind; text: string; model: C.ModelRef | null; withSource: boolean; withSources: boolean; find: boolean; save: boolean }

export interface MakeFormOptions extends Omit<ModelFieldOptions, 'onChange'> {
  draft: MakeDraft;
  /** Used until one is chosen here, so that it follows the settings. */
  usualModel(): C.ModelRef | null;
  context: MakeContext;
  onMake(choice: MakeChoice): Promise<void>;
  /** After it was started. */
  onDone(): void;
  /** Opens a list of notes. Missing: the source is given. */
  onChooseSource?(): void;
  onCancel?(): void;
}

/** Asks what to make: in the dialog over a note, and on the first page of Studio. */
export class MakeForm {
  private readonly segments: { kind: ArtifactKind; button: HTMLButtonElement }[];
  private readonly input: HTMLTextAreaElement;
  private readonly extras: HTMLElement;
  private readonly model: ModelField;
  private readonly errorEl: HTMLElement;
  private readonly make: HTMLButtonElement;
  private context: MakeContext;
  private isStarting = false;

  constructor(parent: HTMLElement, private readonly options: MakeFormOptions) {
    const { draft } = options;
    this.context = options.context;
    const el = parent.createDiv({ cls: 'side-ask-make-form' });
    const kinds = el.createDiv({ cls: 'side-ask-segments', attr: { role: 'radiogroup', 'aria-label': 'Kind' } });
    this.segments = (Object.keys(KINDS) as ArtifactKind[]).map((kind) => {
      const button = kinds.createEl('button', { cls: 'side-ask-segment', type: 'button', attr: { role: 'radio' } });
      setIcon(button.createSpan({ cls: 'side-ask-segment-icon' }), KINDS[kind].icon);
      button.createSpan({ text: KINDS[kind].name });
      button.addEventListener('click', () => { draft.kind = kind; this.show(); });
      button.addEventListener('keydown', (event) => {
        if (!/^Arrow/.test(event.key)) return;
        event.preventDefault();
        const step = event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? -1 : 1;
        const other = this.segments.at((this.segments.findIndex((one) => one.kind === draft.kind) + step) % this.segments.length)!;
        other.button.click();
        other.button.focus();
      });
      return { kind, button };
    });

    this.input = el.createEl('textarea', { cls: 'side-ask-input', attr: { rows: '3', spellcheck: 'true', 'aria-label': 'What to make' } });
    this.input.value = draft.text;
    this.input.addEventListener('input', () => { draft.text = this.input.value; this.errorEl.setText(''); });
    this.input.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter' || !(event.ctrlKey || event.metaKey) || event.isComposing) return;
      event.preventDefault();
      void this.submit();
    });

    this.extras = el.createDiv({ cls: 'side-ask-make-extras', attr: { role: 'group', 'aria-label': 'What goes along' } });
    this.errorEl = el.createEl('p', { cls: 'side-ask-field-error', attr: { role: 'alert' } });
    const row = el.createDiv({ cls: 'side-ask-make-row' });
    this.model = new ModelField(row, { ...options, onChange: (ref) => { draft.model = ref; this.model.show(ref); this.errorEl.setText(''); } });
    const buttons = row.createDiv({ cls: 'side-ask-make-buttons' });
    if (options.onCancel) buttons.createEl('button', { type: 'button', text: 'Cancel' }).addEventListener('click', options.onCancel);
    this.make = buttons.createEl('button', { cls: 'mod-cta', type: 'button' });
    this.make.addEventListener('click', () => void this.submit());
    this.show();
  }

  setContext(context: MakeContext): void {
    if (JSON.stringify(context) === JSON.stringify(this.context)) return;
    this.context = context;
    this.show();
  }

  /** Also call this after a change of the settings: labels and efforts are read again. */
  show(): void {
    const { options: { draft, usualModel }, context: { source } } = this;
    for (const { kind, button } of this.segments) {
      const isOn = kind === draft.kind;
      button.toggleClass('is-active', isOn);
      button.setAttribute('aria-checked', String(isOn));
      button.tabIndex = isOn ? 0 : -1;
    }
    this.input.placeholder = source && draft.withSource ? KINDS[draft.kind].request : 'A topic, a question, or what to make and for whom…';
    this.model.show(draft.model ?? usualModel());
    if (!this.isStarting) this.make.setText(KINDS[draft.kind].make);
    this.drawExtras();
  }

  focus(): void {
    this.input.focus();
  }

  closePicker(): void {
    this.model.close();
  }

  /** Where a note can be chosen, its sources go along only if it does. */
  private get usesNote(): boolean {
    return !this.options.onChooseSource || (this.context.source !== null && this.options.draft.withSource);
  }

  /** Each is on or off, and only what is possible for the note is there. */
  private drawExtras(): void {
    const { extras, options: { draft, onChooseSource }, context: { source, sources, canFind, place } } = this;
    const { activeElement } = extras.ownerDocument;
    const focused = extras.contains(activeElement) ? (activeElement as HTMLElement).dataset.key : undefined;
    extras.empty();
    const toggle = (key: 'withSource' | 'withSources' | 'find' | 'save', icon: string, label: string, title = '', strong = ''): void => {
      const button = extras.createEl('button', { cls: 'side-ask-make-extra', type: 'button', attr: { 'aria-pressed': String(draft[key]), 'data-key': key }, ...(title && { title }) });
      setIcon(button.createSpan({ cls: 'side-ask-segment-icon', attr: { 'aria-hidden': 'true' } }), draft[key] ? 'check' : icon);
      const words = button.createSpan({ cls: 'side-ask-make-extra-text', text: label });
      if (strong) words.createEl('strong', { text: strong });
      button.addEventListener('click', () => { draft[key] = !draft[key]; this.errorEl.setText(''); this.show(); });
    };
    if (source) toggle('withSource', 'file-text', source.label, source.title, source.title);
    if (onChooseSource) {
      if (source) iconButton(extras, 'replace', 'Use another note').addEventListener('click', onChooseSource);
      else {
        const button = extras.createEl('button', { cls: 'side-ask-make-extra', type: 'button' });
        setIcon(button.createSpan({ cls: 'side-ask-segment-icon', attr: { 'aria-hidden': 'true' } }), 'file-plus');
        button.createSpan({ text: 'Use a note…' });
        button.addEventListener('click', onChooseSource);
      }
    }
    if (sources > 0 && this.usesNote) toggle('withSources', 'library', sources === 1 ? 'Use its source' : `Use its ${sources} sources`, 'The sources that you gave this note');
    if (canFind && this.usesNote) toggle('find', 'globe', 'Search the web first', 'What is found is added to the sources of the note');
    toggle('save', 'save', `Save as ${COPY_FORMATS[draft.kind][0]!.label}`, `Saves a copy ${this.usesNote ? place : 'in the vault'}, and again after every change by a model`);
    if (focused) extras.querySelector<HTMLElement>(`[data-key="${focused}"]`)?.focus();
  }

  private async submit(): Promise<void> {
    if (this.isStarting) return;
    const { options, errorEl, make, context: { source, sources, canFind } } = this;
    const { draft } = options;
    const model = draft.model ?? options.usualModel();
    const text = this.input.value.trim();
    const withSource = source !== null && draft.withSource;
    if (!text && !withSource) {
      errorEl.setText(source ? 'Write what it should be about, or use the note.' : 'Write what it should be about.');
      this.input.focus();
      return;
    }
    if (!model) {
      errorEl.setText('Choose a model first.');
      this.model.button.focus();
      return;
    }
    errorEl.setText('');
    this.isStarting = true;
    make.disabled = true;
    make.setText('Starting…');
    try {
      await options.onMake({
        kind: draft.kind, request: text || KINDS[draft.kind].request, model,
        withSource, withSources: sources > 0 && this.usesNote && draft.withSources, find: canFind && this.usesNote && draft.find, save: draft.save,
      });
      // Only what was sent. More may have been typed meanwhile.
      if (this.input.value.trim() === text) {
        this.input.value = '';
        draft.text = '';
      }
      options.onDone();
    } catch (e) {
      errorEl.setText(failedProbe(e).error?.message ?? 'It could not be started.');
    }
    this.isStarting = false;
    make.disabled = false;
    this.show();
  }
}

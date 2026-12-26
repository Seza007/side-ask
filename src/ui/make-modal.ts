import { ButtonComponent, Modal, setIcon, setTooltip } from 'obsidian';
import type { App } from 'obsidian';
import { COPY_FORMATS } from '../artifacts/copy';
import type { ArtifactKind } from '../artifacts/service';
import { describeModel } from '../chat/controller';
import type * as C from '../contracts';
import { fillEfforts, openModelPicker, withoutThinking } from './model-picker';
import { closePopoverOf } from './popover';
import { failedProbe } from './subscription-modal';
import { dress } from './surface';

export const KINDS: Record<ArtifactKind, { name: string; many: string; icon: string; request: string; make: string }> = {
  slides: { name: 'Slides', many: 'slides', icon: 'presentation', request: 'Make a clear slide deck that teaches this.', make: 'Make slides' },
  docs: { name: 'Document', many: 'document', icon: 'file-text', request: 'Write a clear study document about this.', make: 'Make document' },
  page: { name: 'Interactive page', many: 'page', icon: 'panel-top', request: 'Build an interactive page that lets me try this out and check that I have understood it.', make: 'Make page' },
};

/** What the material is called and where it comes from. It is read only when the model starts. */
export interface Source { title: string; label: string }

/** `withSources`: the sources of the note go along. `find`: a search for more of them comes first. `save`: a copy goes into the vault. */
export interface MakeChoice { kind: ArtifactKind; request: string; model: C.ModelRef; withSource: boolean; withSources: boolean; find: boolean; save: boolean }

export interface MakeModalOptions {
  kind: ArtifactKind;
  source: Source | null;
  /** How many sources the note has that are turned on. */
  sources: number;
  canFind: boolean;
  /** Where a copy would be saved, in words. */
  place: string;
  settings: C.PluginSettings;
  model: C.ModelRef | null;
  onMake(choice: MakeChoice): Promise<void>;
  onToggleFavorite(ref: C.ModelRef): void;
  onRefresh(subscriptionId: string): Promise<void>;
}

/** Asks what to make. With a source, nothing has to be typed. */
export class MakeModal extends Modal {
  private kind: ArtifactKind;
  private model: C.ModelRef | null;

  constructor(app: App, private readonly options: MakeModalOptions) {
    super(app);
    this.kind = options.kind;
    this.model = options.model;
  }

  override onOpen(): void {
    const { contentEl, options } = this;
    const { source, settings } = options;
    this.modalEl.addClass('side-ask-modal', 'side-ask-make');
    dress(contentEl, settings);
    this.setTitle('New artifact');

    const kinds = contentEl.createDiv({ cls: 'side-ask-segments', attr: { role: 'radiogroup', 'aria-label': 'Kind' } });
    const segments = (Object.keys(KINDS) as ArtifactKind[]).map((kind) => {
      const button = kinds.createEl('button', { cls: 'side-ask-segment', type: 'button', attr: { role: 'radio' } });
      setIcon(button.createSpan({ cls: 'side-ask-segment-icon' }), KINDS[kind].icon);
      button.createSpan({ text: KINDS[kind].name });
      button.addEventListener('click', () => { this.kind = kind; show(); });
      button.addEventListener('keydown', (event) => {
        if (!/^Arrow/.test(event.key)) return;
        event.preventDefault();
        const step = event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? -1 : 1;
        const other = segments.at((segments.findIndex((one) => one.kind === this.kind) + step) % segments.length)!;
        other.button.click();
        other.button.focus();
      });
      return { kind, button };
    });

    const field = contentEl.createEl('label', { cls: 'side-ask-make-field' });
    field.createSpan({ cls: 'side-ask-make-label', text: source ? 'Instructions (optional)' : 'What is it about?' });
    const input = field.createEl('textarea', { cls: 'side-ask-input', attr: { rows: '4', spellcheck: 'true' } });

    const checkbox = (label: string, isOn: boolean, strong = ''): HTMLInputElement => {
      const row = contentEl.createEl('label', { cls: 'side-ask-make-source' });
      const box = row.createEl('input', { type: 'checkbox' });
      box.checked = isOn;
      box.addEventListener('change', () => show());
      const words = row.createSpan();
      words.createSpan({ text: label });
      if (strong) words.createEl('strong', { text: strong });
      return box;
    };
    const withSource = source ? checkbox(source.label, true, source.title) : null;
    const withSources = options.sources > 0 ? checkbox(options.sources === 1 ? 'Use the source of this note' : `Use the ${options.sources} sources of this note`, true) : null;
    const find = options.canFind ? checkbox('Search the web for sources first', false) : null;
    const save = checkbox(`Save a copy ${options.place} as `, settings.saveArtifacts, ' ');
    const saveAs = save.parentElement!.querySelector('strong')!;

    const row = contentEl.createDiv({ cls: 'side-ask-make-row' });
    row.createSpan({ cls: 'side-ask-make-label', text: 'Model' });
    const modelButton = row.createEl('button', { cls: 'side-ask-model', type: 'button', attr: { 'aria-haspopup': 'dialog' } });
    const modelName = modelButton.createSpan({ cls: 'side-ask-model-names' }).createSpan({ cls: 'side-ask-model-name' });
    setIcon(modelButton.createSpan({ cls: 'side-ask-model-icon' }), 'chevron-down');
    modelButton.addEventListener('click', () => {
      modelButton.setAttribute('aria-expanded', 'true');
      openModelPicker({
        anchor: modelButton, settings, current: this.model,
        onPick: (ref) => { this.model = withoutThinking(settings, ref); show(); },
        onToggleFavorite: options.onToggleFavorite, onRefresh: options.onRefresh,
        onClose: () => modelButton.setAttribute('aria-expanded', 'false'),
      });
    });

    const effortField = row.createEl('label', { cls: 'side-ask-effort' });
    effortField.createSpan({ cls: 'side-ask-effort-label', text: 'Effort' });
    const effort = effortField.createEl('select', { attr: { 'aria-label': 'Effort' } });
    setIcon(effortField.createSpan({ cls: 'side-ask-model-icon' }), 'chevron-down');
    setTooltip(effortField, 'How long the model thinks before it writes. A high effort can take some minutes before anything is to be seen.');
    effort.addEventListener('change', () => {
      const { subscriptionId, modelId } = this.model!;
      const value = effort.value as C.Effort | '';
      this.model = { subscriptionId, modelId, ...(value && { effort: value }) };
    });

    const errorEl = contentEl.createEl('p', { cls: 'side-ask-field-error', attr: { role: 'alert' } });
    const actions = contentEl.createDiv({ cls: 'side-ask-modal-actions' });
    new ButtonComponent(actions).setButtonText('Cancel').onClick(() => this.close());
    const make = new ButtonComponent(actions).setCta().onClick(() => void submit());

    const show = (): void => {
      for (const { kind, button } of segments) {
        const isOn = kind === this.kind;
        button.toggleClass('is-active', isOn);
        button.setAttribute('aria-checked', String(isOn));
        button.tabIndex = isOn ? 0 : -1;
      }
      input.placeholder = KINDS[this.kind].request;
      const described = this.model && describeModel(settings, this.model);
      modelName.setText(described?.label ?? 'Choose a model');
      modelButton.setAttribute('aria-label', described ? `Model: ${described.label}` : 'Choose a model');
      effortField.toggle(fillEfforts(effort, this.model, described?.model));
      saveAs.setText(COPY_FORMATS[this.kind][0]!.label);
      make.setButtonText(KINDS[this.kind].make);
    };
    const submit = async (): Promise<void> => {
      const text = input.value.trim();
      const isSourceUsed = withSource?.checked ?? false;
      if (!text && !isSourceUsed) {
        errorEl.setText('Write what it should be about.');
        input.focus();
        return;
      }
      if (!this.model) {
        errorEl.setText('Choose a model first.');
        modelButton.focus();
        return;
      }
      errorEl.setText('');
      make.setDisabled(true).setButtonText('Starting…');
      try {
        await options.onMake({ kind: this.kind, request: text || KINDS[this.kind].request, model: this.model, withSource: isSourceUsed, withSources: withSources?.checked ?? false, find: find?.checked ?? false, save: save.checked });
        this.close();
      } catch (e) {
        errorEl.setText(failedProbe(e).error?.message ?? 'It could not be started.');
        make.setDisabled(false);
        show();
      }
    };
    input.addEventListener('input', () => errorEl.setText(''));
    input.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter' || !(event.ctrlKey || event.metaKey) || event.isComposing) return;
      event.preventDefault();
      void submit();
    });
    show();
    // Obsidian puts the focus on the first control right after this.
    window.setTimeout(() => input.focus(), 0);
  }

  /** Escape reaches a modal before anything in it, and then closes only the list of models. */
  override close(): void {
    if (!closePopoverOf(this.contentEl, true)) super.close();
  }

  override onClose(): void {
    this.contentEl.empty();
  }
}

import { setIcon, setTooltip } from 'obsidian';
import { describeModel } from '../chat/controller';
import type * as C from '../contracts';
import { setLabel } from './controls';
import { fillEfforts, openModelPicker } from './model-picker';

export interface ModelFieldOptions {
  settings: C.PluginSettings;
  onChange(ref: C.ModelRef): void;
  onToggleFavorite(ref: C.ModelRef): void;
  onRefresh(subscriptionId: string): Promise<void>;
}

/** The model that writes an artifact, and how long it thinks before that. */
export class ModelField {
  readonly button: HTMLButtonElement;
  private readonly name: HTMLElement;
  private readonly account: HTMLElement;
  private readonly effortField: HTMLElement;
  private readonly effort: HTMLSelectElement;
  private ref: C.ModelRef | null = null;
  private shown = '';
  private picker: { close(): void } | null = null;

  constructor(parent: HTMLElement, private readonly options: ModelFieldOptions) {
    this.button = parent.createEl('button', { cls: 'side-ask-model', type: 'button', attr: { 'aria-haspopup': 'dialog', 'aria-expanded': 'false' } });
    const names = this.button.createSpan({ cls: 'side-ask-model-names' });
    this.name = names.createSpan({ cls: 'side-ask-model-name' });
    this.account = names.createSpan({ cls: 'side-ask-model-account' });
    setIcon(this.button.createSpan({ cls: 'side-ask-model-icon' }), 'chevron-down');
    this.button.addEventListener('click', () => { if (this.picker) this.picker.close(); else this.open(); });

    this.effortField = parent.createEl('label', { cls: 'side-ask-effort' });
    this.effortField.createSpan({ cls: 'side-ask-effort-label', text: 'Effort' });
    this.effort = this.effortField.createEl('select', { attr: { 'aria-label': 'Effort' } });
    setIcon(this.effortField.createSpan({ cls: 'side-ask-model-icon' }), 'chevron-down');
    setTooltip(this.effortField, 'How long the model thinks before it writes. A high effort can take some minutes before anything is to be seen.');
    this.effort.addEventListener('change', () => {
      if (!this.ref) return;
      const { subscriptionId, modelId } = this.ref;
      const effort = this.effort.value as C.Effort | '';
      options.onChange({ subscriptionId, modelId, ...(effort && { effort }) });
    });
    this.show(null);
  }

  /** Drawn again only when it says something else: an open list of efforts would close otherwise. */
  show(ref: C.ModelRef | null): void {
    const described = ref && describeModel(this.options.settings, ref);
    const shown = JSON.stringify([ref, described?.label, described?.model?.efforts, described?.model?.defaultEffort]);
    this.ref = ref;
    if (shown === this.shown) return;
    this.shown = shown;
    this.name.setText(described?.name ?? 'Choose a model');
    this.account.setText(described?.subscription?.label ?? '');
    setLabel(this.button, described ? `Model: ${described.label}` : 'Choose a model');
    this.effortField.toggle(fillEfforts(this.effort, ref, described?.model));
  }

  open(): void {
    const { options, button } = this;
    button.setAttribute('aria-expanded', 'true');
    this.picker = openModelPicker({
      anchor: button, settings: options.settings, current: this.ref, writes: true,
      onPick: (ref) => options.onChange(ref),
      onToggleFavorite: options.onToggleFavorite, onRefresh: options.onRefresh,
      onClose: () => {
        this.picker = null;
        button.setAttribute('aria-expanded', 'false');
      },
    });
  }

  close(): void {
    this.picker?.close();
  }
}

import { ButtonComponent, Modal } from 'obsidian';
import type { App } from 'obsidian';
import { failedProbe } from './subscription-modal';

/** Runs `action` once, keeps the modal open with the error if it fails, and closes it otherwise. */
export async function runAndClose(modal: Modal, button: ButtonComponent, errorEl: HTMLElement, action: () => Promise<void>): Promise<void> {
  button.setDisabled(true);
  errorEl.setText('');
  try {
    await action();
    modal.close();
  } catch (error) {
    errorEl.setText(failedProbe(error).error?.message ?? '');
    button.setDisabled(false);
  }
}

interface Confirmation { title: string; body: string; action: string; typed?: string; onConfirm(): Promise<void> }

export class ConfirmModal extends Modal {
  private readonly confirmation: Confirmation;

  constructor(app: App, confirmation: Confirmation) {
    super(app);
    this.confirmation = confirmation;
  }

  override onOpen(): void {
    const { contentEl, confirmation } = this;
    const { typed } = confirmation;
    this.setTitle(confirmation.title);
    this.modalEl.addClass('side-ask-modal');
    contentEl.createEl('p', { text: confirmation.body });

    let input: HTMLInputElement | undefined;
    if (typed !== undefined) {
      const label = contentEl.createEl('label', { cls: 'side-ask-confirm-label' });
      label.createSpan({ text: 'Type ' });
      label.createEl('strong', { text: typed });
      label.createSpan({ text: ' to confirm' });
      input = label.createEl('input', { type: 'text', attr: { spellcheck: 'false', autocomplete: 'off' } });
    }

    const errorEl = contentEl.createEl('p', { cls: 'side-ask-field-error', attr: { role: 'alert' } });
    const actions = contentEl.createDiv({ cls: 'side-ask-modal-actions' });
    const cancel = new ButtonComponent(actions).setButtonText('Cancel').onClick(() => this.close());
    const confirm = new ButtonComponent(actions).setButtonText(confirmation.action).setWarning()
      .onClick(() => runAndClose(this, confirm, errorEl, confirmation.onConfirm));

    if (input) {
      const field = input;
      confirm.setDisabled(true);
      field.addEventListener('input', () => confirm.setDisabled(field.value.trim() !== typed?.trim()));
      field.focus();
    } else {
      cancel.buttonEl.focus();
    }
  }

  override onClose(): void {
    this.contentEl.empty();
  }
}

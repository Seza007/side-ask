import { Modal } from 'obsidian';
import type { App } from 'obsidian';
import { MakeForm } from './make-form';
import type { MakeFormOptions } from './make-form';
import { closePopoverOf } from './popover';
import { dress } from './surface';

/** Asks what to make of a note or of an answer, without leaving it. With a source, nothing has to be typed. */
export class MakeModal extends Modal {
  constructor(app: App, private readonly options: Omit<MakeFormOptions, 'onDone' | 'onCancel'>) {
    super(app);
  }

  override onOpen(): void {
    const { contentEl, options } = this;
    this.modalEl.addClass('side-ask-modal', 'side-ask-make');
    dress(contentEl, options.settings);
    this.setTitle('New in Studio');
    const form = new MakeForm(contentEl, { ...options, onDone: () => this.close(), onCancel: () => this.close() });
    // Obsidian puts the focus on the first control right after this.
    window.setTimeout(() => form.focus(), 0);
  }

  /** Escape reaches a modal before anything in it, and then closes only the list of models. */
  override close(): void {
    if (!closePopoverOf(this.contentEl, true)) super.close();
  }

  override onClose(): void {
    this.contentEl.empty();
  }
}

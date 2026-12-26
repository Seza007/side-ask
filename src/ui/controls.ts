import { Notice, setIcon, setTooltip } from 'obsidian';

/** A square button without text. Its label is shown on hover and read out by screen readers. */
export function iconButton(parent: HTMLElement, icon: string, label: string): HTMLButtonElement {
  const button = parent.createEl('button', { cls: 'side-ask-icon', type: 'button' });
  setIcon(button, icon);
  setLabel(button, label);
  return button;
}

/** Sets `aria-label`, which Obsidian also shows as its tooltip. A `title` would show a second one. */
export function setLabel(button: HTMLElement, label: string): void {
  if (button.getAttribute('aria-label') !== label) setTooltip(button, label);
}

const NOTICE_MS = 8000;

/** Tells what was done, with a button for what may come next, such as "Undo". */
export function noticeWithButton(text: string, label: string, run: () => void): void {
  const notice = new Notice('', NOTICE_MS);
  notice.messageEl.setText(text);
  const button = notice.messageEl.createEl('button', { cls: 'side-ask-notice-button', type: 'button', text: label });
  button.addEventListener('click', run);                             // the click also closes the notice
}

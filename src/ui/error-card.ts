import type * as C from '../contracts';

/** Appends a card with the cause, at most one fix, and the redacted stderr folded away. */
export function renderErrorCard(el: HTMLElement, error: C.SideAskError, on: { retry(): void; openSettings(): void; pickModel(): void }): void {
  const card = el.createDiv({ cls: 'side-ask-error-card', attr: { role: 'alert' } });
  card.createEl('p', { cls: 'side-ask-error-message', text: error.message });

  const { fix } = error;
  if (fix) {
    if (fix.command) {
      if (!fix.action) card.createEl('p', { cls: 'side-ask-error-hint', text: fix.label });
      renderCommand(card, fix.command);
    }
    if (fix.action) {
      const run = { retry: on.retry, 'open-settings': on.openSettings, 'pick-model': on.pickModel }[fix.action];
      const button = card.createEl('button', { cls: 'side-ask-error-fix', text: fix.label, type: 'button' });
      button.addEventListener('click', () => run.call(on));
    } else if (!fix.command) {
      card.createEl('p', { cls: 'side-ask-error-hint', text: fix.label });
    }
  }

  if (error.detail?.trim()) {
    const details = card.createEl('details', { cls: 'side-ask-error-detail' });
    details.createEl('summary', { text: 'Show details' });
    details.createEl('pre', { text: error.detail.trim(), attr: { tabindex: '0' } });
  }
}

function renderCommand(card: HTMLElement, command: string): void {
  const row = card.createDiv({ cls: 'side-ask-error-command' });
  row.createEl('code', { text: command });
  const button = row.createEl('button', { text: 'Copy', type: 'button', attr: { 'aria-label': 'Copy command' } });
  const win = card.ownerDocument.defaultView ?? window;
  let timer = 0;
  button.addEventListener('click', () => {
    const report = (text: string): void => {
      button.textContent = text;
      button.setAttribute('aria-label', text);
      win.clearTimeout(timer);
      timer = win.setTimeout(() => {
        button.textContent = 'Copy';
        button.setAttribute('aria-label', 'Copy command');
      }, 1600);
    };
    win.navigator.clipboard.writeText(command).then(() => report('Copied'), () => report('Copy failed'));
  });
}

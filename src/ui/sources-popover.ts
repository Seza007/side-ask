import { FuzzySuggestModal, Notice, setIcon } from 'obsidian';
import type { App, TFile } from 'obsidian';
import type * as C from '../contracts';
import { toUrl } from '../sources/fetch';
import type { SourceShelf } from '../sources/shelf';
import { iconButton, noticeWithButton, setLabel } from './controls';
import { openPopover } from './popover';

const WIDTH = 400;
const MAX_HEIGHT = 460;
const READABLE = new Set(['md', 'pdf', 'txt', 'csv', 'tex', 'json', 'canvas', 'html', 'htm', 'py', 'js', 'ts', 'c', 'cpp', 'h', 'java', 'r', 'ipynb', 'yaml', 'yml', 'xml']);

export const SOURCE_ICON: Record<C.NoteSource['kind'], string> = { link: 'globe', note: 'file-text', file: 'paperclip' };

export interface SourcesHost { readonly app: App; readonly settings: C.PluginSettings; readonly sources: SourceShelf }

/** Tells what was added, and takes it back if the user does not want it. */
export function tellAdded(host: SourcesHost, docPath: string, added: C.NoteSource[], again?: () => void): void {
  const text = added.length === 1 ? `Added “${added[0]!.name}” as a source` : `Added ${added.length} sources`;
  if (again) noticeWithButton(text, 'Ask again', again);
  else noticeWithButton(text, 'Undo', () => void Promise.all(added.map(({ id }) => host.sources.remove(docPath, id))));
}

export function tellFailed(e: unknown): void {
  if (e instanceof Error && e.message === 'Stopped.') return;
  if (!(e instanceof Error)) console.error('Side-Ask: could not add a source', e);
  new Notice(e instanceof Error ? e.message : 'Could not add the source');
}

export function openSource(app: App, { kind, ref }: Pick<C.SourceRef, 'kind' | 'ref'>, win: Window): void {
  if (kind === 'link' && /^https?:\/\//i.test(ref)) win.open(ref, '_blank', 'noopener');
  else if (kind === 'note' && app.vault.getFileByPath(ref)) void app.workspace.openLinkText(ref, '', true);
  else if (kind === 'note') new Notice('This note is not in the vault any more');
}

/** The sources of a note: what there is, and ways to add more. */
export function openSources(o: {
  anchor: HTMLElement; toggle: HTMLElement; host: SourcesHost; docPath: string;
  model(): C.ModelRef | null;
  onClose(): void;
}): { close(restoreFocus?: boolean): void } {
  const { host, docPath } = o;
  const { sources: shelf, app } = host;
  const win = o.anchor.ownerDocument.defaultView ?? window;
  const unfollow = shelf.onChange((path) => {
    if (path === docPath) show();
  });
  const popover = openPopover({
    anchor: o.anchor, toggle: o.toggle, settings: host.settings, cls: 'side-ask-sources', label: 'Sources of this note', width: WIDTH, maxHeight: MAX_HEIGHT,
    onClose: () => {
      unfollow();
      o.onClose();
    },
  });
  const { el } = popover;
  const run = (work: Promise<C.NoteSource | C.NoteSource[]>): Promise<boolean> => work.then((added) => {
    // One that the user has added is in sight. What a model has found may come much later.
    if (Array.isArray(added) || !el.isConnected) tellAdded(host, docPath, [added].flat());
    return true;
  }, (e: unknown) => {
    tellFailed(e);
    return false;
  });

  const heading = el.createDiv({ cls: 'side-ask-sources-heading' });
  heading.createSpan({ text: 'Sources of this note' });
  const count = heading.createSpan({ cls: 'side-ask-sources-count' });

  const form = el.createEl('form', { cls: 'side-ask-sources-form' });
  const input = form.createEl('input', {
    cls: 'side-ask-picker-search', type: 'text', placeholder: 'Paste a link, or say what to find on the web',
    attr: { 'aria-label': 'Link to add, or what to search the web for', spellcheck: 'false' },
  });
  const go = form.createEl('button', { cls: 'side-ask-sources-go', type: 'submit' });
  const isLink = (text: string): boolean => toUrl(text) !== null;
  const showGo = (): void => {
    go.setText(isLink(input.value) ? 'Add link' : 'Find');
    go.disabled = !input.value.trim();
  };
  input.addEventListener('input', showGo);
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const text = input.value.trim();
    if (!text) return;
    input.value = '';
    showGo();
    void run(isLink(text) ? shelf.addLink(docPath, text) : shelf.find(docPath, text, o.model() ?? undefined)).then((isDone) => {
      if (isDone || !el.isConnected || input.value) return;
      input.value = text;                // nothing has to be typed again
      showGo();
    });
  });

  const status = el.createDiv({ cls: 'side-ask-sources-status', attr: { role: 'status' } });
  status.createSpan({ cls: 'side-ask-live-dot', attr: { 'aria-hidden': 'true' } });
  const statusText = status.createSpan({ cls: 'side-ask-sources-status-text' });
  iconButton(status, 'x', 'Stop').addEventListener('click', () => shelf.job(docPath)?.stop());

  const list = el.createDiv({ cls: 'side-ask-sources-list', attr: { role: 'list' } });

  const footer = el.createDiv({ cls: 'side-ask-sources-footer' });
  const add = (icon: string, text: string, onClick: () => void): void => {
    const button = footer.createEl('button', { cls: 'side-ask-action', type: 'button' });
    setIcon(button.createSpan({ cls: 'side-ask-chip-icon', attr: { 'aria-hidden': 'true' } }), icon);
    button.createSpan({ text });
    button.addEventListener('click', onClick);
  };
  const current = app.vault.getFileByPath(docPath);
  if (current?.extension.toLowerCase() === 'pdf' && !shelf.known(docPath).some(({ ref }) => ref === docPath)) {
    add('file-text', 'Add this PDF', () => void run(shelf.addNote(docPath, current)));
  }
  add('file-plus', 'Add from vault', () => {
    popover.close(false);
    new VaultFileModal(app, docPath, new Set(shelf.known(docPath).map(({ ref }) => ref)), (file) => void run(shelf.addNote(docPath, file))).open();
  });
  add('paperclip', 'Add a file', () => {
    // Outside of the box, which may be closed by the dialog.
    const chooser = o.anchor.createEl('input', { type: 'file', attr: { multiple: '' } });
    chooser.hide();
    chooser.addEventListener('change', () => {
      const files = [...chooser.files ?? []];
      chooser.remove();
      void (async () => {
        for (const file of files) await run(shelf.addFile(docPath, file));
      })();
    });
    chooser.addEventListener('cancel', () => chooser.remove());
    chooser.click();
  });

  const addRow = (source: C.NoteSource): void => {
    const { id, n, kind, name, ref, off, foundBy, chars } = source;
    const isGone = kind === 'note' && !app.vault.getFileByPath(ref);
    const row = list.createDiv({ cls: 'side-ask-source', attr: { role: 'listitem', 'data-id': id } });
    row.toggleClass('is-off', off === true || isGone);
    const use = row.createEl('input', { type: 'checkbox', attr: { 'aria-label': `Use S${n}, ${name}` } });
    use.checked = !off;
    use.addEventListener('change', () => void shelf.setOff(docPath, id, !use.checked).catch(tellFailed));
    const detail = [
      isGone ? 'Not in the vault any more' : kind === 'link' ? shortLink(ref) : kind === 'note' ? ref : 'File',
      chars !== undefined && size(chars), foundBy && `found by ${foundBy}`,
    ].filter(Boolean).join(' · ');
    const main = row.createEl(kind === 'file' ? 'div' : 'button', { cls: 'side-ask-source-open', ...(kind !== 'file' && { type: 'button' }), title: ref || name } as DomElementInfo);
    setIcon(main.createSpan({ cls: 'side-ask-source-icon', attr: { 'aria-hidden': 'true' } }), SOURCE_ICON[kind]);
    const text = main.createSpan({ cls: 'side-ask-thread-text' });
    const title = text.createSpan({ cls: 'side-ask-thread-title' });
    title.createSpan({ cls: 'side-ask-source-number', text: `S${n}` });
    title.appendText(name);
    text.createSpan({ cls: 'side-ask-thread-detail', text: detail });
    if (kind !== 'file') main.addEventListener('click', () => openSource(app, source, win));
    iconButton(row, 'x', `Remove S${n}, ${name}`).addEventListener('click', () => {
      void shelf.remove(docPath, id).then((undo) => noticeWithButton(`Removed “${name}”`, 'Undo', () => void undo().catch(tellFailed)), tellFailed);
      input.focus();
    });
  };

  let shown = '';
  const show = (): void => {
    const sources = shelf.known(docPath);
    const job = shelf.job(docPath);
    status.toggle(job !== null);
    statusText.setText(job?.text ?? '');
    const used = sources.filter(({ off }) => !off).length;
    count.setText(sources.length === 0 ? '' : used === sources.length ? String(used) : `${used} of ${sources.length} in use`);
    const wanted = JSON.stringify(sources);
    if (wanted !== shown) {
      shown = wanted;
      const focused = list.contains(el.ownerDocument.activeElement) ? (el.ownerDocument.activeElement!.closest('.side-ask-source') as HTMLElement | null)?.dataset.id : null;
      list.empty();
      for (const source of sources) addRow(source);
      if (sources.length === 0) {
        list.createDiv({ cls: 'side-ask-sources-empty', text: 'Sources go along with every question about this note, and answers cite them as S1, S2 and so on. Your notes are not sent to the search, only what you type here and the name of the note.' });
      }
      if (focused) list.querySelector<HTMLElement>(`[data-id="${focused}"] input`)?.focus();
    }
    popover.place();
  };
  show();
  showGo();
  input.focus();
  return popover;
}

class VaultFileModal extends FuzzySuggestModal<TFile> {
  constructor(app: App, private readonly docPath: string, private readonly known: ReadonlySet<string>, private readonly onPick: (file: TFile) => void) {
    super(app);
    this.setPlaceholder('Add a note, PDF or text file of this vault as a source');
  }

  getItems(): TFile[] {
    return this.app.vault.getFiles()
      .filter(({ path, extension }) => READABLE.has(extension.toLowerCase()) && !this.known.has(path) && (path !== this.docPath || extension.toLowerCase() !== 'md'))
      .sort((a, b) => b.stat.mtime - a.stat.mtime);
  }

  getItemText({ path }: TFile): string {
    return path.replace(/\.md$/i, '');
  }

  onChooseItem(file: TFile): void {
    this.onPick(file);
  }
}

/** Shows how many sources a note has, on the button that opens the list. */
export function showSourceCount(button: HTMLElement, sources: readonly C.NoteSource[], isBusy: boolean): void {
  const used = sources.filter(({ off }) => !off).length;
  let badge = button.querySelector<HTMLElement>('.side-ask-count');
  badge ??= button.createSpan({ cls: 'side-ask-count', attr: { 'aria-hidden': 'true' } });
  badge.setText(used > 0 ? String(used) : '');
  badge.toggle(used > 0);
  button.toggleClass('is-live', isBusy);
  setLabel(button, isBusy ? 'Sources (a page is on its way)' : used > 0 ? `Sources of this note (${used} in use)` : 'Sources and web search');
}

function shortLink(link: string): string {
  try {
    const { hostname, pathname } = new URL(link);
    return hostname.replace(/^www\./, '') + (pathname === '/' ? '' : decodeURI(pathname));
  } catch {
    return link;
  }
}

function size(chars: number): string {
  const words = Math.round(chars / 6);
  return words < 1000 ? `${words} words` : `${Math.round(words / 1000)}k words`;
}

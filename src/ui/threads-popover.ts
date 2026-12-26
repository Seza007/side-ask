import { Menu, Notice } from 'obsidian';
import type { App } from 'obsidian';
import type { ChatController } from '../chat/controller';
import type * as C from '../contracts';
import { findThread } from '../core/thread-search';
import type { ThreadStore } from '../store/threads';
import { ConfirmModal } from './confirm';
import { iconButton } from './controls';
import { noteName } from './message';
import { drawNews, NEWS_TEXT } from './tab-strip';

const SEARCH_FROM = 6;                  // with fewer threads, all of them can be seen anyway
const NOTES_SHOWN = 4;                  // other notes, until the user asks for all of them

export interface ThreadListHost { readonly app: App; readonly controller: ChatController; readonly store: ThreadStore }

interface Row { id: string; docPath: string; title: string; updatedAt: number; count: number; isTab: boolean }
interface Group { heading: string; rows: Row[]; isElsewhere?: boolean }

/**
 * Lists the side questions below the header of the panel, in groups: the open tabs of this note, those
 * of other notes, and what was closed in this one. It is a child of the panel itself, because glass
 * inside the glass of the header would have nothing to blur.
 */
export async function openThreadList(o: {
  root: HTMLElement;
  button: HTMLElement;                  // opens and closes the list
  host: ThreadListHost;
  docPath: string;
  current(): C.Thread | null;
  rename?: string;                      // the thread to rename at once
  onOpen(docPath: string, id: string): void;
  onCloseTabs(ids: string[]): void;
  onClose(): void;
}, register: (close: (restoreFocus: boolean) => void) => void): Promise<void> {
  const { app, controller, store } = o.host;
  const { docPath, button } = o;
  const doc = o.root.ownerDocument;
  const box = o.root.createDiv({ cls: 'side-ask-threads side-ask-glass', attr: { role: 'dialog', 'aria-label': 'All side questions', tabindex: '-1' } });
  let closed = false;

  const close = (restoreFocus: boolean): void => {
    if (closed) return;
    closed = true;
    doc.removeEventListener('pointerdown', onPointerDown, true);
    box.remove();
    button.setAttribute('aria-expanded', 'false');
    if (restoreFocus) button.focus();
    o.onClose();
  };
  const onPointerDown = (event: PointerEvent): void => {
    const target = event.target as Element;
    if (!box.contains(target) && !button.contains(target) && !target.closest('.menu')) close(false);
  };
  register(close);
  button.setAttribute('aria-expanded', 'true');
  doc.addEventListener('pointerdown', onPointerDown, true);
  box.addEventListener('focusout', (event) => {
    const to = event.relatedTarget as Element | null;
    if (to && !box.contains(to) && !button.contains(to) && !to.closest('.menu')) close(false);
  });
  box.addEventListener('keydown', (event) => {
    if (event.isComposing || (event.target as Element).matches('.side-ask-thread-name')) return;
    if (event.key === 'Escape') close(true);
    else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      const stops = Array.from(box.querySelectorAll<HTMLElement>('.side-ask-threads-search, .side-ask-thread-open'));
      const at = stops.indexOf(doc.activeElement as HTMLElement) + (event.key === 'ArrowDown' ? 1 : -1);
      stops.at(at % Math.max(stops.length, 1))?.focus();
    } else return;
    event.preventDefault();
    event.stopPropagation();
  });

  const toRow = (thread: C.ThreadSummary | C.Thread): Row => ({
    id: thread.id, docPath: thread.docPath, title: controller.label(thread), updatedAt: thread.updatedAt,
    count: 'messages' in thread ? thread.messages.length : thread.messageCount, isTab: thread.tab !== undefined,
  });
  const load = async (): Promise<{ groups: Group[]; failed: boolean }> => {
    const [{ threads, failed }, elsewhere] = await Promise.all([controller.list(docPath), controller.elsewhere(docPath)]);
    const here = controller.tabs(docPath).filter(({ id }) => !controller.isBlank(id));
    const current = o.current();
    // Shown because it came with the note, not because somebody opened it.
    if (current && current.messages.length > 0 && current.tab === undefined && controller.thread(current.id)) here.unshift(current);
    const earlier = threads.filter(({ id }) => !here.some((tab) => tab.id === id));
    const groups: Group[] = [
      { heading: docPath ? 'This note' : 'Without a note', rows: here.map(toRow) },
      // The note may have been deleted since.
      ...elsewhere.filter((note) => !note.docPath || app.vault.getFileByPath(note.docPath))
        .map((note) => ({ heading: noteName(note.docPath) || 'Without a note', rows: note.threads.map(toRow), isElsewhere: true })),
      { heading: here.length > 0 ? 'Earlier in this note' : docPath ? 'This note' : 'Without a note', rows: earlier.map(toRow) },
    ];
    return { groups: groups.filter(({ rows }) => rows.length > 0), failed };
  };

  let { groups, failed } = await load();
  if (closed) return;
  let renaming = o.rename;
  let allNotes = false;
  let texts: Map<string, C.Thread> | null = null;                    // with their messages, once somebody searches

  let search: HTMLInputElement | null = null;
  if (groups.flatMap(({ rows }) => rows).length >= SEARCH_FROM) {
    search = box.createEl('input', {
      cls: 'side-ask-threads-search', type: 'text', placeholder: 'Search side questions', attr: { 'aria-label': 'Search side questions', spellcheck: 'false' },
    });
    search.addEventListener('input', () => void find());
  }
  const list = box.createDiv({ cls: 'side-ask-threads-list' });

  const find = async (): Promise<void> => {
    if (!texts) {
      const notes = new Set([docPath, ...groups.flatMap(({ rows }) => rows.map((row) => row.docPath))]);
      const threads = await Promise.all([...notes].map((path) => store.all(path).catch((e: unknown) => {
        console.error('Side-Ask: could not read the threads of a note', e);
        return [];
      })));
      texts ??= new Map(threads.flat().map((thread) => [thread.id, thread]));
    }
    if (!closed) show();
  };

  const addRow = (row: Row, place: string): HTMLElement => {
    const { id, title, count, updatedAt } = row;
    const news = controller.news(id);
    const questions = Math.ceil(count / 2);
    const detail = place || (count === 0 ? 'Not sent yet' : `${formatTime(updatedAt)} · ${questions} ${questions === 1 ? 'question' : 'questions'}`);
    const el = list.createDiv({ cls: 'side-ask-thread' });
    const main = el.createEl('button', {
      cls: 'side-ask-thread-open', type: 'button', title, attr: id === o.current()?.id ? { 'aria-current': 'true' } : {},
    });
    const text = main.createSpan({ cls: 'side-ask-thread-text' });
    text.createSpan({ cls: 'side-ask-thread-title', text: title });
    text.createSpan({ cls: 'side-ask-thread-detail', text: news ? `${NEWS_TEXT[news]} · ${detail}` : detail });
    drawNews(main.createSpan(), news);
    main.addEventListener('click', () => {
      close(false);
      o.onOpen(row.docPath, id);
    });
    const more = iconButton(el, 'ellipsis', `More about ${title}`);
    more.setAttribute('aria-haspopup', 'menu');
    more.addEventListener('click', () => openMenu(row, more));
    return el;
  };

  /** Takes threads out of the tabs, and shows what is left. */
  const closeTabs = async (rows: Row[]): Promise<void> => {
    for (const row of rows) await controller.open(row.docPath, row.id);              // one that is only on the disk
    o.onCloseTabs(rows.map(({ id }) => id));
    ({ groups, failed } = await load());
    if (closed) return;
    show();
    focusRow(undefined);
  };

  const addHeading = ({ heading, rows, isElsewhere }: Group): void => {
    const el = list.createDiv({ cls: 'side-ask-threads-heading' });
    el.createSpan({ cls: 'side-ask-threads-heading-text', text: heading, ...(isElsewhere && { title: rows[0]!.docPath }) });
    const tabs = rows.filter(({ isTab }) => isTab);
    if (tabs.length === 0 || search?.value.trim()) return;           // "all" would mean only those that were found
    const label = tabs.length === 1 ? 'Close the tab' : `Close all ${tabs.length} tabs`;
    iconButton(el, 'x', `${label} of ${isElsewhere ? heading : 'this note'}`).addEventListener('click', () => void closeTabs(tabs));
  };

  const addNameField = (row: Row): void => {
    const input = list.createDiv({ cls: 'side-ask-thread' }).createEl('input', {
      cls: 'side-ask-thread-name', type: 'text', value: row.title, attr: { 'aria-label': 'Name of the side question', maxlength: '200' },
    });
    const finish = (save: boolean): void => {
      if (renaming !== row.id) return;
      renaming = undefined;
      const title = input.value.trim();
      if (save && title && title !== row.title) {
        row.title = title;
        void controller.renameThread(row.docPath, row.id, title).then((found) => {
          if (!found) new Notice('That side question could not be read');
        });
      }
      if (closed) return;
      show();
      focusRow(row.id);
    };
    input.addEventListener('keydown', (event) => {
      if (event.isComposing || (event.key !== 'Enter' && event.key !== 'Escape')) return;
      event.preventDefault();
      event.stopPropagation();
      finish(event.key === 'Enter');
    });
    input.addEventListener('blur', () => finish(true));
    input.focus();
    input.select();
  };

  const openMenu = (row: Row, more: HTMLElement): void => {
    const isEmpty = row.count === 0;
    const isLive = controller.news(row.id) === 'answering';
    const menu = new Menu();
    if (row.isTab) menu.addItem((item) => item.setTitle('Close tab').setIcon('x').onClick(() => void closeTabs([row])));
    menu.addItem((item) => item.setTitle('Rename').setIcon('pencil').setDisabled(isEmpty).onClick(() => {
      renaming = row.id;
      show();
    }));
    menu.addItem((item) => item.setTitle('Delete').setIcon('trash-2').setWarning(true).setDisabled(isEmpty || isLive).onClick(() => {
      close(false);
      confirmDelete(o.host, row.docPath, row);
    }));
    const rect = more.getBoundingClientRect();
    menu.showAtPosition({ x: rect.right, y: rect.bottom, left: true }, doc);
  };

  const shownRows = new Map<string, HTMLElement>();
  const focusRow = (id: string | undefined): void => (shownRows.get(id ?? '')?.querySelector('button') ?? search ?? box).focus();

  const show = (): void => {
    const query = search?.value.trim() ?? '';
    list.empty();
    shownRows.clear();
    const notes = groups.filter(({ isElsewhere }) => isElsewhere);
    const hidden = new Set(allNotes || query || notes.length <= NOTES_SHOWN + 1 ? [] : notes.slice(NOTES_SHOWN));
    for (const group of groups) {
      if (hidden.has(group)) {
        if (group !== notes.at(-1)) continue;
        // In the place of the last one, so that what was closed in this note stays below.
        list.createEl('button', { cls: 'side-ask-action side-ask-threads-all', type: 'button', text: `Show ${hidden.size} more notes` })
          .addEventListener('click', () => {
            allNotes = true;
            show();
            focusRow(notes[NOTES_SHOWN]!.rows[0]!.id);
          });
        continue;
      }
      const found = group.rows.flatMap((row) => {
        // An unsent question is in no list of messages, but its title is all there is to it.
        const place = query ? findThread({ ...(controller.thread(row.id) ?? texts?.get(row.id)), title: row.title }, query) : '';
        return place === null ? [] : [{ row, place }];
      });
      if (found.length > 0) addHeading({ ...group, rows: found.map(({ row }) => row) });
      for (const { row, place } of found) {
        if (row.id === renaming) addNameField(row);
        else shownRows.set(row.id, addRow(row, place));
      }
    }
    if (shownRows.size > 0 || renaming) return;
    const empty = list.createDiv({ cls: 'side-ask-threads-empty' });
    empty.setText(failed ? 'The saved side questions could not be read.' : query ? `No side question mentions “${query}”.` : 'No side questions yet.');
    if (query) {
      empty.createEl('button', { cls: 'side-ask-action', type: 'button', text: 'Clear search' }).addEventListener('click', () => {
        search!.value = '';
        show();
        search!.focus();
      });
    }
  };

  show();
  if (!renaming) focusRow(o.current()?.id);
}

/** Names the side question and says what goes with it, because it cannot be brought back. */
export function confirmDelete({ app, controller }: ThreadListHost, docPath: string, { id, title, count }: { id: string; title: string; count: number }): void {
  const questions = Math.ceil(count / 2);
  new ConfirmModal(app, {
    title: `Delete “${title}”?`,
    body: `This deletes ${questions === 1 ? 'the question' : `all ${questions} questions`} with the answers, highlights and notes. You cannot undo this.`,
    action: 'Delete side question',
    onConfirm: () => controller.removeThread(docPath, id),
  }).open();
}

function formatTime(time: number): string {
  return new Date(time).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

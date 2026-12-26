import { setIcon } from 'obsidian';
import type * as C from '../contracts';
import { iconButton, setLabel } from './controls';

export interface Tab { id: string; title: string; news: C.ThreadNews | null }

export interface TabStripHost {
  /** `byKey`: the user goes through the tabs with the arrow keys, so the focus has to stay on them. */
  onOpen(id: string, byKey: boolean): void;
  onClose(id: string): void;
  onMenu(id: string, at: { x: number; y: number }): void;
}

interface Item { el: HTMLElement; tab: HTMLButtonElement; mark: HTMLElement; text: HTMLElement; shown: string }

export const NEWS_TEXT: Record<C.ThreadNews, string> = { answering: 'Answering now', answered: 'New answer', failed: 'No answer' };

const EDGE = 24;                        // room next to the current tab, so that the one after it can be seen

/** A sign for what is new in a thread. Each has a shape of its own, not just a colour. */
export function drawNews(el: HTMLElement, news: C.ThreadNews | null): void {
  el.className = 'side-ask-news';
  el.setAttribute('aria-hidden', 'true');
  el.empty();
  el.toggle(news !== null);
  if (news) el.addClass(`is-${news}`);
  if (news === 'failed') setIcon(el, 'alert-circle');
}

/** The open side questions of a note. A single one needs no tab, so then the strip is hidden. */
export class TabStrip {
  readonly el: HTMLElement;
  /** The tabs in the order in which they were shown last. */
  ids: string[] = [];
  private readonly items = new Map<string, Item>();
  private current: string | undefined;

  constructor(parent: HTMLElement, private readonly panelId: string, private readonly host: TabStripHost) {
    this.el = parent.createDiv({ cls: 'side-ask-tabs', attr: { role: 'tablist', 'aria-label': 'Side questions about this note' } });
    this.el.hide();
    this.el.addEventListener('scroll', () => this.showEdges(), { passive: true });
    this.el.addEventListener('wheel', (event) => {
      if (event.deltaX !== 0 || event.ctrlKey || this.el.scrollWidth <= this.el.clientWidth) return;
      event.preventDefault();           // a plain mouse wheel goes up and down only
      this.el.scrollLeft += event.deltaY;
    });
    this.el.addEventListener('keydown', (event) => this.onKey(event));
  }

  show(tabs: Tab[], current: string | undefined): void {
    const hadFocus = this.el.contains(this.el.ownerDocument.activeElement);
    this.ids = tabs.map(({ id }) => id);
    for (const [id, item] of this.items) {
      if (this.ids.includes(id)) continue;
      item.el.remove();
      this.items.delete(id);
    }
    tabs.forEach(({ id, title, news }, n) => {
      const item = this.items.get(id) ?? this.add(id);
      if (this.el.children[n] !== item.el) this.el.insertBefore(item.el, this.el.children[n] ?? null);
      const isCurrent = id === current;
      const shown = JSON.stringify([title, news, isCurrent]);
      if (shown === item.shown) return;
      item.shown = shown;
      item.el.toggleClass('is-active', isCurrent);
      item.tab.setAttribute('aria-selected', String(isCurrent));
      item.tab.tabIndex = isCurrent ? 0 : -1;
      setLabel(item.tab, news ? `${title} (${NEWS_TEXT[news].toLowerCase()})` : title);
      item.text.setText(title);
      drawNews(item.mark, news);
    });

    const isShown = tabs.length > 1;
    const isNew = current !== this.current || isShown !== this.el.isShown();
    this.current = current;
    this.el.toggle(isShown);
    if (isNew) this.reveal();
    else this.showEdges();
    // The focused tab was closed.
    if (hadFocus && isShown && !this.el.contains(this.el.ownerDocument.activeElement)) this.focus();
  }

  focus(): void {
    this.items.get(this.current ?? '')?.tab.focus({ preventScroll: true });
  }

  /** Scrolls to the current tab. Also to be called when the width has changed. */
  reveal(): void {
    const el = this.items.get(this.current ?? '')?.el;
    if (el) {
      const { offsetLeft: left, offsetWidth: width } = el;
      const { scrollLeft, clientWidth } = this.el;
      if (left - EDGE < scrollLeft) this.el.scrollLeft = left - EDGE;
      else if (left + width + EDGE > scrollLeft + clientWidth) this.el.scrollLeft = left + width + EDGE - clientWidth;
    }
    this.showEdges();
  }

  /** Lets the tabs fade out where there are more of them. */
  private showEdges(): void {
    const { scrollLeft, scrollWidth, clientWidth } = this.el;
    this.el.toggleClass('is-cut-start', scrollLeft > 1);
    this.el.toggleClass('is-cut-end', scrollWidth - clientWidth - scrollLeft > 1);
  }

  private add(id: string): Item {
    const el = this.el.createDiv({ cls: 'side-ask-tab', attr: { role: 'presentation' } });
    const tab = el.createEl('button', {
      cls: 'side-ask-tab-open', type: 'button', attr: { role: 'tab', 'aria-controls': this.panelId, 'aria-keyshortcuts': 'Delete' },
    });
    const item: Item = { el, tab, mark: tab.createSpan(), text: tab.createSpan({ cls: 'side-ask-tab-text' }), shown: '' };
    tab.addEventListener('click', () => this.host.onOpen(id, false));

    // Only for the pointer. With the keyboard it is the Delete key, and the menu has it for everybody.
    const close = iconButton(el, 'x', 'Close');
    close.addClass('side-ask-tab-close');
    close.tabIndex = -1;
    close.setAttribute('aria-hidden', 'true');
    close.addEventListener('click', () => this.host.onClose(id));
    el.addEventListener('mousedown', (event) => {
      // The focus stays where it is, and the middle button does not start to scroll.
      if (event.button === 1 || close.contains(event.target as Node)) event.preventDefault();
    });
    el.addEventListener('auxclick', (event) => {
      if (event.button === 1) this.host.onClose(id);
    });
    el.addEventListener('contextmenu', (event) => {
      event.preventDefault();
      this.host.onMenu(id, { x: event.clientX, y: event.clientY });
    });
    this.items.set(id, item);
    return item;
  }

  private onKey(event: KeyboardEvent): void {
    if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
    const at = this.ids.findIndex((id) => this.items.get(id)?.tab === event.target);
    if (at < 0) return;
    const last = this.ids.length - 1;
    const to = {
      ArrowLeft: at > 0 ? at - 1 : last, ArrowRight: at < last ? at + 1 : 0, Home: 0, End: last,
    }[event.key];
    if (to !== undefined) {
      this.host.onOpen(this.ids[to]!, true);
      this.focus();
    } else if (event.key === 'Delete') this.host.onClose(this.ids[at]!);
    else return;
    event.preventDefault();
    event.stopPropagation();
  }
}

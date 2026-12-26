import { Component, MarkdownView, Notice } from 'obsidian';
import { useSelection } from '../obsidian/commands';
import type { CommandHost, SelectionAction } from '../obsidian/commands';
import { dress } from './surface';

const GAP = 6;
const SETTLE_MS = 120;

export interface SelectionButton { text: string; title: string; run(): void }
type Offer = (selected: Range) => SelectionButton[];

/** Elements outside of notes whose text gets buttons of its own when it is selected. */
const offers = new WeakMap<Element, Offer>();

/** `buttons` is asked for every selection that starts or ends in `el`. With none, nothing is shown. */
export function offerOnSelection(el: HTMLElement, buttons: Offer): void {
  el.addClass('side-ask-selectable');
  offers.set(el, buttons);
}

interface Target {
  first: DOMRect; last: DOMRect;        // the first and the last line of the selection
  area: DOMRect;                        // what the user can see of the text around it
  buttons: SelectionButton[];
}

/** Offers "Ask" and "Quote" next to a selection in reading view, in the main window and in pop-outs. */
export class ReadingSelectionButton extends Component {
  private readonly bars = new Map<Document, SelectionBar>();
  private active = false;

  constructor(private readonly plugin: CommandHost) {
    super();
  }

  override onload(): void {
    const { workspace } = this.plugin.app;
    this.active = true;
    this.registerEvent(workspace.on('window-open', ({ doc }) => this.attach(doc)));
    this.registerEvent(workspace.on('window-close', ({ doc }) => this.detach(doc)));
    this.registerEvent(workspace.on('active-leaf-change', (leaf) => {
      if (leaf) this.attach(leaf.view.containerEl.ownerDocument);
      for (const bar of this.bars.values()) bar.schedule();
    }));
    workspace.onLayoutReady(() => {
      if (!this.active) return;
      workspace.iterateAllLeaves((leaf) => this.attach(leaf.view.containerEl.ownerDocument));
    });
  }

  override onunload(): void {
    this.active = false;
    for (const doc of [...this.bars.keys()]) this.detach(doc);
  }

  private attach(doc: Document): void {
    if (this.bars.has(doc) || !doc.defaultView) return;
    this.bars.set(doc, new SelectionBar(this.plugin, doc, doc.defaultView));
  }

  private detach(doc: Document): void {
    this.bars.get(doc)?.destroy();
    this.bars.delete(doc);
  }
}

/** The toolbar and the listeners of one window. */
class SelectionBar {
  private el: HTMLElement | null = null;
  private shown = '';                   // the buttons in `el`
  private timer: number | undefined;
  private selecting = false;            // a pointer is down, so the selection is not final
  private dismissed = false;            // by Escape, until the selection changes
  private readonly listeners = new AbortController();

  constructor(
    private readonly plugin: CommandHost,
    private readonly doc: Document,
    private readonly win: Window,
  ) {
    const { signal } = this.listeners;
    const release = (): void => {
      this.selecting = false;
      this.schedule();
    };
    doc.addEventListener('selectionchange', () => {
      this.dismissed = false;
      this.schedule();
    }, { signal });
    doc.addEventListener('pointerdown', (event) => {
      if (this.el?.contains(event.target as Node)) return;
      this.selecting = true;
      this.hide();
    }, { signal, capture: true });
    doc.addEventListener('mouseup', release, { signal, capture: true });
    doc.addEventListener('pointercancel', release, { signal, capture: true });    // the press became a drag
    win.addEventListener('pointerup', release, { signal, capture: true });
    win.addEventListener('blur', release, { signal });
    doc.addEventListener('scroll', (event) => {
      const anchor = win.getSelection()?.anchorNode ?? null;
      if (!this.el || !(event.target as Node).contains(anchor)) return;           // e.g. an answer that grows
      this.hide();
      this.schedule();
    }, { signal, capture: true, passive: true });
    doc.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape' || !this.el) return;
      this.dismissed = true;
      this.hide();
    }, { signal, capture: true });
    win.addEventListener('resize', () => {
      this.hide();
      this.schedule();
    }, { signal });
  }

  destroy(): void {
    this.listeners.abort();
    this.win.clearTimeout(this.timer);
    this.hide();
  }

  /** Waits until the selection, the scrolling or the layout has settled. */
  schedule(): void {
    this.win.clearTimeout(this.timer);
    this.timer = this.win.setTimeout(() => this.update(), SETTLE_MS);
  }

  private update(): void {
    const target = this.selecting || this.dismissed ? null : this.target();
    if (!target) {
      this.hide();
      return;
    }
    const { first, last, area, buttons } = target;
    const wanted = buttons.map(({ text }) => text).join();
    if (wanted !== this.shown) this.hide();
    this.shown = wanted;
    const el = this.el ??= this.build(buttons);
    const { offsetWidth: width, offsetHeight: height } = el;
    const minTop = Math.max(area.top, 0) + GAP;
    const maxTop = Math.min(area.bottom, this.win.innerHeight) - height - GAP;
    // Above the selection, or below it if there is no room, or inside a selection that fills the view.
    const above = first.top - height - GAP;
    const top = above >= minTop ? above : Math.min(last.bottom + GAP, maxTop);
    const maxLeft = Math.min(area.right, this.win.innerWidth) - width - GAP;
    const left = Math.max(Math.min(first.left + first.width / 2 - width / 2, maxLeft), Math.max(area.left, 0) + GAP);
    el.setCssStyles({ top: `${Math.max(top, minTop)}px`, left: `${left}px` });
  }

  /** Where the selection is on screen, if there is something to do with it. */
  private target(): Target | null {
    const selection = this.win.getSelection();
    if (!selection || selection.isCollapsed || selection.rangeCount === 0 || !selection.toString().trim()) return null;
    const range = selection.getRangeAt(0);
    const source = this.answer(selection, range) ?? this.preview(selection);
    if (!source || source.buttons.length === 0) return null;

    const { area, buttons } = source;
    const rects = Array.from(range.getClientRects()).filter((rect) => rect.width > 0 && rect.height > 0);
    const first = rects[0];
    const last = rects.at(-1);
    if (!first || !last || last.bottom < area.top || first.top > area.bottom) return null;
    return { first, last, area, buttons };
  }

  private answer({ anchorNode, focusNode }: Selection, range: Range): Pick<Target, 'area' | 'buttons'> | null {
    const el = [anchorNode, focusNode].map((node) => elementOf(node)?.closest('.side-ask-selectable')).find((found) => found);
    const offer = el && offers.get(el);
    const area = el?.closest('.side-ask-messages')?.getBoundingClientRect();
    return offer && area ? { area, buttons: offer(range) } : null;
  }

  private preview({ anchorNode, focusNode }: Selection): Pick<Target, 'area' | 'buttons'> | null {
    // Also true for an embed in Live Preview or a hover preview, hence the check of the view.
    if (!inPreview(anchorNode) && !inPreview(focusNode)) return null;
    const view = this.plugin.app.workspace.getLeavesOfType('markdown').map((leaf) => leaf.view)
      .find((v) => v.containerEl.contains(anchorNode) || v.containerEl.contains(focusNode));
    if (!(view instanceof MarkdownView) || view.getMode() !== 'preview') return null;
    const button = (text: string, title: string, action: SelectionAction): SelectionButton => ({
      text, title,
      run: () => {
        // The selection is read before the first wait, so hiding cannot disturb it.
        useSelection(this.plugin, action, this.win).catch((e: unknown) => {
          console.error('Side-Ask: could not use the selection', e);
          new Notice('Side-Ask could not use the selection');
        });
      },
    });
    return {
      area: view.contentEl.getBoundingClientRect(),
      buttons: [
        button('Ask', 'Ask Side-Ask about the selection', 'ask'),
        button('Quote', 'Quote the selection to Side-Ask', 'quote'),
      ],
    };
  }

  private build(buttons: SelectionButton[]): HTMLElement {
    const el = this.doc.body.createDiv({ cls: 'side-ask-selection-btn side-ask-popover', attr: { role: 'toolbar', 'aria-label': 'Side-Ask' } });
    dress(el, this.plugin.settings);
    // A press on a button would otherwise clear the selection before the click.
    el.addEventListener('mousedown', (event) => event.preventDefault());
    for (const { text, title } of buttons) {
      const button = el.createEl('button', { type: 'button', text, title });
      button.addEventListener('click', () => {
        // Asked again: text may have been selected further since the buttons were made.
        const now = this.target()?.buttons.find((other) => other.text === text);
        this.dismissed = true;
        this.hide();
        now?.run();
      });
    }
    return el;
  }

  private hide(): void {
    this.el?.remove();
    this.el = null;
    this.shown = '';
  }
}

/** `instanceof Element` is false for nodes of a pop-out window. */
function elementOf(node: Node | null): Element | null | undefined {
  return node?.nodeType === 1 ? node as Element : node?.parentElement;
}

function inPreview(node: Node | null): boolean {
  return !!elementOf(node)?.closest('.markdown-preview-view');
}

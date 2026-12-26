import type * as C from '../contracts';
import { dress } from './surface';

export interface Popover {
  readonly el: HTMLElement;
  readonly anchor: HTMLElement;
  place(): void;
  /** By default, focus goes back only if it is still in the popover. */
  close(restoreFocus?: boolean): void;
}

export interface PopoverOptions {
  anchor: HTMLElement;                  // the popover stands above or below it
  toggle?: HTMLElement;                 // a click on it is left to the caller; by default the anchor
  settings: Pick<C.PluginSettings, 'glass'>;
  cls: string; label: string;
  width: number; maxHeight: number;
  onClose(): void;
}

const MARGIN = 8;
const GAP = 4;
const MIN_HEIGHT = 120;

let current: Popover | null = null;

/** Closes the popover that belongs to something inside `el`. The focus stays where it is. True if there was one. */
export function closePopoverOf(el: HTMLElement, restoreFocus = false): boolean {
  if (!current || !el.contains(current.anchor)) return false;
  current.close(restoreFocus);
  return true;
}

/**
 * Opens a box on <body>. There is only one at a time. Escape, a click elsewhere and moving the focus
 * out of it close it. Focus then goes back to where it was; `onClose` runs after that and may move
 * it, for example to the composer.
 */
export function openPopover(o: PopoverOptions): Popover {
  current?.close();

  const doc = o.anchor.ownerDocument;
  const win = doc.defaultView ?? window;
  const focusedBefore = doc.activeElement;
  let closed = false;

  // A modal covers the rest of <body>, and keeps the focus in itself.
  const el = (o.anchor.closest('.modal-container') ?? doc.body).createDiv({ cls: `side-ask-popover ${o.cls}`, attr: { role: 'dialog', 'aria-label': o.label } });
  dress(el, o.settings);

  const place = (): void => {
    if (!o.anchor.isConnected) {
      popover.close(false);
      return;
    }
    placeNear(el, o.anchor, o.width, o.maxHeight);
  };

  const inside = (target: EventTarget | null): boolean =>
    el.contains(target as Node | null) || (o.toggle ?? o.anchor).contains(target as Node | null);
  const onPointerDown = (event: PointerEvent): void => {
    if (!inside(event.target)) popover.close(false);
  };
  const onFocusOut = (event: FocusEvent): void => {
    if (event.relatedTarget && !inside(event.relatedTarget)) popover.close(false);
  };
  const onScroll = (event: Event): void => {
    if (!el.contains(event.target as Node)) place();
  };

  const popover: Popover = {
    el, place, anchor: o.anchor,
    close: (restoreFocus = el.contains(doc.activeElement)) => {
      if (closed) return;
      closed = true;
      if (current === popover) current = null;
      doc.removeEventListener('pointerdown', onPointerDown, true);
      doc.removeEventListener('scroll', onScroll, true);
      win.removeEventListener('resize', place);
      el.removeEventListener('focusout', onFocusOut);
      el.remove();
      if (restoreFocus) {
        const target = focusedBefore?.isConnected && focusedBefore !== doc.body ? focusedBefore : o.toggle ?? o.anchor;
        (target as HTMLElement).focus();
      }
      o.onClose();
    },
  };
  current = popover;

  el.addEventListener('keydown', (event) => {
    event.stopPropagation();            // typing must not reach Obsidian's hotkeys
    if (event.key !== 'Escape' || event.isComposing) return;
    event.preventDefault();
    popover.close(true);
  });
  el.addEventListener('focusout', onFocusOut);
  doc.addEventListener('pointerdown', onPointerDown, true);
  doc.addEventListener('scroll', onScroll, true);
  win.addEventListener('resize', place);
  place();
  return popover;
}

/** Puts a box below its anchor, or above it if there is more space. */
export function placeNear(el: HTMLElement, anchor: HTMLElement, wantedWidth: number, wantedHeight: number): void {
  const rect = anchor.getBoundingClientRect();
  const { clientWidth, clientHeight } = anchor.ownerDocument.documentElement;
  const width = Math.min(wantedWidth, clientWidth - 2 * MARGIN);
  // In line with the glass of the panel, if the panel is wide enough.
  const panel = anchor.closest('.view-content')?.getBoundingClientRect();
  const [start, end] = panel && panel.width >= width + 2 * MARGIN ? [panel.left, panel.right] : [0, clientWidth];
  const above = rect.top - MARGIN - GAP;
  const below = clientHeight - rect.bottom - MARGIN - GAP;
  const up = below < wantedHeight && above > below;
  el.setCssStyles({
    width: `${width}px`,
    left: `${Math.max(start + MARGIN, Math.min(rect.left, end - width - MARGIN))}px`,
    maxHeight: `${Math.min(wantedHeight, Math.max(up ? above : below, MIN_HEIGHT))}px`,
    top: up ? 'auto' : `${rect.bottom + GAP}px`,
    bottom: up ? `${clientHeight - rect.top + GAP}px` : 'auto',
  });
}

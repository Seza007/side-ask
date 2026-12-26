import type * as C from '../contracts';
import { findAnchor, FORMULA, makeAnchor, restoreFormulas } from '../core/anchor';
import { openPopover } from './popover';
import type { Popover } from './popover';

const ELEMENT = 1;                      // Node.ELEMENT_NODE and TEXT_NODE, which belong to a window
const TEXT = 3;
const INLINE = new Set(['a', 'abbr', 'b', 'cite', 'code', 'del', 'em', 'i', 'ins', 'kbd', 'mark', 'q', 's', 'small', 'span', 'strong', 'sub', 'sup', 'u', 'var']);
const MARK = 'side-ask-mark';

/** One text node, or one formula, which counts as a single character. */
interface Piece { node: Text | HTMLElement; from: number; to: number }

/** The readable text of a rendered answer. Citation badges, buttons and drawings are not part of it. */
function read(root: HTMLElement): { text: string; pieces: Piece[] } {
  const pieces: Piece[] = [];
  let text = '';
  const add = (node: Text | HTMLElement, content: string): void => {
    pieces.push({ node, from: text.length, to: text.length + content.length });
    text += content;
  };
  const walk = (parent: HTMLElement): void => {
    for (const node of Array.from(parent.childNodes)) {
      if (node.nodeType === TEXT) add(node as Text, (node as Text).data);
      if (node.nodeType !== ELEMENT) continue;
      const el = node as HTMLElement;
      if (el.matches('.math')) add(el, FORMULA);
      else if (!el.matches('button, svg, style, .side-ask-diagram')) walk(el);
      if (!INLINE.has(el.localName)) text += '\n';     // the words of two blocks must not run together
    }
  };
  walk(root);
  return { text, pieces };
}

const isFormula = ({ node }: Piece): boolean => node.nodeType === ELEMENT;

/** The part of `range` that is text of the answer. `source` is the Markdown of the answer. */
export function passageIn(root: HTMLElement, range: Range, source: string): Pick<C.Annotation, keyof C.TextAnchor | 'markdown'> | null {
  const { text, pieces } = read(root);
  let from = -1;
  let to = -1;
  for (const piece of pieces) {
    const { node } = piece;
    if (!range.intersectsNode(node)) continue;
    const start = node === range.startContainer ? piece.from + range.startOffset : piece.from;
    const end = node === range.endContainer ? piece.from + range.endOffset : piece.to;
    if (end <= start) continue;
    if (from < 0) from = start;
    to = end;
  }
  const anchor = from < 0 ? null : makeAnchor(text, from, to);
  if (!anchor?.text.includes(FORMULA)) return anchor;
  const formulas = pieces.filter(isFormula);
  const before = formulas.filter((piece) => piece.to <= from).length;
  return { ...anchor, markdown: restoreFormulas(anchor.text, before, formulas.length, source) };
}

/** Draws the highlights of an answer, instead of those it shows now. */
export function drawMarks(root: HTMLElement, annotations: readonly C.Annotation[]): void {
  const { activeElement } = root.ownerDocument;
  const focused = activeElement && root.contains(activeElement) ? activeElement.closest<HTMLElement>(`.${MARK}`)?.dataset.mark : undefined;
  for (const mark of Array.from(root.querySelectorAll<HTMLElement>(`.${MARK}`))) {
    if (mark.matches('.math')) {
      mark.removeClasses([MARK, 'has-note']);
      for (const name of ['data-mark', 'tabindex', 'role', 'aria-label', 'aria-haspopup']) mark.removeAttribute(name);
    } else mark.replaceWith(...Array.from(mark.childNodes));
  }
  root.normalize();
  for (const annotation of annotations) {
    const { text, pieces } = read(root);               // again each time: a highlight can lie in another one
    const place = findAnchor(text, annotation);
    if (!place) continue;
    let first = true;
    for (const { node, from, to } of pieces) {
      const start = Math.max(place.from, from);
      const end = Math.min(place.to, to);
      if (end <= start) continue;
      const mark = node.nodeType === TEXT ? wrap(node as Text, start - from, end - from) : node as HTMLElement;
      if (!mark) continue;
      mark.addClass(MARK);
      mark.toggleClass('has-note', !!annotation.note);
      mark.dataset.mark = annotation.id;
      if (!first) continue;
      first = false;                                   // the keyboard stops once at each highlight
      mark.setAttribute('role', 'button');
      mark.setAttribute('aria-haspopup', 'dialog');
      mark.tabIndex = 0;
      mark.setAttribute('aria-label', `Highlight: ${excerpt(annotation.text)}${annotation.note ? `. Note: ${annotation.note}` : ''}`);
    }
  }
  if (focused) markOf(root, focused)?.focus({ preventScroll: true });
}

/** Marks a passage in rendered text, only for the eye. False if it is not there. */
export function emphasize(root: HTMLElement, passage: string, cls: string): boolean {
  const { text, pieces } = read(root);
  const anchor = makeAnchor(passage, 0, passage.length);
  const place = anchor && findAnchor(text, { ...anchor, prefix: '', suffix: '', start: 0 });
  if (!place) return false;
  for (const { node, from, to } of pieces) {
    const start = Math.max(place.from, from);
    const end = Math.min(place.to, to);
    if (end <= start) continue;
    (node.nodeType === TEXT ? wrap(node as Text, start - from, end - from) : node as HTMLElement)?.addClass(cls);
  }
  return true;
}

/** One line for people. A formula is only named, because its LaTeX is hard to read. */
export function excerpt(text: string): string {
  const line = text.replaceAll(FORMULA, '[formula]').replace(/\s+/g, ' ').trim();
  return line.length > 160 ? line.slice(0, 160).trimEnd() + '…' : line;
}

/** Puts a <span> around part of a text. Line breaks between two blocks have nothing to show. */
function wrap(node: Text, from: number, to: number): HTMLElement | null {
  const part = node.data.slice(from, to);
  if (!part.trim() && part.includes('\n')) return null;
  const middle = node.splitText(from);
  middle.splitText(to - from);
  const span = node.ownerDocument.createElement('span');
  middle.replaceWith(span);
  span.append(middle);
  return span;
}

export function markOf(root: HTMLElement, id: string): HTMLElement | null {
  return Array.from(root.querySelectorAll<HTMLElement>(`.${MARK}`)).find((mark) => mark.dataset.mark === id) ?? null;
}

/** The highlight at a click or a key press, unless that was meant for something else. */
export function markAt(event: Event): { id: string; el: HTMLElement } | null {
  const target = event.target as HTMLElement;
  const el = target.closest<HTMLElement>(`.${MARK}`);
  const id = el?.dataset.mark;
  const control = target.closest('a, button');
  return el && id && !(control && el.contains(control)) && !(control?.contains(el)) ? { id, el } : null;
}

// ------------------------------------------------------------------------------------------- note

const WIDTH = 280;
const MAX_HEIGHT = 260;

/** The note of a highlight. What was typed is kept, however the popover is closed. */
export function openNote(o: {
  anchor: HTMLElement;
  settings: C.PluginSettings;
  note: string;
  onSave(note: string): void;
  onAsk(note: string): void;
  onRemove(): void;
}): Popover {
  let removed = false;
  const popover = openPopover({
    anchor: o.anchor, settings: o.settings, cls: 'side-ask-note', label: 'Highlight', width: WIDTH, maxHeight: MAX_HEIGHT,
    onClose: () => {
      if (!removed) o.onSave(input.value.trim());
    },
  });
  const { el } = popover;
  const input = el.createEl('textarea', { cls: 'side-ask-note-input', placeholder: 'Write a note', attr: { rows: '3', 'aria-label': 'Note' } });
  input.value = o.note;
  input.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' || !(event.ctrlKey || event.metaKey)) return;
    event.preventDefault();
    popover.close(true);
  });
  el.createDiv({ cls: 'side-ask-note-hint', text: 'Models do not see this note.' });

  const actions = el.createDiv({ cls: 'side-ask-note-actions' });
  const ask = actions.createEl('button', { cls: 'side-ask-action', type: 'button', text: 'Ask about this' });
  ask.addEventListener('click', () => {
    popover.close(false);
    o.onAsk(input.value.trim());
  });
  const remove = actions.createEl('button', { cls: 'side-ask-action', type: 'button', text: 'Remove highlight' });
  remove.addEventListener('click', () => {
    removed = true;
    popover.close(false);
    o.onRemove();
  });
  popover.place();
  input.focus();
  input.setSelectionRange(input.value.length, input.value.length);
  return popover;
}

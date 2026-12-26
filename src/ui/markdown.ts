import { Component, MarkdownRenderer } from 'obsidian';
import { citationPlaceholderPattern } from '../contracts';
import type * as C from '../contracts';
import { splitBlocks } from '../core/blocks';
import { withoutFind } from '../core/find';
import { newNonce } from '../core/ids';
import { safeHref, sanitizeMarkdown } from '../core/sanitize';
import { lookOf, offerToDraw, placeDiagrams, takeOutDiagrams } from './diagram';
import type { DiagramHost, Prepared } from './diagram';
import { closePeekOf, peekOn } from './peek';

export interface RenderOptions extends DiagramHost { el: HTMLElement; parent: Component }

const TAIL_INTERVAL_MS = 120;
const SHOW_TEXT = 4;                    // NodeFilter.SHOW_TEXT, which belongs to a window

/**
 * Renders a finished answer. `markdown` is what extractCitations returned for `text`.
 * The previous content of `el` stays until the new content is ready, so nothing flickers.
 * To render again, first remove the returned component from `parent`.
 */
export async function renderFinal(o: RenderOptions & { text: string; citations: C.Citation[]; markdown: string; nonce: string; onCitation(c: C.Citation): void }): Promise<Component> {
  const previous = Array.from(o.el.childNodes);
  const nonce = newNonce();
  const { container, owner, ready } = renderHidden(o, nonce, await takeOutDiagrams(o.markdown, nonce), o.parent);
  try {
    await ready;
    placeCitations(container, o);
    if (o.redraw) offerToDraw(container, o.text, o.redraw, owner);
    owner.register(() => closePeekOf(container));
  } catch (e) {
    console.error('Side-Ask: could not render an answer', e);
    container.classList.add('side-ask-plain');
    container.textContent = o.text;
  }
  for (const node of previous) node.remove();
  container.classList.remove('side-ask-rendering');
  return owner;
}

/** `look` tells whether more text made a difference, and `diagrams` is what they looked like last. */
interface Block { source: string; look: string; diagrams: string[]; container: HTMLElement; owner: Component }

/**
 * Renders text while it streams in. Finished blocks are rendered once, only the last one again.
 * It adds itself to `parent`. After stop() its content stays in `el`; renderFinal replaces it.
 */
export class StreamRenderer extends Component {
  private readonly o: RenderOptions;
  private readonly nonce = newNonce();
  private blocks: Block[] = [];         // finished blocks, then the tail
  private text = '';
  private shown = '';
  private timer: number | null = null;
  private lastRender = 0;
  private busy = false;
  private stopped = false;

  constructor(o: RenderOptions) {
    super();
    this.o = o;
    o.parent.addChild(this);
  }

  update(fullText: string): void {
    this.text = withoutFind(fullText);
    this.schedule();
  }

  stop(): void {
    if (this.stopped) return;
    this.halt();
    this.o.parent.removeChild(this);    // unloads every block
  }

  override onunload(): void {
    this.halt();
  }

  private halt(): void {
    this.stopped = true;
    if (this.timer !== null) window.clearTimeout(this.timer);
    this.timer = null;
  }

  private schedule(): void {
    if (this.stopped || this.busy || this.timer !== null || this.text === this.shown) return;
    const wait = Math.max(0, this.lastRender + TAIL_INTERVAL_MS - Date.now());
    // Of the main window: the panel can move to another one, and a pop-out's timers stop with it.
    this.timer = window.setTimeout(() => {
      this.timer = null;
      void this.render();
    }, wait);
  }

  /** One pass at a time: a slow render delays the next one instead of being thrown away. */
  private async render(): Promise<void> {
    this.busy = true;
    this.lastRender = Date.now();
    const text = this.text;
    const { done, tail } = splitBlocks(text);
    const sources = tail ? [...done, tail] : done;
    try {
      for (let n = 0; n < Math.max(sources.length, this.blocks.length) && !this.stopped; n++) {
        const old = this.blocks[n];
        const source = sources[n];
        if (old && old.source === source) continue;
        if (source !== undefined) {
          const diagrams = old?.diagrams ?? [];
          const prepared = await takeOutDiagrams(source, this.nonce, diagrams);
          if (this.stopped) return;
          const look = lookOf(prepared);
          if (old?.look === look) {
            old.source = source;
            continue;
          }
          const { container, owner, ready } = renderHidden(this.o, this.nonce, prepared, this);
          await ready.catch((e: unknown) => {
            console.error('Side-Ask: could not render part of an answer', e);
            container.textContent = source;
          });
          if (this.stopped) {
            container.remove();
            return;
          }
          if (old) old.container.replaceWith(container);
          container.classList.remove('side-ask-rendering');
          this.blocks[n] = { source, look, diagrams, container, owner };
        } else {
          old?.container.remove();
        }
        if (old) this.removeChild(old.owner);
      }
      this.blocks.length = Math.min(this.blocks.length, sources.length);
      this.shown = text;
    } finally {
      this.busy = false;
    }
    this.schedule();
  }
}

/** Renders into a hidden element at the end of `el`, attached because diagrams measure themselves. */
function renderHidden(o: RenderOptions, nonce: string, prepared: Prepared, parent: Component): { container: HTMLElement; owner: Component; ready: Promise<void> } {
  const container = o.el.createDiv({ cls: 'side-ask-markdown markdown-rendered side-ask-rendering' });
  const owner = parent.addChild(new Component());
  const onClick = (event: MouseEvent): void => followLink(event, o);
  // Mermaid and plugins may add links after render() resolves, so clicks are checked as well.
  container.addEventListener('click', onClick, true);
  container.addEventListener('auxclick', onClick, true);
  const ready = MarkdownRenderer.render(o.app, sanitizeMarkdown(prepared.markdown), container, o.sourcePath, owner)
    .then(() => placeDiagrams(container, prepared, nonce, o, owner))
    .then(() => removeUnsafe(container));
  return { container, owner, ready };
}

/** Renders a passage of a note for the card of a citation, or a short answer without citations. */
export async function renderPassage(o: Omit<RenderOptions, 'el' | 'parent' | 'sourcePath'>, markdown: string, el: HTMLElement, sourcePath: string, parent: Component): Promise<void> {
  const nonce = newNonce();
  const { redraw: _, ...plain } = o;
  const { container, ready } = renderHidden({ ...plain, el, sourcePath, parent }, nonce, await takeOutDiagrams(markdown, nonce), parent);
  await ready;
  container.classList.remove('side-ask-rendering');
}

/** Second layer behind sanitizeMarkdown, on what Obsidian made of the text. */
function removeUnsafe(container: HTMLElement): void {
  for (const el of Array.from(container.querySelectorAll('img, iframe, object, embed, video, audio, form'))) el.remove();
  for (const link of Array.from(container.querySelectorAll('a'))) {
    if (isSafeLink(link)) continue;
    for (const name of ['href', 'xlink:href', 'data-href', 'target']) link.removeAttribute(name);
    link.classList.remove('internal-link', 'external-link');
  }
}

function isSafeLink(link: Element): boolean {
  const internal = link.classList.contains('internal-link');
  return ['href', 'xlink:href', 'data-href'].every((name) => {
    const target = link.getAttribute(name);
    if (target === null || safeHref(target) !== null) return true;
    return internal && isNotePath(target);
  });
}

/** A wikilink target: no scheme, in any spelling. File names cannot contain a colon. */
function isNotePath(target: string): boolean {
  let path = target;
  try {
    path = decodeURIComponent(target);
  } catch {
    // Not percent-encoded; `target` is the literal name.
  }
  return !path.includes(':') && !path.startsWith('//');
}

/** Obsidian follows wikilinks only inside its own views. */
function followLink(event: MouseEvent, o: RenderOptions): void {
  const link = (event.target as Element).closest('a');
  if (!link) return;
  const safe = isSafeLink(link);
  const internal = link.classList.contains('internal-link');
  if (safe && !internal) return;
  if ((event.target as Element).closest('.side-ask-cite')) return;
  event.preventDefault();
  event.stopPropagation();
  const target = link.getAttribute('data-href') ?? link.getAttribute('href');
  if (safe && target && event.button < 2) {
    void o.app.workspace.openLinkText(target, o.sourcePath, event.button === 1 || event.ctrlKey || event.metaKey);
  }
}

// -------------------------------------------------------------------------------------- citations

/** Splits text at placeholders: strings are text, numbers are citation indexes. */
export function splitAtCitations(text: string, nonce: string): (string | number)[] {
  const parts: (string | number)[] = [];
  let last = 0;
  for (const match of text.matchAll(citationPlaceholderPattern(nonce))) {
    if (match.index > last) parts.push(text.slice(last, match.index));
    parts.push(Number(match[1]));
    last = match.index + match[0].length;
  }
  if (last < text.length) parts.push(text.slice(last));
  return parts;
}

export function citationLabel({ startLine, endLine }: C.SourceRange): string {
  return startLine === endLine ? `L${startLine}` : `L${startLine}–${endLine}`;
}

/** What a badge says: lines of the note, or the number of a source. */
function badgeLabel({ range, source }: Pick<C.Citation, 'range' | 'source'>): string {
  return source ? `S${source.n}` : citationLabel(range);
}

function badgeName({ range, source, status }: C.Citation): string {
  if (source) return status === 'unverified' ? `Not found in source ${source.n}` : `Source ${source.n}: ${source.name}${source.place ? `, ${source.place}` : ''}`;
  const lines = range.startLine === range.endLine ? `line ${range.startLine}` : `lines ${range.startLine} to ${range.endLine}`;
  return status === 'unverified' ? `Not found in the note: ${lines}` : `Go to ${lines} of the note`;
}

function placeCitations(container: HTMLElement, o: RenderOptions & { citations: C.Citation[]; nonce: string; onCitation(c: C.Citation): void }): void {
  const doc = container.ownerDocument;
  const walker = doc.createTreeWalker(container, SHOW_TEXT);
  const texts: Text[] = [];
  while (walker.nextNode()) texts.push(walker.currentNode as Text);
  for (const text of texts) {
    const parts = splitAtCitations(text.data, o.nonce);
    if (!parts.some((part) => typeof part === 'number')) continue;
    text.replaceWith(...parts.map((part) => {
      if (typeof part === 'string') return part;
      const citation = o.citations[part];
      return citation ? citationBadge(doc, citation, o) : '';
    }));
  }
}

function citationBadge(doc: Document, citation: C.Citation, o: RenderOptions & { onCitation(c: C.Citation): void }): HTMLElement {
  const button = doc.createElement('button');
  button.type = 'button';
  button.className = 'side-ask-cite';
  button.dataset.status = citation.status;
  button.textContent = badgeLabel(citation);
  button.setAttribute('aria-label', badgeName(citation));
  peekOn(button, citation, {
    app: o.app, settings: o.settings, label: badgeLabel, open: o.onCitation,
    render: (markdown, el, sourcePath, parent) => renderPassage(o, markdown, el, sourcePath, parent),
  });
  button.addEventListener('click', (event) => {
    event.preventDefault();             // the badge may sit inside a link
    event.stopPropagation();
    o.onCitation(citation);
  });
  return button;
}

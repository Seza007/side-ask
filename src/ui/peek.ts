import { Component, TFile } from 'obsidian';
import type { App } from 'obsidian';
import type * as C from '../contracts';
import { hashText } from '../core/ids';
import { locate } from '../core/locate';
import { headingsAt, peekMarkdown } from '../core/peek';
import { emphasize } from './annotations';
import { iconButton } from './controls';
import { placeNear } from './popover';
import { dress } from './surface';

export interface PeekOptions {
  app: App;
  settings: () => Pick<C.PluginSettings, 'glass'>;
  label(citation: Pick<C.Citation, 'range' | 'source'>): string;
  /** Renders Markdown from a note, as harmless as an answer. */
  render(markdown: string, el: HTMLElement, sourcePath: string, parent: Component): Promise<void>;
  open(citation: C.Citation): void;
}

const OPEN_MS = 220;
const NEXT_MS = 60;                     // from one badge to the next, the reader need not wait again
const CLOSE_MS = 180;                   // enough to move the pointer onto the card
const WIDTH = 420;
const MAX_HEIGHT = 320;

let current: { badge: HTMLElement; close(): void } | null = null;
let closedAt = 0;

/** Closes the card of a citation inside `el`, which is about to go. */
export function closePeekOf(el: HTMLElement): void {
  if (current && el.contains(current.badge)) current.close();
}

/** Shows the passage of a citation in a card while the pointer or the keyboard is on its badge. */
export function peekOn(badge: HTMLElement, citation: C.Citation, o: PeekOptions): void {
  let timer: number | null = null;
  const stop = (): void => {
    if (timer !== null) window.clearTimeout(timer);
    timer = null;
  };
  const openIn = (ms: number): void => {
    stop();
    timer = window.setTimeout(() => {
      timer = null;
      if (badge.isConnected && current?.badge !== badge) open(badge, citation, o);
    }, ms);
  };
  badge.addEventListener('pointerenter', (event) => {
    if (event.pointerType !== 'touch') openIn(current || Date.now() - closedAt < 400 ? NEXT_MS : OPEN_MS);
  });
  badge.addEventListener('pointerleave', stop);
  badge.addEventListener('focus', () => {
    if (badge.matches(':focus-visible')) openIn(0);
  });
  badge.addEventListener('click', () => {
    stop();
    closePeekOf(badge);
  });
}

function open(badge: HTMLElement, citation: C.Citation, o: PeekOptions): void {
  current?.close();
  const doc = badge.ownerDocument;
  const win = doc.defaultView ?? window;
  const owner = new Component();
  owner.load();
  const card = (badge.closest('.modal-container') ?? doc.body).createDiv({ cls: 'side-ask-popover side-ask-peek is-loading', attr: { role: 'tooltip' } });
  dress(card, o.settings());

  let timer: number | null = null;
  let closed = false;
  const keep = (): void => {
    if (timer !== null) window.clearTimeout(timer);
    timer = null;
  };
  const leave = (): void => {
    keep();
    timer = window.setTimeout(close, CLOSE_MS);
  };
  const close = (): void => {
    if (closed) return;
    closed = true;
    keep();
    if (current === peek) current = null;
    closedAt = Date.now();
    for (const el of [badge, card]) {
      el.removeEventListener('pointerenter', keep);
      el.removeEventListener('pointerleave', leave);
    }
    badge.removeEventListener('blur', close);
    doc.removeEventListener('scroll', onScroll, true);
    doc.removeEventListener('keydown', onKey, true);
    doc.removeEventListener('pointerdown', onPress, true);
    win.removeEventListener('resize', close);
    owner.unload();
    card.remove();
  };
  const onScroll = (event: Event): void => {
    if (!card.contains(event.target as Node)) close();
  };
  const onPress = (event: Event): void => {
    if (!card.contains(event.target as Node)) close();
  };
  const onKey = (event: KeyboardEvent): void => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    close();
  };
  for (const el of [badge, card]) {
    el.addEventListener('pointerenter', keep);
    el.addEventListener('pointerleave', leave);
  }
  badge.addEventListener('blur', close);
  doc.addEventListener('scroll', onScroll, true);
  doc.addEventListener('keydown', onKey, true);
  doc.addEventListener('pointerdown', onPress, true);
  win.addEventListener('resize', close);
  const peek = current = { badge, close };

  fill(card, citation, o, owner, close).catch((e: unknown) => {
    console.error('Side-Ask: could not show a passage', e);
    if (!closed) close();
  }).finally(() => {
    if (closed) return;
    if (!badge.isConnected) {
      close();
      return;
    }
    // Shown only now, with its real height, so that it does not jump.
    placeNear(card, badge, WIDTH, MAX_HEIGHT);
    card.removeClass('is-loading');
  });
}

async function fill(card: HTMLElement, citation: C.Citation, o: PeekOptions, owner: Component, close: () => void): Promise<void> {
  if (citation.source) {
    await fillSource(card, citation, citation.source, o, owner, close);
    return;
  }
  const { docPath, status, quote } = citation;
  const passage = await passageOf(citation, o.app);

  const header = card.createDiv({ cls: 'side-ask-peek-header' });
  header.createSpan({ cls: 'side-ask-peek-lines', text: o.label(passage) });
  const place = header.createDiv({ cls: 'side-ask-peek-place' });
  const name = docPath.split('/').at(-1)!.replace(/\.md$/i, '');
  place.createSpan({ cls: 'side-ask-peek-note', text: name });
  const heading = passage.headings.at(-1);
  // The first heading often only repeats the name of the note.
  if (heading && heading !== name) place.createSpan({ cls: 'side-ask-peek-heading', text: heading });
  if (status !== 'unverified') {
    iconButton(header, 'arrow-up-right', 'Open in the note').addEventListener('click', () => {
      close();
      o.open(citation);
    });
  }

  if (status === 'unverified') {
    card.addClass('is-unverified');
    card.createDiv({ cls: 'side-ask-peek-status', text: quote ? 'The note does not say this. The model may have made it up.' : 'The note has no such lines.' });
    if (quote) card.createDiv({ cls: 'side-ask-peek-body side-ask-peek-claim', text: `“${quote.trim()}”` });
    return;
  }
  const body = card.createDiv({ cls: 'side-ask-peek-body' });
  await o.render(passage.markdown, body, docPath, owner);
  const isMarked = !quote || markQuote(body, quote);
  const hint = passage.isOld ? 'The note has changed since this answer.' : !isMarked ? 'The answer does not quote this word for word.' : null;
  if (hint) card.createDiv({ cls: 'side-ask-peek-status', text: hint });
}

/** True if the quote is there, or if nobody can tell. */
function markQuote(body: HTMLElement, quote: string): boolean {
  // Without the marks of Markdown, which the reader does not see either.
  const plain = quote.replace(/[*_`~]|^\s*(?:[-+*>]|\d+[.)])\s/gm, '');
  // Text with formulas cannot be compared with how it looks, so nothing is claimed about it.
  return emphasize(body, quote, 'side-ask-peek-quote') || emphasize(body, plain, 'side-ask-peek-quote') || quote.includes('$');
}

/** The passage of a source, as the source was when the question was asked. */
async function fillSource(card: HTMLElement, citation: C.Citation, source: NonNullable<C.Citation['source']>, o: PeekOptions, owner: Component, close: () => void): Promise<void> {
  const { status, quote, anchorText } = citation;
  const { name, place, kind, ref } = source;
  const header = card.createDiv({ cls: 'side-ask-peek-header' });
  header.createSpan({ cls: 'side-ask-peek-lines', text: o.label(citation) });
  const where = header.createDiv({ cls: 'side-ask-peek-place' });
  where.createSpan({ cls: 'side-ask-peek-note', text: name || 'Unknown source' });
  if (place) where.createSpan({ cls: 'side-ask-peek-heading', text: place });
  if (kind !== 'file' && ref) {
    iconButton(header, 'arrow-up-right', kind === 'link' ? 'Open the page in the browser' : 'Open this file').addEventListener('click', () => {
      close();
      o.open(citation);
    });
  }
  if (status === 'unverified') {
    card.addClass('is-unverified');
    card.createDiv({ cls: 'side-ask-peek-status', text: !name ? 'There is no source with this number.' : 'The source does not say this word for word. The model may have made it up.' });
    if (quote) card.createDiv({ cls: 'side-ask-peek-body side-ask-peek-claim', text: `“${quote.trim()}”` });
  } else if (anchorText) {
    const body = card.createDiv({ cls: 'side-ask-peek-body' });
    await o.render(peekMarkdown(anchorText, { startLine: 1, endLine: Infinity }), body, citation.docPath, owner);
    if (quote) markQuote(body, quote);
  } else {
    card.createDiv({ cls: 'side-ask-peek-status', text: 'The answer names this source without quoting it.' });
  }
}

interface Passage { markdown: string; range: C.SourceRange; headings: string[]; isOld?: boolean }

/** The passage as the note has it now, or as it was when the question was asked. */
async function passageOf({ docPath, docHash, range, anchorText, status }: C.Citation, app: App): Promise<Passage> {
  const then: Passage = { markdown: peekMarkdown(anchorText, { startLine: 1, endLine: Infinity }), range, headings: [] };
  const file = app.vault.getAbstractFileByPath(docPath);
  if (status === 'unverified' || !(file instanceof TFile) || file.extension !== 'md') return then;
  const note = (await app.vault.cachedRead(file)).replace(/\r\n?/g, '\n');
  const now = hashText(note) === docHash || linesOf(note, range) === anchorText.trim() ? range : locate(anchorText, range, note)?.range;
  if (!now) return { ...then, isOld: true };
  const headings = (app.metadataCache.getFileCache(file)?.headings ?? []).map(({ heading, level, position }) => ({ text: heading, level, line: position.start.line + 1 }));
  return { markdown: peekMarkdown(note, now), range: now, headings: headingsAt(headings, now.startLine) };
}

function linesOf(note: string, { startLine, endLine }: C.SourceRange): string {
  return note.split('\n').slice(startLine - 1, endLine).join('\n').trim();
}

import { Component, MarkdownRenderer, Modal, Notice } from 'obsidian';
import type { App } from 'obsidian';
import type * as C from '../contracts';
import { diagramIn, diagramName, drawingRequest, fenced, fences, isTextDrawing, whatIsThere } from '../core/diagram';
import type { Fence } from '../core/diagram';
import { drawable } from '../obsidian/mermaid';
import type { Drawable } from '../obsidian/mermaid';
import { iconButton } from './controls';
import { copyPicture } from './diagram-picture';
import { dress } from './surface';

/** A diagram of an answer. `result` is null as long as there is nothing to show yet. */
interface Drawing { fence: Fence; result: Drawable | null }

/** An answer whose diagrams are taken out, with a mark in place of each. */
export interface Prepared { markdown: string; drawings: Drawing[] }

export interface DiagramHost {
  app: App;
  sourcePath: string;
  settings: () => Pick<C.PluginSettings, 'glass'>;
  /** Asks a model to draw a block of the answer again. Without it there is no button for that. */
  redraw?: Redraw;
}
export type Redraw = (block: Fence, problem: string | undefined, signal: AbortSignal) => Promise<void>;

const mark = (nonce: string, n: number): string => `SIDEASKDRAWING${nonce}N${n}END`;

/**
 * Takes the diagrams out of an answer, so that each can be drawn by itself. While the answer is written,
 * `shown` holds what each of them looked like last: half a line more must not make it disappear.
 */
export async function takeOutDiagrams(md: string, nonce: string, shown?: string[]): Promise<Prepared> {
  const found = fences(md).filter(({ info }) => info === 'mermaid');
  const drawings = await Promise.all(found.map(async (fence, n): Promise<Drawing> => {
    const source = shown && !fence.closed ? whatIsThere(fence.body) : fence.body;
    // The first line only says which type it is.
    const isEmpty = source.split('\n').filter((line) => line.trim()).length < 2;
    let result = isEmpty && shown ? null : await drawable(source).catch((e: unknown): Drawable => ({ problem: e instanceof Error ? e.message : String(e) }));
    if (shown && result?.source !== undefined) shown[n] = result.source;
    else if (shown && !fence.closed) result = shown[n] === undefined ? null : { source: shown[n] };
    return { fence, result };
  }));
  let markdown = md;
  for (let n = drawings.length - 1; n >= 0; n--) {
    const { from, to, prefix } = drawings[n]!.fence;
    markdown = markdown.slice(0, from) + fenced(mark(nonce, n), prefix, 'text') + markdown.slice(to);
  }
  return { markdown, drawings };
}

/** What a prepared text looks like. Two that are the same need not be rendered twice. */
export function lookOf({ markdown, drawings }: Prepared): string {
  return JSON.stringify([markdown, drawings.map(({ result }) => result)]);
}

/** Draws the diagrams where their marks are. Resolves when all of them are there. */
export async function placeDiagrams(container: HTMLElement, { drawings }: Prepared, nonce: string, host: DiagramHost, owner: Component): Promise<void> {
  if (drawings.length > 0) {
    const blocks = Array.from(container.querySelectorAll('pre'));
    await Promise.all(drawings.map(async (drawing, n) => {
      const block = blocks.find((pre) => pre.textContent?.includes(mark(nonce, n)));
      if (!block) return;
      const frame = container.ownerDocument.createElement('div');
      block.replaceWith(frame);
      await showDiagram(frame, drawing, host, owner);
    }));
  }
}

async function showDiagram(frame: HTMLElement, { fence, result }: Drawing, host: DiagramHost, owner: Component): Promise<void> {
  const name = diagramName(fence.body);
  frame.addClass('side-ask-diagram');
  frame.setAttrs({ role: 'group', 'aria-label': name });
  const bar = frame.createDiv({ cls: 'side-ask-diagram-bar' });
  bar.createSpan({ cls: 'side-ask-diagram-name', text: name });
  if (!result) {
    frame.addClass('is-pending');
    frame.createDiv({ cls: 'side-ask-diagram-wait', text: 'Drawing…' });
    return;
  }

  let { source, problem } = result;
  if (source !== undefined) {
    const drawing = frame.createDiv({ cls: 'side-ask-diagram-drawing' });
    if (await draw(drawing, source, host, owner)) {
      const svg = (): SVGSVGElement | null => drawing.querySelector('svg');
      iconButton(bar, 'maximize-2', 'Enlarge').addEventListener('click', () => new DiagramModal(host, name, source!).open());
      const picture = iconButton(bar, 'image', 'Copy as a picture');
      picture.addEventListener('click', () => {
        const el = svg();
        if (el) report(copyPicture(el), 'Picture copied', 'Could not copy the picture');
      });
      copyButton(bar, 'Copy the source', fenced(source));
      return;
    }
    drawing.remove();
    problem = 'Obsidian could not draw it.';
  }

  frame.addClass('is-broken');
  copyButton(bar, 'Copy the source', fenced(fence.body));
  frame.createDiv({ cls: 'side-ask-diagram-problem', text: 'This diagram has a mistake in it and cannot be drawn.' });
  if (host.redraw) redrawButton(frame, 'Repair', fence, problem, host.redraw, owner);
  const details = frame.createEl('details');
  details.createEl('summary', { text: 'Source' });
  details.createEl('pre', { text: `${fence.body}\n\n${problem ?? ''}`.trim() });
}

/** How long to wait for a drawing. Obsidian may add it after render() is done. */
const DRAW_MS = 4000;

/** Draws a diagram with Obsidian's own renderer. False if it did not get one. */
async function draw(el: HTMLElement, source: string, host: Pick<DiagramHost, 'app' | 'sourcePath'>, owner: Component): Promise<boolean> {
  await MarkdownRenderer.render(host.app, fenced(source), el, host.sourcePath, owner);
  const find = (): Element | null => el.querySelector('.mermaid svg, .pele-error');
  if (!find()) {
    await new Promise<void>((resolve) => {
      const done = (): void => {
        observer.disconnect();
        window.clearTimeout(timer);
        resolve();
      };
      const observer = new MutationObserver(() => {
        if (find()) done();
      });
      const timer = window.setTimeout(done, DRAW_MS);
      observer.observe(el, { childList: true, subtree: true });
    });
  }
  // Second layer behind disarmDiagram.
  for (const picture of Array.from(el.querySelectorAll('svg image, svg foreignObject img'))) picture.remove();
  return el.querySelector('.mermaid svg') !== null && el.querySelector('.pele-error') === null;
}

/** Offers to turn drawings that are made of letters and lines into real ones. */
export function offerToDraw(container: HTMLElement, md: string, redraw: Redraw, owner: Component): void {
  const drawings = fences(md).filter(isTextDrawing);
  if (drawings.length === 0) return;
  const plain = (text: string): string => text.replace(/\s+/g, ' ').trim();
  for (const pre of Array.from(container.querySelectorAll('pre'))) {
    const text = plain(pre.querySelector('code')?.textContent ?? pre.textContent ?? '');
    const fence = drawings.find(({ body }) => plain(body) === text);
    if (!fence) continue;
    const frame = container.ownerDocument.createElement('div');
    frame.className = 'side-ask-text-drawing';
    pre.replaceWith(frame);
    frame.append(pre);
    redrawButton(frame, 'Draw as a diagram', fence, undefined, redraw, owner);
  }
}

function redrawButton(parent: HTMLElement, label: string, fence: Fence, problem: string | undefined, redraw: Redraw, owner: Component): void {
  const button = parent.createEl('button', { cls: 'side-ask-action side-ask-redraw', type: 'button', text: label });
  let running: AbortController | null = null;
  owner.register(() => running?.abort());
  button.addEventListener('click', () => {
    if (running) {
      running.abort();
      return;
    }
    const mine = running = new AbortController();
    button.setText('Drawing… Stop');
    button.addClass('is-busy');
    redraw(fence, problem, mine.signal).catch((e: unknown) => {
      if (!mine.signal.aborted) new Notice(e instanceof Error ? e.message : 'The diagram could not be drawn');
    }).finally(() => {
      running = null;
      button.setText(label);
      button.removeClass('is-busy');
    });
  });
}

function copyButton(bar: HTMLElement, label: string, text: string): void {
  const button = iconButton(bar, 'copy', label);
  button.addEventListener('click', () => report((button.ownerDocument.defaultView ?? window).navigator.clipboard.writeText(text), 'Source copied', 'Could not copy the source'));
}

function report(work: Promise<unknown>, done: string, failed: string): void {
  work.then(() => new Notice(done), (e: unknown) => {
    console.error(`Side-Ask: ${failed}`, e);
    new Notice(failed);
  });
}

const MAX_SCALE = 2.2;

/** The diagram as large as the window allows. It is drawn again, because a wide space gives it another layout. */
class DiagramModal extends Modal {
  constructor(private readonly host: DiagramHost, private readonly name: string, private readonly source: string) {
    super(host.app);
  }

  override onOpen(): void {
    dress(this.modalEl, this.host.settings());
    this.modalEl.addClass('side-ask-diagram-modal');
    this.setTitle(this.name);
    const owner = this.owner = new Component();
    owner.load();
    const drawing = this.contentEl.createDiv({ cls: 'side-ask-diagram-drawing' });
    draw(drawing, this.source, this.host, owner).then(() => {
      // A small one is not blown up to the size of the window.
      const size = drawing.querySelector('svg')?.viewBox.baseVal;
      if (size?.width) drawing.setCssStyles({ maxWidth: `${size.width * MAX_SCALE + 40}px`, maxHeight: `${size.height * MAX_SCALE + 40}px` });
    }).catch((e: unknown) => console.error('Side-Ask: could not enlarge a diagram', e));
  }

  private owner: Component | null = null;

  override onClose(): void {
    this.owner?.unload();
    this.contentEl.empty();
  }
}

/** Has a model draw something. A second try is given what was wrong with the first. */
export async function askForDiagram(ask: (request: { system: string; user: string }) => Promise<string>, block: Fence, around: string, problem: string | undefined): Promise<string> {
  let drawing = block.body;
  let mistake = problem;
  for (let attempt = 0; attempt < 2; attempt++) {
    const source = diagramIn(await ask(drawingRequest(drawing, around, mistake)));
    if (source === null) break;
    const result = await drawable(source);
    if (result.source !== undefined) return result.source;
    drawing = source;
    mistake = result.problem;
  }
  throw new Error('The model did not return a diagram that can be drawn. Try again, or choose another model.');
}

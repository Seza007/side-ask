import { Component, Notice, setIcon } from 'obsidian';
import type { App } from 'obsidian';
import { describeModel, unusedNonce } from '../chat/controller';
import type * as C from '../contracts';
import { extractCitations } from '../core/citations';
import { newId } from '../core/ids';
import { jumpTo } from '../editor/jump';
import type { JumpTarget } from '../editor/jump';
import type { Fence } from '../core/diagram';
import { copyMarkdown, exportMarkdown, insertCallout } from '../obsidian/export';
import { PictureModal } from './attach';
import { drawMarks, excerpt, markAt, markOf, openNote, passageIn } from './annotations';
import { noticeWithButton } from './controls';
import { renderErrorCard } from './error-card';
import { citationLabel, renderFinal, StreamRenderer } from './markdown';
import type { Popover } from './popover';
import { offerOnSelection } from './selection-button';
import type { SelectionButton } from './selection-button';

const FLASH_MS = 1600;
const QUIET_MS = 2000;                  // streaming text itself shows progress; a pause does not
const NO_DOC: C.DocSnapshot = { path: '', title: '', kind: 'none', text: '', hash: '', headings: [] };

export interface MessageHost {
  readonly app: App;
  settings(): C.PluginSettings;
  docPath(): string;                    // of the thread; it changes when the note is renamed
  /** Asks the last question again, in other words if they are given. The user may still say no. */
  retry(edited?: string, onStart?: () => void): void;
  openSettings(): void;
  pickModel(): void;
  annotate(messageId: string, annotations: C.Annotation[]): void;
  /** Puts a passage of an answer next to the next question. `note` is a first wording of that question. */
  askAbout(messageId: string, passage: string, note?: string): void;
  goTo(messageId: string): void;
  /** Has a model draw a block of an answer as a diagram, which then takes its place. Rejects with a message for the user. */
  redraw(messageId: string, block: Fence, problem: string | undefined, signal: AbortSignal): Promise<void>;
  attachmentUrl(ref: C.AttachmentRef): string;
  openSource(source: C.SourceRef): void;
  /** Searches the web for what an answer proposed. Missing if nobody can. */
  find?(messageId: string): void;
  /** Has a model make slides, a document or a page of an answer. Missing if that is not available. */
  makeOf?(question: string, answer: string): void;
}

// ----------------------------------------------------------------------------------------- quotes

export function quoteLabel(quote: C.QuoteRef): string {
  if (quote.range) return citationLabel(quote.range);
  return quote.page === undefined ? 'Quote' : `p.${quote.page}`;
}

/** One line of the passage. CSS cuts it to the available width. */
export function quoteExcerpt(quote: C.QuoteRef): string {
  const text = quote.text.replace(/\s+/g, ' ').trim();
  return text.length > 160 ? text.slice(0, 160).trimEnd() + '…' : text;
}

export function noteName(docPath: string): string {
  return docPath.split('/').at(-1)!.replace(/\.md$/i, '');
}

async function jump(app: App, target: JumpTarget): Promise<void> {
  try {
    if (await jumpTo(app, target) === 'missing') new Notice('That passage has changed or been removed');
  } catch (e) {
    console.error('Side-Ask: could not open a passage', e);
    new Notice('Could not open that passage');
  }
}

// ----------------------------------------------------------------------------------- user message

export class UserMessage extends Component {
  readonly el: HTMLElement;
  private readonly host: MessageHost;
  private readonly bubble: HTMLElement;
  private readonly question: HTMLElement;
  private readonly actions: HTMLElement;
  private text = '';
  private canEdit = false;
  private input: HTMLTextAreaElement | null = null;                  // while the question is edited

  constructor(parent: HTMLElement, host: MessageHost, msg: C.ChatMessage) {
    super();
    this.host = host;
    this.el = parent.createDiv({ cls: 'side-ask-message side-ask-message-user' });
    this.bubble = this.el.createDiv({ cls: 'side-ask-bubble' });
    this.bubble.createSpan({ cls: 'side-ask-unseen', text: 'You asked' });
    for (const quote of msg.quotes ?? []) {
      const label = quoteLabel(quote);
      const passage = quoteExcerpt(quote);
      const elsewhere = quote.docPath !== host.docPath();
      const pill = this.pill(passage, label, `Go to ${label}${elsewhere ? ` in ${noteName(quote.docPath)}` : ''}: ${passage}`);
      pill.addEventListener('click', () => {
        const { docPath, docHash, range, text } = quote;
        void jump(host.app, { docPath, docHash, range, text, preferredWin: this.el.ownerDocument.defaultView ?? undefined });
      });
    }
    for (const { messageId, text } of msg.excerpts ?? []) {
      const passage = excerpt(text);
      this.pill(passage, 'Answer', `Go to the answer: ${passage}`).addEventListener('click', () => host.goTo(messageId));
    }
    this.showAttachments(msg.attachments ?? []);
    this.question = this.bubble.createDiv({ cls: 'side-ask-question' });
    if (msg.skills) {
      const names = msg.skills.map(({ name }) => name).join(', ');
      const skills = this.bubble.createDiv({ cls: 'side-ask-used-skills' });
      setIcon(skills.createSpan({ cls: 'side-ask-used-skills-icon', attr: { 'aria-hidden': 'true' } }), 'square-slash');
      skills.createSpan({ text: names, attr: { 'aria-label': `Skills: ${names}` } });
    }
    this.actions = this.el.createDiv({ cls: 'side-ask-actions' });
  }

  /** `text` is the question as it is asked now, which differs from the stored one while an edited one runs. */
  show(text: string, canEdit: boolean): void {
    if (this.input && !canEdit) this.stopEditing();
    if (this.text === text && this.canEdit === canEdit) return;
    this.text = text;
    this.canEdit = canEdit;
    if (this.input) return;
    this.question.setText(text);
    this.showActions();
  }

  private showAttachments(attachments: C.AttachmentRef[]): void {
    if (attachments.length === 0) return;
    const row = this.bubble.createDiv({ cls: 'side-ask-attachments' });
    const addName = (name: string, title = name): HTMLElement => {
      const el = row.createSpan({ cls: 'side-ask-attachment', attr: { 'aria-label': title } });
      setIcon(el.createSpan({ cls: 'side-ask-chip-icon', attr: { 'aria-hidden': 'true' } }), 'file-text');
      el.createSpan({ cls: 'side-ask-attachment-name', text: name });
      return el;
    };
    for (const ref of attachments) {
      const { name, kind } = ref;
      if (kind !== 'image') {
        addName(name);
        continue;
      }
      const button = row.createEl('button', { cls: 'side-ask-thumbnail', type: 'button', attr: { 'aria-label': `Show ${name}` } });
      const picture = button.createEl('img', { attr: { alt: name } });
      // Its place in the row is taken first, because a wrong path fails only later.
      picture.addEventListener('error', () => button.replaceWith(addName(name, `${name} is no longer there`)));
      picture.src = this.host.attachmentUrl(ref);
      button.addEventListener('click', () => new PictureModal(this.host.app, this.host.attachmentUrl(ref), name).open());
    }
  }

  private pill(passage: string, label: string, name: string): HTMLElement {
    const pill = this.bubble.createEl('button', { cls: 'side-ask-quote', type: 'button', attr: { 'aria-label': name } });
    pill.createSpan({ cls: 'side-ask-quote-text', text: passage });
    pill.createSpan({ cls: 'side-ask-quote-label', text: label });
    return pill;
  }

  private showActions(): void {
    this.actions.empty();
    this.actions.toggle(this.canEdit);
    if (!this.canEdit) return;
    const add = (text: string, run: () => void): HTMLElement => {
      const button = this.actions.createEl('button', { cls: 'side-ask-action', type: 'button', text });
      button.addEventListener('click', run);
      return button;
    };
    if (!this.input) {
      add('Edit', () => this.edit());
      return;
    }
    add('Cancel', () => this.stopEditing(true));
    add('Ask again', () => this.submit()).addClass('mod-primary');
  }

  private edit(): void {
    this.question.empty();
    this.el.addClass('is-editing');
    const input = this.input = this.question.createEl('textarea', { cls: 'side-ask-question-input', attr: { rows: '1', 'aria-label': 'Question' } });
    input.value = this.text;
    const fit = (): void => {
      input.setCssStyles({ height: 'auto' });
      input.setCssStyles({ height: `${input.scrollHeight}px` });
    };
    input.addEventListener('input', fit);
    input.addEventListener('keydown', (event) => {
      if (event.isComposing || event.keyCode === 229) return;        // Enter accepts an IME suggestion
      if (event.key === 'Escape') this.stopEditing(true);
      else if (event.key === 'Enter' && !event.shiftKey) this.submit();
      else return;
      event.preventDefault();
      event.stopPropagation();
    });
    this.showActions();
    fit();
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
  }

  private submit(): void {
    const text = this.input?.value.trim();
    if (!text) return;
    this.host.retry(text, () => this.stopEditing());
  }

  private stopEditing(focus = false): void {
    this.input = null;
    this.el.removeClass('is-editing');
    this.question.setText(this.text);
    this.showActions();
    if (focus) this.actions.querySelector('button')?.focus();
  }
}

// ------------------------------------------------------------------------------ assistant message

/** One answer: first live through showTurn, then finished through showFinal. */
export class AssistantMessage extends Component {
  readonly el: HTMLElement;
  private readonly host: MessageHost;
  private readonly author: HTMLElement;
  private readonly reasoning: HTMLDetailsElement;
  private readonly reasoningText: HTMLElement;
  private readonly body: HTMLElement;
  private readonly working: HTMLElement;
  private readonly workingText: HTMLElement;
  private readonly workingTime: HTMLElement;
  private readonly workingStatus: HTMLElement;
  private readonly footer: HTMLElement;
  private stream: StreamRenderer | null = null;
  private turn: C.ActiveTurn | null = null;
  private changedAt = 0;
  private timer: number | null = null;
  private msg: C.ChatMessage | null = null;                          // once it is finished
  private footerIsLast: boolean | null = null;
  private rendered = false;             // the text of the finished answer is in `body`
  private renderedText = '';            // or is about to be: a diagram in it can be drawn again
  private rendering: Promise<void> = Promise.resolve();
  private content: Component | null = null;                          // owns what is in `body`
  private unloaded = false;
  private marks = '';                   // the highlights that are drawn
  private canMark = false;
  private note: { id: string; popover: Popover } | null = null;

  constructor(parent: HTMLElement, host: MessageHost) {
    super();
    this.host = host;
    this.el = parent.createDiv({ cls: 'side-ask-message side-ask-message-assistant' });
    this.author = this.el.createDiv({ cls: 'side-ask-message-author' });
    this.reasoning = this.el.createEl('details', { cls: 'side-ask-reasoning' });
    this.reasoning.createEl('summary', { text: 'Reasoning' });
    this.reasoningText = this.reasoning.createDiv({ cls: 'side-ask-reasoning-text' });
    this.reasoning.hide();
    this.body = this.el.createDiv({ cls: 'side-ask-message-body' });
    offerOnSelection(this.body, (range) => this.selectionButtons(range));
    this.body.addEventListener('click', (event) => {
      const selection = this.body.ownerDocument.defaultView?.getSelection();
      if (!selection || selection.isCollapsed) this.openMark(event);
    });
    this.body.addEventListener('keydown', (event) => {
      if ((event.key === 'Enter' || event.key === ' ') && this.openMark(event)) event.preventDefault();
    });
    this.working = this.el.createDiv({ cls: 'side-ask-working' });
    this.working.createSpan({ cls: 'side-ask-live-dot', attr: { 'aria-hidden': 'true' } });
    this.workingText = this.working.createSpan({ attr: { role: 'status' } });
    this.workingTime = this.working.createSpan({ cls: 'side-ask-working-time', attr: { 'aria-hidden': 'true' } });
    this.workingStatus = this.working.createSpan({ cls: 'side-ask-working-status' });
    this.working.hide();
    this.footer = this.el.createDiv({ cls: 'side-ask-message-footer' });
  }

  override onunload(): void {
    this.unloaded = true;
    this.note?.popover.close(false);
    this.stopTimer();
    this.stream?.stop();
    this.stream = null;
  }

  showTurn(turn: C.ActiveTurn): void {
    if (this.msg) return;
    if (!this.turn) {
      const { label, subscription } = describeModel(this.host.settings(), turn.model);
      this.author.setText(label);
      this.workingText.setText(`${subscription?.label ?? 'The model'} is working…`);
      this.working.show();
      // Of the main window: the panel can move to another one, and a pop-out's timers stop with it.
      this.timer = window.setInterval(() => this.tick(), 1000);
    }
    if (turn.text.length !== this.turn?.text.length) this.changedAt = Date.now();
    this.turn = turn;
    this.showReasoning(turn.reasoning);
    if (turn.text.trim()) {
      this.stream ??= new StreamRenderer({ app: this.host.app, settings: () => this.host.settings(), el: this.body, sourcePath: turn.docPath, parent: this });
      this.stream.update(turn.text);
    }
    this.tick();
  }

  /** `isOutdated` means that a new answer is about to take the place of this one. */
  showFinal(msg: C.ChatMessage, question: C.ChatMessage | undefined, isLast: boolean, isOutdated: boolean): void {
    this.canMark = !isOutdated;
    this.el.toggleClass('is-outdated', isOutdated);
    if (isOutdated) this.note?.popover.close(false);
    if (!this.msg) {
      this.msg = msg;
      this.stopTimer();
      this.working.remove();
      this.stream?.stop();              // its content stays until renderFinal has replaced it
      this.stream = null;
      this.author.setText(msg.modelLabel ?? msg.model?.modelId ?? 'Assistant');
      if (msg.pictureReader) this.author.createDiv({ cls: 'side-ask-message-reader', text: `Picture described by ${msg.pictureReader}` });
      this.showReasoning(msg.reasoning ?? '');
    }
    if (msg.text !== this.renderedText) {
      this.renderedText = msg.text;
      // One after the other, because each takes the place of what is there.
      this.rendering = this.rendering.then(() => this.renderText(msg));
    }
    this.showMarks();
    if (this.footerIsLast === isLast) return;
    this.footerIsLast = isLast;
    this.footer.empty();
    this.renderFooter(msg, question, isLast);
  }

  private async renderText(msg: C.ChatMessage): Promise<void> {
    if (this.unloaded) return;
    const { app } = this.host;
    const before = this.content;
    this.content = await renderFinal({
      app, settings: () => this.host.settings(), el: this.body, sourcePath: this.host.docPath(), parent: this, text: msg.text, ...withPlaceholders(msg),
      redraw: (block, problem, signal) => this.host.redraw(msg.id, block, problem, signal),
      onCitation: ({ docPath, docHash, range, anchorText, source }) => {
        if (source) this.host.openSource(source);
        else void jump(app, { docPath, docHash, range, text: anchorText, preferredWin: this.el.ownerDocument.defaultView ?? undefined });
      },
    });
    if (before) this.removeChild(before);
    this.rendered = true;
    this.marks = '';
    this.showMarks();
  }

  // ------------------------------------------------------------------------------ highlights

  private annotations(): readonly C.Annotation[] {
    return this.msg?.annotations ?? [];
  }

  private showMarks(): void {
    if (!this.rendered || this.unloaded) return;
    const marks = JSON.stringify(this.annotations());
    if (marks === (this.marks || '[]')) return;
    this.marks = marks;
    drawMarks(this.body, this.annotations());
  }

  /** Scrolls to a highlight and opens its note. False if its text is not in the answer any more. */
  goToMark(id: string): boolean {
    const mark = markOf(this.body, id);
    mark?.scrollIntoView({ block: 'center' });
    if (mark) this.open(id, mark);
    return mark !== null;
  }

  private openMark(event: Event): boolean {
    const mark = markAt(event);
    if (mark && this.canMark) this.open(mark.id, mark.el);
    return mark !== null;
  }

  private selectionButtons(range: Range): SelectionButton[] {
    const { msg } = this;
    const passage = msg && this.rendered && this.canMark ? passageIn(this.body, range, msg.text) : null;
    if (!msg || !passage) return [];
    const add = (): string => {
      // The same passage twice would only be harder to remove.
      const same = this.annotations().find((other) => other.text === passage.text && other.start === passage.start);
      this.body.ownerDocument.defaultView?.getSelection()?.removeAllRanges();
      if (same) return same.id;
      const id = newId();
      this.host.annotate(msg.id, [...this.annotations(), { ...passage, id, createdAt: Date.now() }]);
      return id;
    };
    return [
      { text: 'Highlight', title: 'Highlight this passage', run: () => void add() },
      {
        text: 'Note', title: 'Highlight this passage and write a note',
        run: () => {
          const known = new Set(this.annotations().map((other) => other.id));
          const id = add();
          const mark = markOf(this.body, id);
          if (mark) this.open(id, mark, !known.has(id));
        },
      },
      {
        text: 'Ask', title: 'Ask about this passage',
        run: () => {
          this.body.ownerDocument.defaultView?.getSelection()?.removeAllRanges();
          this.host.askAbout(msg.id, passage.markdown ?? passage.text);
        },
      },
    ];
  }

  /** `isNew`: the highlight was only made for the note, so it goes again if there is none. */
  private open(id: string, anchor: HTMLElement, isNew = false): void {
    const { msg } = this;
    const annotation = this.annotations().find((other) => other.id === id);
    if (!msg || !annotation) return;
    const change = (note: string | null): void => {
      const list = this.annotations().flatMap((other) => {
        if (other.id !== id) return [other];
        if (note === null) return [];
        const { note: _, ...rest } = other;
        return [note ? { ...rest, note } : rest];
      });
      this.host.annotate(msg.id, list);
    };
    const popover = openNote({
      anchor, settings: this.host.settings(), note: annotation.note ?? '',
      onSave: (note) => {
        this.note = null;
        if (note !== (annotation.note ?? '')) change(note);
        else if (isNew && !note) change(null);
      },
      onAsk: (note) => this.host.askAbout(msg.id, annotation.markdown ?? annotation.text, note),
      onRemove: () => {
        this.note = null;
        change(null);
        const back = (): void => {
          if (!this.annotations().some((other) => other.id === id)) this.host.annotate(msg.id, [...this.annotations(), annotation]);
        };
        noticeWithButton(annotation.note ? 'Highlight and note removed' : 'Highlight removed', 'Undo', back);
      },
    });
    this.note = { id, popover };
  }

  private showReasoning(text: string): void {
    const shown = this.reasoningText.textContent?.length ?? 0;
    if (text.length <= shown || !text.trim()) return;
    this.reasoningText.appendText(text.slice(shown));                // it only ever grows
    this.reasoning.show();
  }

  private renderFooter(msg: C.ChatMessage, question: C.ChatMessage | undefined, isLast: boolean): void {
    if (msg.outcome === 'cancelled') this.footer.createDiv({ cls: 'side-ask-outcome', text: msg.text ? 'Stopped. This answer is incomplete.' : 'Stopped before an answer arrived.' });
    if (msg.outcome === 'truncated') this.footer.createDiv({ cls: 'side-ask-outcome', text: 'The model stopped early. This answer is incomplete.' });

    let error = msg.error;
    let cardRetries = false;
    if (error) {
      cardRetries = isLast && error.fix?.action === 'retry';
      // Only the last answer can be retried.
      if (!isLast && error.fix?.action === 'retry') error = { ...error, fix: undefined };
      const { retry, openSettings, pickModel } = this.host;
      renderErrorCard(this.footer, error, { retry, openSettings, pickModel });
    }

    const { find } = this.host;
    if (msg.find && find) {
      const button = this.footer.createEl('button', { cls: 'side-ask-find', type: 'button', attr: { 'aria-label': `Search the web for ${msg.find}, and add what fits as sources` } });
      setIcon(button.createSpan({ cls: 'side-ask-chip-icon', attr: { 'aria-hidden': 'true' } }), 'search');
      button.createSpan({ cls: 'side-ask-find-label', text: 'Find sources' });
      button.createSpan({ cls: 'side-ask-find-words', text: msg.find });
      button.addEventListener('click', () => find(msg.id));
    }

    const bar = this.footer.createDiv({ cls: 'side-ask-actions' });
    if (msg.text) {
      if (this.host.docPath()) this.action(bar, 'Insert', 'Insert this answer into the note', (button) => this.insert(button, msg, question));
      this.action(bar, 'Copy', 'Copy this answer as Markdown', (button) => {
        const win = button.ownerDocument.defaultView ?? window;
        exportMarkdown(msg).then((text) => win.navigator.clipboard.writeText(text)).then(() => flash(button, 'Copied'), () => flash(button, 'Copy failed'));
      });
      const { makeOf } = this.host;
      if (makeOf) this.action(bar, 'Make…', 'Make slides, a document or an interactive page of this answer', () => makeOf(question?.text ?? '', copyMarkdown(msg)));
    }
    if (isLast && !cardRetries) this.action(bar, 'Retry', 'Ask again with the selected model', () => this.host.retry());
    if (!bar.hasChildNodes()) bar.remove();
  }

  private action(bar: HTMLElement, text: string, title: string, run: (button: HTMLElement) => void): void {
    const button = bar.createEl('button', { cls: 'side-ask-action', type: 'button', text, title });
    button.addEventListener('click', () => run(button));
  }

  private async insert(button: HTMLElement, answer: C.ChatMessage, question: C.ChatMessage | undefined): Promise<void> {
    const docPath = this.host.docPath();
    const after = question?.quotes?.findLast((quote) => quote.docPath === docPath && quote.range);
    try {
      await insertCallout(this.host.app, { question: question?.text ?? '', answer, docPath, ...(after && { after }) });
      flash(button, 'Inserted');
    } catch (e) {
      console.error('Side-Ask: could not insert an answer', e);
      new Notice('Could not insert the answer into the note');
    }
  }

  private tick(): void {
    const { turn } = this;
    if (!turn) return;
    this.working.toggleClass('is-quiet', turn.text.trim() !== '' && Date.now() - this.changedAt < QUIET_MS);
    this.workingTime.setText(elapsed(Date.now() - turn.startedAt));
    this.workingStatus.setText(turn.status ?? '');
  }

  private stopTimer(): void {
    if (this.timer !== null) window.clearInterval(this.timer);
    this.timer = null;
  }
}

/**
 * Placeholders are never stored. Which of them a text gets does not depend on the note, so they can
 * be made again without it and matched to the stored citations by position.
 */
function withPlaceholders(msg: C.ChatMessage): { markdown: string; nonce: string; citations: C.Citation[] } {
  const nonce = unusedNonce(msg.text);
  const citations = msg.citations ?? [];
  const again = extractCitations(msg.text, NO_DOC, nonce, () => null, msg.sources);
  if (citations.length > 0 && again.citations.length === citations.length) return { markdown: again.markdown, nonce, citations };
  return { markdown: msg.text, nonce, citations: [] };
}

function elapsed(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, '0')}s`;
}

const flashes = new WeakMap<HTMLElement, { label: string; timer: number }>();

/** Shows a result on a button for a moment. */
function flash(button: HTMLElement, text: string): void {
  const win = button.ownerDocument.defaultView ?? window;
  const running = flashes.get(button);
  if (running) win.clearTimeout(running.timer);
  const label = running?.label ?? button.textContent ?? '';
  button.setText(text);
  const timer = win.setTimeout(() => {
    button.setText(label);
    flashes.delete(button);
  }, FLASH_MS);
  flashes.set(button, { label, timer });
}

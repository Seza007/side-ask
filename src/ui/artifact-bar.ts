import { Notice, setIcon } from 'obsidian';
import type { Job } from '../artifacts/service';
import type * as C from '../contracts';
import { iconButton, setLabel } from './controls';
import { ModelField } from './model-field';
import type { ModelFieldOptions } from './model-field';

/** Where the person is in the artifact. `context` is for the model. */
export interface BarPlace { label: string; context: string }

export interface BarHost extends Omit<ModelFieldOptions, 'onChange'> {
  /** What was typed and not sent, which outlives this field. */
  draft(): string;
  onDraft(text: string): void;
  model(): C.ModelRef | null;
  onModel(ref: C.ModelRef): void;
  job(): Job | undefined;
  place(): Promise<BarPlace | null>;
  /** Resolves when the request is accepted, and rejects if it is not. */
  send(text: string, context: string | undefined): Promise<void>;
  stop(): void;
}

/** A page tells that it moved a moment before the program knows where to. */
const SETTLE_MS = 400;
const PLACE_MS = 1500;

/** The field below an artifact: what to change, where, and which model does it. */
export class ArtifactBar {
  readonly el: HTMLElement;
  private readonly input: HTMLTextAreaElement;
  private readonly chip: HTMLElement;
  private readonly chipLabel: HTMLElement;
  private readonly model: ModelField;
  private readonly button: HTMLButtonElement;
  private place: BarPlace | null = null;
  /** The person has moved on, and the new place is not read yet. */
  private isStale = false;
  private reading: Promise<void> = Promise.resolve();
  /** The place that the person does not want to send along. Another one is offered again. */
  private refused = '';
  private asked = 0;
  private isSending = false;
  private drawn = '';

  constructor(parent: HTMLElement, private readonly host: BarHost) {
    this.el = parent.createDiv({ cls: 'side-ask-bar' });
    const box = this.el.createDiv({ cls: 'side-ask-bar-box' });
    this.input = box.createEl('textarea', { cls: 'side-ask-input', attr: { rows: '1', 'aria-label': 'What to change', placeholder: 'Say what to change, or ask about it…' } });
    this.input.value = host.draft();
    this.input.addEventListener('input', () => {
      host.onDraft(this.input.value);
      this.resize();
      this.update();
    });
    this.input.addEventListener('focus', () => this.look());
    this.input.addEventListener('keydown', (event) => {
      if (event.isComposing || event.keyCode === 229) return;        // Enter accepts an IME suggestion
      if (event.key === 'Escape' && this.isBusy) {
        event.stopPropagation();
        host.stop();
      } else if (event.key === 'Enter' && !event.shiftKey) {
        if (!this.isBusy) void this.send();
        else if (this.input.value.trim()) new Notice('The model is still writing. Send this when it is done.');
      } else return;
      event.preventDefault();
    });

    const tools = box.createDiv({ cls: 'side-ask-bar-tools' });
    this.chip = tools.createDiv({ cls: 'side-ask-chip' });
    setIcon(this.chip.createSpan({ cls: 'side-ask-chip-icon', attr: { 'aria-hidden': 'true' } }), 'map-pin');
    this.chipLabel = this.chip.createSpan({ cls: 'side-ask-chip-label' });
    iconButton(this.chip, 'x', 'Do not send the place along').addEventListener('click', () => {
      this.refused = this.place?.context ?? '';
      this.setPlace(null);
      this.input.focus();
    });
    this.chip.hide();
    this.model = new ModelField(tools, { ...host, onChange: (ref) => host.onModel(ref) });
    this.button = tools.createEl('button', { cls: 'side-ask-send', type: 'button' });
    this.button.addEventListener('click', () => { if (this.isBusy) host.stop(); else void this.send(); });
    this.update();
    this.resize();
  }

  /** Call after every change of the job, of the model or of the settings. */
  update(): void {
    const { isBusy } = this;
    this.model.show(this.host.model());
    if (this.drawn !== String(isBusy)) {
      // The model may have changed the words that name the place.
      if (this.drawn === 'true' && this.place) this.look();
      this.drawn = String(isBusy);
      this.button.empty();
      setIcon(this.button, isBusy ? 'square' : 'arrow-up');
      setLabel(this.button, isBusy ? 'Stop the model' : 'Send');
      this.button.toggleClass('is-stop', isBusy);
    }
    this.button.disabled = !isBusy && (this.isSending || !this.input.value.trim());
  }

  /** Call when the page is at another place. Nobody needs to know it before this field is used. */
  moved(): void {
    if (this.asked === 0) return;
    this.isStale = true;
    this.look(SETTLE_MS);
  }

  private look(delay = 0): void {
    this.reading = this.readPlace(delay);
  }

  focus(): void {
    this.input.focus();
  }

  destroy(): void {
    this.asked++;
    this.model.close();
    this.el.remove();
  }

  private get isBusy(): boolean {
    return this.host.job()?.state === 'running';
  }

  /** The page keeps its selection while the person types here. */
  private async readPlace(delay: number): Promise<void> {
    const run = ++this.asked;
    if (delay > 0) await new Promise((resolve) => window.setTimeout(resolve, delay));
    if (run !== this.asked) return;
    const place = await this.host.place().catch(() => null);
    if (run !== this.asked) return;
    this.isStale = false;
    this.setPlace(place && place.context !== this.refused ? place : null);
  }

  private setPlace(place: BarPlace | null): void {
    this.place = place;
    this.chip.toggle(place !== null);
    this.chipLabel.setText(place?.label ?? '');
  }

  private async send(): Promise<void> {
    const text = this.input.value.trim();
    if (!text || this.isSending) return;
    this.isSending = true;
    this.update();
    try {
      // The place that is read right now is the one that is meant. A page that does not answer must not hold up the request.
      await Promise.race([this.reading, new Promise((resolve) => window.setTimeout(resolve, PLACE_MS))]);
      await this.host.send(text, this.isStale ? undefined : this.place?.context);
      // Only what was sent. More may have been typed meanwhile.
      if (this.input.value.trim() === text) {
        this.input.value = '';
        this.host.onDraft('');
        this.resize();
      }
    } catch (e) {
      new Notice(e instanceof Error ? e.message : String(e));
    } finally {
      this.isSending = false;
      this.update();
    }
  }

  /** Fits the height to the text, up to the max-height of the style sheet. */
  private resize(): void {
    this.input.setCssStyles({ height: 'auto' });
    const { scrollHeight } = this.input;
    if (scrollHeight > 0) this.input.setCssStyles({ height: `${scrollHeight}px` });
  }
}

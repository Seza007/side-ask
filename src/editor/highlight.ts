import { StateEffect, StateField } from '@codemirror/state';
import type { Extension } from '@codemirror/state';
import { Decoration, EditorView } from '@codemirror/view';
import type { DecorationSet } from '@codemirror/view';

interface Pulse { id: number; from: number; to: number }

const addPulse = StateEffect.define<Pulse>({
  map: (pulse, changes) => ({ ...pulse, from: changes.mapPos(pulse.from, 1), to: changes.mapPos(pulse.to, -1) }),
});
const removePulse = StateEffect.define<number>();

const pulses = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(set, tr) {
    set = set.map(tr.changes);
    for (const effect of tr.effects) {
      if (effect.is(addPulse)) {
        const { id, from, to } = effect.value;
        const spec = { class: 'side-ask-highlight', pulseId: id };
        // A mark cannot be empty, so an empty range lights up its line.
        const range = to > from
          ? Decoration.mark(spec).range(from, to)
          : Decoration.line(spec).range(tr.newDoc.lineAt(from).from);
        set = set.update({ add: [range] });
      } else if (effect.is(removePulse)) {
        set = set.update({ filter: (_from, _to, deco) => deco.spec.pulseId !== effect.value });
      }
    }
    return set;
  },
  provide: (field) => EditorView.decorations.from(field),
});

/** Register once, in main.ts. */
export const highlightExtension: Extension = pulses;

let lastId = 0;

/** Highlights a range for `ms`. Pulses are independent: a new one does not end an older one. */
export function pulseRange(view: EditorView, from: number, to: number, ms = 2400): void {
  const clamp = (n: number): number => Math.min(Math.max(n, 0), view.state.doc.length);
  const [start, end] = [clamp(Math.min(from, to)), clamp(Math.max(from, to))];
  const id = ++lastId;
  view.dispatch({ effects: addPulse.of({ id, from: start, to: end }) });
  // A pop-out window has its own timers, which stop with it.
  const win = view.dom.ownerDocument.defaultView ?? globalThis;
  win.setTimeout(() => view.dispatch({ effects: removePulse.of(id) }), ms);
}

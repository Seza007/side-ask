import type * as C from '../contracts';

/** What the panel of a window must find again after it was hidden. The panel itself is gone by then. */
export class PanelMemory {
  /** Models that were chosen but not used yet, by thread. */
  readonly picks = new Map<string, C.ModelRef>();
  /** The threads a window has shown, the last one at the end. */
  private readonly shown = new WeakMap<Window, Set<string>>();

  constructor(private readonly thread: (id: string) => C.Thread | null) {}

  show(win: Window, threadId: string): void {
    const ids = this.shown.get(win) ?? new Set<string>();
    ids.delete(threadId);
    ids.add(threadId);
    this.shown.set(win, ids);
  }

  /** For a tab that was closed: it must not come back with the note. */
  forget(win: Window, threadId: string): void {
    this.shown.get(win)?.delete(threadId);
  }

  /** The thread that a window showed last for a note. Asks the thread for its note, because notes are renamed. */
  last(win: Window, docPath: string): C.Thread | null {
    for (const id of [...this.shown.get(win) ?? []].reverse()) {
      const thread = this.thread(id);
      if (thread?.docPath === docPath) return thread;
    }
    return null;
  }
}

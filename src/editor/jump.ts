import { MarkdownView } from 'obsidian';
import type { App, TFile, WorkspaceLeaf } from 'obsidian';
import type { EditorView } from '@codemirror/view';
import { VIEW_TYPE } from '../contracts';
import type * as C from '../contracts';
import { hashText } from '../core/ids';
import { locate } from '../core/locate';
import { contentLeaves, leafPath, sectionRange, viewText, windowOf } from '../obsidian/document';
import { pulseRange } from './highlight';

const PULSE_MS = 2400;

interface Target { outcome: 'exact' | 'relocated'; from: number; to: number; range: C.SourceRange }

export interface JumpTarget {
  docPath: string; docHash?: string; range?: C.SourceRange; text: string;
  preferredWin?: Window;                // the window the request came from
}

/** Opens the file and highlights the passage. If the passage is gone, nothing is scrolled. */
export async function jumpTo(app: App, t: JumpTarget): Promise<'exact' | 'relocated' | 'missing'> {
  const file = app.vault.getFileByPath(t.docPath);
  if (!file) return 'missing';

  const leaf = await openLeaf(app, file, t.preferredWin);
  // Only notes have lines. For a PDF, showing the file is all there is to do.
  if (file.extension.toLowerCase() !== 'md') return 'exact';

  const view = leaf.view instanceof MarkdownView ? leaf.view : null;
  const target = resolveTarget(t, view ? viewText(view) : await app.vault.cachedRead(file));
  if (!target) return 'missing';

  if (view?.getMode() === 'source') showInEditor(view, target);
  else if (view) await showInPreview(view, file.path, target.range);
  else leaf.setEphemeralState({ line: target.range.startLine - 1 });
  return target.outcome;
}

async function openLeaf(app: App, file: TFile, preferredWin?: Window): Promise<WorkspaceLeaf> {
  const { workspace } = app;
  const type = file.extension.toLowerCase() === 'md' ? 'markdown' : file.extension.toLowerCase();
  const recent = workspace.getMostRecentLeaf();
  const showing = workspace.getLeavesOfType(type).filter((leaf) => leafPath(leaf) === file.path);
  const here = showing.filter((candidate) => windowOf(candidate) === preferredWin);
  let leaf = here.find((candidate) => candidate === recent) ?? here[0]
    ?? showing.find((candidate) => candidate === recent) ?? showing[0];
  if (!leaf) {
    // The most recent leaf can be Side-Ask itself, or in another window. New tabs open next to the active leaf.
    const neighbour = preferredWin && contentLeaves(app, preferredWin)[0];
    if (neighbour) workspace.setActiveLeaf(neighbour);
    const next = neighbour ?? recent;
    // A new tab, unless an empty one is waiting: the note being read stays open.
    leaf = next?.view.getViewType() === 'empty' ? next : workspace.getLeaf('tab');
    await leaf.openFile(file);
  }
  await leaf.loadIfDeferred?.();
  workspace.setActiveLeaf(leaf, { focus: true });
  return leaf;
}

function resolveTarget(t: { docHash?: string; range?: C.SourceRange; text: string }, doc: string): Target | null {
  if (t.range && t.docHash && hashText(doc) === t.docHash) return atRange(t.range, t.text, doc);

  const found = locate(t.text, t.range, doc);
  if (found) {
    const { from, to, range, score } = found;
    const same = score === 1 && range.startLine === t.range?.startLine && range.endLine === t.range.endLine;
    return { outcome: same ? 'exact' : 'relocated', from, to, range };
  }
  return t.range && !t.text.trim() ? atRange(t.range, '', doc) : null;
}

/** The text within those lines if it is there verbatim, otherwise the whole lines. */
function atRange(wanted: C.SourceRange, text: string, doc: string): Target {
  const lines = doc.split('\n');
  const clamp = (line: number): number => Math.min(Math.max(line, 1), lines.length);
  const range: C.SourceRange = {
    startLine: clamp(Math.min(wanted.startLine, wanted.endLine)),
    endLine: clamp(Math.max(wanted.startLine, wanted.endLine)),
  };
  let from = 0;
  for (let i = 0; i < range.startLine - 1; i++) from += lines[i]!.length + 1;
  const block = lines.slice(range.startLine - 1, range.endLine).join('\n');
  const at = text.trim() ? block.indexOf(text) : -1;
  return at < 0
    ? { outcome: 'exact', from, to: from + block.length, range }
    : { outcome: 'exact', from: from + at, to: from + at + text.length, range };
}

function showInEditor(view: MarkdownView, { from, to }: Target): void {
  const { editor } = view;
  const range = { from: editor.offsetToPos(from), to: editor.offsetToPos(to) };
  const cm = (editor as unknown as { cm?: EditorView }).cm;           // undocumented
  if (cm && typeof cm.dispatch === 'function' && cm.state?.doc && cm.dom) pulseRange(cm, from, to, PULSE_MS);
  else editor.setSelection(range.from, range.to);
  editor.scrollIntoView(range, true);
}

async function showInPreview(view: MarkdownView, path: string, range: C.SourceRange): Promise<void> {
  const win = view.containerEl.ownerDocument.defaultView ?? window;
  view.setEphemeralState({ line: range.startLine - 1 });
  // Sections are rendered as they scroll into view.
  await nextFrame(win);
  await nextFrame(win);
  for (const el of view.previewMode.containerEl.querySelectorAll<HTMLElement>('.markdown-preview-section > *')) {
    const lines = sectionRange(el, path);
    if (lines && lines.startLine <= range.endLine && lines.endLine >= range.startLine) pulseElement(el, win);
  }
}

/** A window that is covered or minimized draws no frames, so do not wait for one forever. */
function nextFrame(win: Window): Promise<void> {
  return new Promise((resolve) => {
    win.requestAnimationFrame(() => resolve());
    win.setTimeout(resolve, 250);
  });
}

const pulsing = new WeakMap<HTMLElement, number>();

function pulseElement(el: HTMLElement, win: Window): void {
  win.clearTimeout(pulsing.get(el));
  el.classList.remove('side-ask-highlight');
  void el.offsetWidth;                                               // restarts the animation
  el.classList.add('side-ask-highlight');
  pulsing.set(el, win.setTimeout(() => el.classList.remove('side-ask-highlight'), PULSE_MS));
}

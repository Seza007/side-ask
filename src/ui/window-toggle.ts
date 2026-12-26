import { Component, ItemView, setTooltip } from 'obsidian';
import type { App, WorkspaceLeaf } from 'obsidian';
import { VIEW_TYPE } from '../contracts';
import { contentLeaves, windowOf } from '../obsidian/document';

export const PANEL_ICON = 'messages-square';

export interface ToggleHost {
  readonly app: App;
  togglePanel(win?: Window): Promise<void>;
}

/** The panel of a window. If there are several, the one in sight. */
export function panelLeaf(app: App, win: Window): WorkspaceLeaf | undefined {
  const leaves = app.workspace.getLeavesOfType(VIEW_TYPE).filter((leaf) => windowOf(leaf) === win);
  return leaves.find((leaf) => isShown(app, leaf)) ?? leaves[0];
}

export function isPanelShown(app: App, win: Window): boolean {
  const leaf = panelLeaf(app, win);
  return leaf !== undefined && isShown(app, leaf);
}

/** The sidebar a leaf is in. Undefined in the main area, and so in every pop-out window. */
export function sidebarOf({ workspace }: App, leaf: WorkspaceLeaf): App['workspace']['rightSplit'] | undefined {
  const root = leaf.getRoot();
  return [workspace.leftSplit, workspace.rightSplit].find((side) => side === root);
}

/** The tabs in sight in the two sidebars. */
export function shownSidebarTabs(app: App): WorkspaceLeaf[] {
  const leaves: WorkspaceLeaf[] = [];
  app.workspace.iterateAllLeaves((leaf) => {
    if (sidebarOf(app, leaf) && isShown(app, leaf)) leaves.push(leaf);
  });
  return leaves;
}

/** A sidebar that closes is still drawn for a moment, but counts as closed at once. */
function isShown(app: App, leaf: WorkspaceLeaf): boolean {
  return !sidebarOf(app, leaf)?.collapsed && leaf.view.containerEl.isShown();
}

/** Puts a button into the header of every open file, in every window, that shows or hides the panel there. */
export class WindowToggles extends Component {
  private readonly buttons = new Map<ItemView, HTMLElement>();

  constructor(private readonly host: ToggleHost) {
    super();
  }

  override onload(): void {
    const { workspace } = this.host.app;
    const update = (): void => this.update();
    this.registerEvent(workspace.on('layout-change', update));
    this.registerEvent(workspace.on('active-leaf-change', update));      // also when a tab is loaded late
    this.registerEvent(workspace.on('file-open', update));
    this.registerEvent(workspace.on('resize', update));                  // a sidebar was opened or closed
    workspace.onLayoutReady(update);
  }

  override onunload(): void {
    for (const button of this.buttons.values()) button.remove();
    this.buttons.clear();
  }

  private update(): void {
    const { app } = this.host;
    const shown = new Map<Window, boolean>();
    const views = new Set<ItemView>();
    for (const leaf of contentLeaves(app)) {
      const { view } = leaf;
      if (leaf.isDeferred || !(view instanceof ItemView)) continue;      // it has no header yet
      views.add(view);
      const win = windowOf(leaf);
      if (!shown.has(win)) shown.set(win, isPanelShown(app, win));
      // Asked again at the click: the tab may have been moved to another window by then.
      const button = this.buttons.get(view) ?? view.addAction(PANEL_ICON, '', () => void this.host.togglePanel(windowOf(view.leaf)));
      this.buttons.set(view, button);
      show(button, shown.get(win)!);
    }
    for (const [view, button] of this.buttons) {
      if (views.has(view)) continue;
      button.remove();
      this.buttons.delete(view);
    }
  }
}

/** The label names what a click does, so there is no `aria-pressed` that would say it a second time. */
function show(button: HTMLElement, open: boolean): void {
  if (button.hasClass('side-ask-toggle') && button.hasClass('is-active') === open) return;
  button.addClass('side-ask-toggle');
  button.toggleClass('is-active', open);
  setTooltip(button, open ? 'Hide Side-Ask' : 'Show Side-Ask', { placement: 'bottom' });
}

import { MarkdownView, Notice } from 'obsidian';
import type { Plugin } from 'obsidian';
import { STUDIO } from '../contracts';
import { PRESETS } from '../core/prompt';
import type { ArtifactDesk } from '../ui/artifact-desk';
import { ARTIFACT_ICON } from '../ui/artifact-view';
import type { SideAskHost, SideAskView } from '../ui/view';
import { isPanelShown, PANEL_ICON } from '../ui/window-toggle';
import { currentWindow, windowOf } from './document';

/** The plugin, as far as commands and the selection buttons need it. */
export type CommandHost = Plugin & SideAskHost & { readonly desk: ArtifactDesk | null; openView(reveal?: boolean, win?: Window): Promise<SideAskView | null> };

/** `new` asks in a tab of its own. */
export type SelectionAction = 'ask' | 'new' | 'explain' | 'quote';

/** No default hotkeys: they would collide with those of the user. */
export function registerCommands(plugin: CommandHost): void {
  const add = (id: string, name: string, icon: string, run: (win: Window) => unknown): void => {
    plugin.addCommand({ id, name, icon, callback: () => void attempt(() => run(currentWindow(plugin.app))) });
  };

  add('toggle', 'Show or hide Side-Ask', PANEL_ICON, (win) => plugin.togglePanel(win));
  add('open', 'Open Side-Ask', PANEL_ICON, (win) => open(plugin, win));
  add('ask-selection', 'Ask about selection', PANEL_ICON, (win) => useSelection(plugin, 'ask', win));
  add('ask-selection-in-new-tab', 'Ask about selection in a new tab', 'message-square-plus', (win) => useSelection(plugin, 'new', win));
  add('explain-selection', 'Explain selection', 'sparkles', (win) => useSelection(plugin, 'explain', win));
  add('quote-selection', 'Quote selection to Side-Ask', 'quote', (win) => useSelection(plugin, 'quote', win));
  // The panel owns the choice of thread and model, so its own button action is the only complete one.
  add('new-thread', 'New side question', 'plus', async (win) => (await plugin.openView(true, win))?.newThread());
  add('next-tab', 'Next side question', 'arrow-right', async (win) => (await plugin.openView(true, win))?.stepTab(1));
  add('previous-tab', 'Previous side question', 'arrow-left', async (win) => (await plugin.openView(true, win))?.stepTab(-1));
  add('close-tab', 'Close side question', 'x', async (win) => (await plugin.openView(true, win))?.closeTab());
  add('toggle-pin', 'Toggle pin', 'pin', (win) => togglePin(plugin, win));
  add('switch-model', 'Switch model', 'chevrons-up-down', async (win) => (await plugin.openView(true, win))?.openPicker());
  add('use-skill', 'Use a skill', 'square-slash', async (win) => (await plugin.openView(true, win))?.openSkills());
  add('sources', 'Sources of this note', 'library', async (win) => (await plugin.openView(true, win))?.openSources());
  add('stop', 'Stop response', 'square', (win) => stopResponse(plugin, win));
  const { desk } = plugin;
  if (desk) {
    add('open-artifacts', `Open ${STUDIO}`, ARTIFACT_ICON, (win) => desk.openStudio(win));
    add('make-slides', 'Make slides from this note', 'presentation', (win) => desk.openMaker('slides', win));
    add('make-document', 'Make a document from this note', 'file-text', (win) => desk.openMaker('docs', win));
    add('make-page', 'Make an interactive page from this note', 'panel-top', (win) => desk.openMaker('page', win));
  }

  plugin.registerEvent(plugin.app.workspace.on('editor-menu', (menu, editor, info) => {
    const win = info instanceof MarkdownView ? windowOf(info.leaf) : currentWindow(plugin.app);
    if (!editor.somethingSelected()) {
      // A pop-out window has no ribbon, so this is the way back to a closed panel there.
      menu.addItem((item) => item.setTitle(isPanelShown(plugin.app, win) ? 'Hide Side-Ask' : 'Show Side-Ask')
        .setIcon(PANEL_ICON).setSection('selection').onClick(() => void attempt(() => plugin.togglePanel(win))));
      if (desk) {
        menu.addItem((item) => item.setTitle('Make slides, a document or a page').setIcon(ARTIFACT_ICON).setSection('selection')
          .onClick(() => void attempt(() => desk.openMaker('slides', win))));
      }
      return;
    }
    const addItem = (title: string, icon: string, action: SelectionAction): void => {
      menu.addItem((item) => item.setTitle(title).setIcon(icon).setSection('selection')
        .onClick(() => void attempt(() => useSelection(plugin, action, win))));
    };
    addItem('Ask about selection', PANEL_ICON, 'ask');
    addItem('Ask about selection in a new tab', 'message-square-plus', 'new');
    addItem('Explain selection', 'sparkles', 'explain');
    addItem('Quote to Side-Ask', 'quote', 'quote');
  }));
}

async function open(plugin: CommandHost, win: Window): Promise<void> {
  (await plugin.openView(true, win))?.focusComposer();
}

/** Hands the selection in a window to the panel of that window. */
export async function useSelection(plugin: CommandHost, action: SelectionAction, win: Window): Promise<void> {
  const { docs, settings, app: { workspace } } = plugin;
  const quote = docs.captureSelection(win);              // before the panel takes the focus
  if (!quote) {
    new Notice('Select text in a note or PDF first');
    return;
  }
  const source = docs.documentLeaf(win);
  const view = await plugin.openView(true, win);
  if (!view) return;
  await docs.refresh(win);                               // the panel may still show the note before this one
  // Quoting collects passages for one question. Any other question need not wait for a running answer.
  await view.addQuote(quote, action === 'quote' ? 'shown' : action === 'new' ? 'new' : 'free');       // also focuses the composer

  if (action === 'explain') await view.ask(PRESETS[0]?.prompt ?? 'Explain this passage.');
  // Quoting is for collecting passages, so reading goes on where it was.
  else if (action === 'quote' && source && settings.subscriptions.length > 0) workspace.setActiveLeaf(source, { focus: true });
}

function togglePin({ docs }: CommandHost, win: Window): void {
  if (docs.pinnedPath(win) !== null) {
    docs.pin(null, win);
    new Notice('Side-Ask follows the active note');
    return;
  }
  const { path, title } = docs.current(win);
  if (path) docs.pin(path, win);
  new Notice(path ? `Side-Ask is pinned to ${title}` : 'Open a note to pin it');
}

/** Stops the answer in the tab of the window. If there is none, those about its note, or else all others. */
function stopResponse({ controller, docs, memory }: CommandHost, win: Window): void {
  const active = controller.active();
  const { path } = docs.current(win);
  const shown = memory.last(win, path)?.id;
  const here = active.filter((turn) => turn.docPath === path);
  const turns = [here.filter((turn) => turn.threadId === shown), here, active].find((some) => some.length > 0) ?? [];
  for (const turn of turns) controller.stop(turn.threadId);
  if (turns.length === 0) new Notice('Side-Ask is not answering');
}

async function attempt(run: () => unknown): Promise<void> {
  try {
    await run();
  } catch (e) {
    console.error('Side-Ask: a command failed', e);
    new Notice('Side-Ask could not do that. The developer console has the details.');
  }
}

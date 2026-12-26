import { setIcon } from 'obsidian';
import type * as C from '../contracts';
import { openPopover } from './popover';

export interface PickerItem {
  id: string;                           // unique within its group
  label: string;
  detail?: string;
  title?: string;                       // on hover
  selected?: boolean;
  starred?: boolean;                    // absent: it cannot be starred
}

export interface PickerGroup<T extends PickerItem> {
  id: string; label: string; items: T[];
  empty?: string;                       // shown if there are no items
  problem?: string;
  refresh?: { label: string; busy: boolean; run(): void };
}

export interface PickerOptions<T extends PickerItem> {
  anchor: HTMLElement;
  toggle?: HTMLElement;                 // see PopoverOptions
  settings: Pick<C.PluginSettings, 'glass'>;
  label: string; search: string; list: string;                       // names of the dialog, its field and its list
  groups(query: string): PickerGroup<T>[];                           // asked again after every change
  nothing(query: string): string;
  onPick(item: T): void;
  onStar?(item: T): void;
  onSpace?(): void;                     // Space was pressed before anything else; the picker is closed then
  onClose(): void;
}

export interface Picker { close(): void; update(): void }

const WIDTH = 340;
const MAX_HEIGHT = 420;

let lastId = 0;

/** Opens a searchable list in a popover. */
export function openListPicker<T extends PickerItem>(o: PickerOptions<T>): Picker {
  const { anchor, toggle, settings, label, onClose } = o;
  const popover = openPopover({ anchor, toggle, settings, label, cls: 'side-ask-picker', width: WIDTH, maxHeight: MAX_HEIGHT, onClose });
  const { el: box } = popover;
  const doc = box.ownerDocument;
  const id = `side-ask-picker-${++lastId}`;

  let rows: { el: HTMLElement; star: HTMLElement | null; item: T; key: string }[] = [];
  let active = 0;

  const input = box.createEl('input', {
    cls: 'side-ask-picker-search', type: 'text', placeholder: o.search,
    attr: {
      role: 'combobox', 'aria-label': o.search, 'aria-expanded': 'true', 'aria-autocomplete': 'list',
      'aria-controls': `${id}-list`, autocomplete: 'off', spellcheck: 'false',
    },
  });
  const list = box.createDiv({ cls: 'side-ask-picker-list', attr: { id: `${id}-list`, role: 'listbox', 'aria-label': o.list } });

  const render = (keepKey?: string): void => {
    const scroll = list.scrollTop;
    list.replaceChildren();
    rows = [];
    const query = input.value.trim();
    const groups = o.groups(query);
    for (const group of groups) renderGroup(group);
    if (groups.length === 0) list.createDiv({ cls: 'side-ask-picker-empty', text: o.nothing(query) });
    const kept = rows.findIndex((row) => row.key === keepKey);
    if (keepKey !== undefined) list.scrollTop = scroll;
    setActive(Math.max(kept, 0), kept < 0);
  };

  const renderGroup = (group: PickerGroup<T>): void => {
    const section = list.createDiv({ cls: 'side-ask-picker-group', attr: { role: 'group', 'aria-label': group.label } });
    const header = section.createDiv({ cls: 'side-ask-picker-header' });
    header.createSpan({ cls: 'side-ask-picker-header-label', text: group.label });
    const { refresh } = group;
    if (refresh) {
      const button = header.createEl('button', { cls: 'side-ask-picker-icon', type: 'button', attr: { 'aria-label': refresh.label } });
      setIcon(button, 'refresh-cw');
      button.toggleClass('is-loading', refresh.busy);
      button.disabled = refresh.busy;
      button.addEventListener('click', () => {
        input.focus();                  // the button is about to be replaced
        refresh.run();
      });
    }
    if (group.problem !== undefined) section.createDiv({ cls: 'side-ask-picker-note', text: group.problem, attr: { role: 'status' } });
    if (group.items.length === 0) section.createDiv({ cls: 'side-ask-picker-note', text: group.empty ?? '' });

    for (const item of group.items) {
      const index = rows.length;
      const row = section.createDiv({ cls: 'side-ask-picker-row', attr: { role: 'presentation' } });
      const el = row.createDiv({
        cls: 'side-ask-picker-option', ...(item.title && { title: item.title }),
        attr: { role: 'option', id: `${id}-${index}`, 'aria-selected': String(item.selected ?? false) },
      });
      el.createSpan({ cls: 'side-ask-picker-label', text: item.label });
      if (item.detail) el.createSpan({ cls: 'side-ask-picker-detail', text: item.detail });
      if (item.selected) setIcon(row.createSpan({ cls: 'side-ask-picker-check', attr: { 'aria-hidden': 'true' } }), 'check');
      let star: HTMLElement | null = null;
      if (item.starred !== undefined) {
        star = row.createEl('button', {
          cls: 'side-ask-picker-icon side-ask-picker-star', type: 'button',
          attr: { 'aria-label': `Favorite ${item.label}`, 'aria-pressed': String(item.starred), tabindex: '-1' },
        });
        setIcon(star, 'star');
        star.addEventListener('click', () => toggleStar(item));
      }
      el.addEventListener('click', () => pick(item));
      row.addEventListener('pointermove', () => {
        if (active !== index) setActive(index, false);
      });
      rows.push({ el, star, item, key: `${group.id} ${item.id}` });
    }
  };

  const setActive = (index: number, scroll = true): void => {
    rows[active]?.el.parentElement?.removeClass('is-active');
    rows[active]?.star?.setAttribute('tabindex', '-1');
    active = index;
    const row = rows[active];
    if (!row) {
      input.removeAttribute('aria-activedescendant');
      return;
    }
    row.el.parentElement?.addClass('is-active');
    row.star?.setAttribute('tabindex', '0');            // Tab from the search box reaches this star
    input.setAttribute('aria-activedescendant', row.el.id);
    if (scroll) (active === 0 ? row.el.closest('.side-ask-picker-group') : row.el)?.scrollIntoView({ block: 'nearest' });
  };

  const pick = (item: T): void => {
    popover.close(true);
    o.onPick(item);
  };

  const toggleStar = (item: T): void => {
    const key = rows[active]?.key;
    const onStar = doc.activeElement === rows[active]?.star;
    o.onStar?.(item);
    render(key);
    if (onStar) (rows[active]?.star ?? input).focus();
  };

  const onKeydown = (event: KeyboardEvent): void => {
    if (event.isComposing) return;
    const last = rows.length - 1;
    if (event.key === 'ArrowDown') setActive(active >= last ? 0 : active + 1);
    else if (event.key === 'ArrowUp') setActive(active <= 0 ? Math.max(last, 0) : active - 1);
    else if (event.key === 'Enter' && event.target === input) {
      const row = rows[active];
      if (row) pick(row.item);
    } else if (event.key === ' ' && event.target === input && input.value === '' && o.onSpace) {
      popover.close(true);
      o.onSpace();
    } else return;
    if (event.key.startsWith('Arrow')) input.focus();
    event.preventDefault();
  };

  input.addEventListener('input', () => {
    render();
    list.scrollTop = 0;
  });
  box.addEventListener('keydown', onKeydown);
  box.addEventListener('mousedown', (event) => {
    if (event.target !== input) event.preventDefault();  // keep focus in the search box
  });
  render();
  const selected = rows.findIndex((row) => row.item.selected);
  if (selected >= 0) setActive(selected);
  input.focus();
  return {
    close: () => popover.close(),
    update: () => {
      if (box.isConnected) render(rows[active]?.key);
    },
  };
}

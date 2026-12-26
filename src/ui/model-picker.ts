import type * as C from '../contracts';
import { openListPicker } from './list-picker';
import type { Picker, PickerGroup, PickerItem } from './list-picker';

interface Option extends PickerItem { ref: C.ModelRef; account: string; search: string }
interface Group extends PickerGroup<Option> { subscriptionId?: string }

/**
 * Opens the list of models next to `anchor`. `settings` is read again after a refresh, so the
 * caller must update that same object.
 */
export function openModelPicker(o: {
  anchor: HTMLElement;
  settings: C.PluginSettings;
  current: C.ModelRef | null;
  /** The model is for long answers, see `withoutThinking`. */
  writes?: boolean;
  onPick(ref: C.ModelRef): void;
  onToggleFavorite(ref: C.ModelRef): void;
  onRefresh(subscriptionId: string): Promise<void>;
  onClose(): void;
}): Picker {
  let favorites = [...o.settings.favorites];
  const refreshing = new Set<string>();
  const failed = new Map<string, string>();

  const refresh = async (subscriptionId: string): Promise<void> => {
    if (refreshing.has(subscriptionId)) return;
    refreshing.add(subscriptionId);
    failed.delete(subscriptionId);
    picker.update();
    try {
      await o.onRefresh(subscriptionId);
    } catch (err) {
      const msg = err instanceof Error && err.message.trim() ? err.message.trim() : 'Could not refresh the models.';
      failed.set(subscriptionId, msg);
    }
    refreshing.delete(subscriptionId);
    picker.update();
  };

  const picker = openListPicker<Option>({
    anchor: o.anchor, settings: o.settings,
    label: 'Choose a model', search: 'Search models', list: 'Models',
    groups: (query) => buildGroups(o.settings, favorites, query).map((group) => {
      const { subscriptionId } = group;
      const items = group.items.map((option) => ({
        ...option,
        selected: o.current !== null && sameModel(o.current, option.ref),
        starred: favorites.some((ref) => sameModel(ref, option.ref)),
        // Under the name of its account, a model need not repeat it.
        ...(subscriptionId === undefined && { detail: option.account }),
      }));
      if (subscriptionId === undefined) return { ...group, items };
      return {
        ...group, items, problem: failed.get(subscriptionId),
        refresh: { label: `Refresh models of ${group.label}`, busy: refreshing.has(subscriptionId), run: () => void refresh(subscriptionId) },
      };
    }),
    nothing: (query) => (query ? `No model matches “${query}”` : 'No subscription is enabled. Add one in Side-Ask settings.'),
    onPick: ({ ref }) => o.onPick(withEffort(o.settings, ref, o.current?.effort, o.writes && !(o.current && sameModel(o.current, ref)))),
    onStar: ({ ref }) => {
      const rest = favorites.filter((favorite) => !sameModel(favorite, ref));
      favorites = rest.length < favorites.length ? rest : [...favorites, { ...ref }];
      o.onToggleFavorite(ref);
    },
    onClose: o.onClose,
  });
  return picker;
}

function sameModel(a: C.ModelRef, b: C.ModelRef): boolean {
  return a.subscriptionId === b.subscriptionId && a.modelId === b.modelId;
}

function modelsOf(sub: C.Subscription): C.ModelInfo[] {
  const seen = new Set<string>();
  return [...sub.models, ...sub.manualModels].filter((m) => !seen.has(m.id) && seen.add(m.id));
}

/** Offers the efforts of a model, with the one in use chosen. False when there is nothing to choose. */
export function fillEfforts(select: HTMLSelectElement, ref: C.ModelRef | null, model: C.ModelInfo | undefined): boolean {
  const efforts = model?.efforts ?? [];
  const chosen = ref?.effort && efforts.includes(ref.effort) ? ref.effort : model?.defaultEffort;
  select.empty();
  if (!model?.defaultEffort) select.createEl('option', { value: '', text: 'default' });
  for (const effort of efforts) select.createEl('option', { value: effort, text: effort });
  select.value = chosen && efforts.includes(chosen) ? chosen : '';
  return efforts.length > 0;
}

/** The effort stored with a favorite, else the one in use, else the model's default. A model that `writes` starts without thinking if it can. */
export function withEffort(settings: C.PluginSettings, ref: C.ModelRef, current: C.Effort | undefined, writes = false): C.ModelRef {
  const sub = settings.subscriptions.find((s) => s.id === ref.subscriptionId);
  const model = sub && modelsOf(sub).find((m) => m.id === ref.modelId);
  const supported = (effort: C.Effort | undefined): effort is C.Effort => effort !== undefined && !!model?.efforts?.includes(effort);
  const effort = [ref.effort, writes ? 'off' as const : undefined, current, model?.defaultEffort].find(supported);
  return { subscriptionId: ref.subscriptionId, modelId: ref.modelId, ...(effort && { effort }) };
}

/**
 * For work with a long answer. A model that can also do without thinking does so unless the user chose otherwise:
 * DeepSeek V4.1 Flash thought about a page for more than ten minutes, and wrote it in two without that.
 */
export function withoutThinking(settings: C.PluginSettings, ref: C.ModelRef): C.ModelRef {
  const sub = settings.subscriptions.find((s) => s.id === ref.subscriptionId);
  const model = sub && modelsOf(sub).find((m) => m.id === ref.modelId);
  return !ref.effort && model?.efforts?.includes('off') ? { ...ref, effort: 'off' } : ref;
}

function buildGroups(settings: C.PluginSettings, favorites: C.ModelRef[], query: string): Group[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const matches = (option: Option): boolean => words.every((word) => option.search.includes(word));

  // Two accounts of one CLI may carry the same label. Number them, so that they stay apart.
  const subs = settings.subscriptions.filter((sub) => sub.enabled);
  const labels = new Map<string, string>();
  for (const sub of subs) {
    const twins = subs.filter((s) => s.label === sub.label);
    labels.set(sub.id, twins.length > 1 ? `${sub.label} (${twins.indexOf(sub) + 1})` : sub.label);
  }

  const toOption = (ref: C.ModelRef, sub: C.Subscription, model?: C.ModelInfo): Option => {
    const label = model?.label || ref.modelId;
    const account = labels.get(sub.id)!;
    return {
      id: ref.modelId, ref, label, account,
      search: `${label} ${ref.modelId} ${account}`.toLowerCase(),
      title: [ref.modelId, model?.description].filter(Boolean).join('\n'),
    };
  };
  const fromRefs = (refs: C.ModelRef[]): Option[] => refs.flatMap((ref) => {
    const sub = subs.find((s) => s.id === ref.subscriptionId);
    return sub ? [toOption(ref, sub, modelsOf(sub).find((m) => m.id === ref.modelId))] : [];
  }).filter(matches);

  const groups: Group[] = [
    { id: 'favorites', label: 'Favorites', items: fromRefs(favorites) },
    { id: 'recents', label: 'Recents', items: fromRefs(settings.recents.filter((ref) => !favorites.some((f) => sameModel(f, ref)))) },
  ].filter((group) => group.items.length > 0);

  for (const sub of subs) {
    const models = modelsOf(sub);
    const items = models.map((model) => toOption({ subscriptionId: sub.id, modelId: model.id }, sub, model)).filter(matches);
    if (items.length === 0 && words.length > 0) continue;
    groups.push({
      id: sub.id, label: labels.get(sub.id)!, items, subscriptionId: sub.id,
      empty: 'No models yet. Refresh to load them.',
    });
  }
  return groups;
}

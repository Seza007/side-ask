import type * as C from '../contracts';
import { MAX_SKILL_CHARS } from '../contracts';
import { PRESETS } from '../core/prompt';
import type { SkillLibrary } from '../skills/library';
import { openListPicker } from './list-picker';
import type { Picker, PickerGroup, PickerItem } from './list-picker';

interface Item extends PickerItem { prompt?: string; skill?: C.SkillInfo }

/** Quick questions are asked at once. A skill is only put next to the question, or taken away again. */
export function openSkillMenu(o: {
  anchor: HTMLElement;
  toggle: HTMLElement;
  settings: C.PluginSettings;
  library: SkillLibrary;
  chosen: C.SkillRef[];
  onPreset(prompt: string): void;
  onSkill(skill: C.SkillInfo): void;
  onToggleFavorite(id: string): void;
  onSpace?(): void;
  onClose(): void;
}): Picker {
  let skills = o.library.known();
  let favorites = [...o.settings.favoriteSkills];

  const picker = openListPicker<Item>({
    anchor: o.anchor, toggle: o.toggle, settings: o.settings,
    label: 'Skills and quick questions', search: 'Search skills', list: 'Skills and quick questions',
    groups: (query) => skillGroups(skills, favorites, query).map((group) => ({
      ...group, items: group.items.map((item) => ({ ...item, selected: o.chosen.some((ref) => ref.id === item.skill?.id) })),
    })),
    nothing: (query) => `No skill matches “${query}”`,
    onPick: ({ prompt, skill }) => {
      if (prompt) o.onPreset(prompt);
      else if (skill) o.onSkill(skill);
    },
    onStar: ({ skill }) => {
      if (!skill) return;
      favorites = favorites.includes(skill.id) ? favorites.filter((id) => id !== skill.id) : [...favorites, skill.id];
      o.onToggleFavorite(skill.id);
    },
    onSpace: o.onSpace,
    onClose: o.onClose,
  });

  o.library.list().then((found) => {
    skills = found;
    picker.update();
  }, (e: unknown) => console.error('Side-Ask: could not list the skills', e));
  return picker;
}

const SOURCES: readonly { source: C.SkillInfo['source']; label: string }[] = [
  { source: 'built-in', label: 'Built in' }, { source: 'vault', label: 'In this vault' }, { source: 'local', label: 'On this computer' },
];

/** The skills with every word of the query in their name, description or origin. */
export function findSkills(skills: C.SkillInfo[], query: string): C.SkillInfo[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  return skills.filter((skill) => {
    const text = `${skill.name} ${skill.description} ${skill.origin}`.toLowerCase();
    return words.every((word) => text.includes(word));
  });
}

/** Makes a skill a favorite, or no longer one. */
export function starSkill(settings: Pick<C.PluginSettings, 'favoriteSkills'>, id: string): void {
  const rest = settings.favoriteSkills.filter((other) => other !== id);
  settings.favoriteSkills = rest.length < settings.favoriteSkills.length ? rest : [...rest, id];
}

/** Without a query, skills are grouped by where they are from. With one, the best match comes first. */
export function skillGroups(skills: C.SkillInfo[], favorites: string[], query: string): PickerGroup<Item>[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const isFavorite = (skill: C.SkillInfo): boolean => favorites.includes(skill.id);
  const toItem = (skill: C.SkillInfo): Item => ({
    id: skill.id, label: skill.name, skill, starred: isFavorite(skill),
    detail: [skill.chars > MAX_SKILL_CHARS && 'Long: only the first part is used.', skill.description].filter(Boolean).join(' '),
    title: skill.source === 'local' ? `${skill.description}\n${skill.origin}`.trim() : skill.description,
  });
  const presets: Item[] = PRESETS
    .filter(({ label }) => words.every((word) => label.toLowerCase().includes(word)))
    .map(({ id, label, prompt }) => ({ id, label, prompt, title: prompt }));

  const groups: PickerGroup<Item>[] = [{ id: 'presets', label: 'Quick questions', items: presets }];
  if (words.length > 0) {
    const rank = (skill: C.SkillInfo): number => {
      const name = skill.name.toLowerCase();
      const place = name.startsWith(words[0]!) ? 0 : words.every((word) => name.includes(word)) ? 1 : 2;
      return place * 2 + (isFavorite(skill) ? 0 : 1);
    };
    const found = findSkills(skills, query)
      .sort((a, b) => rank(a) - rank(b));                            // equal ones keep their order
    groups.push({ id: 'found', label: 'Skills', items: found.map(toItem) });
  } else {
    // In the order in which they were starred.
    groups.push({ id: 'favorites', label: 'Favorites', items: favorites.flatMap((id) => skills.filter((skill) => skill.id === id)).map(toItem) });
    for (const { source, label } of SOURCES) {
      groups.push({ id: source, label, items: skills.filter((skill) => skill.source === source && !isFavorite(skill)).map(toItem) });
    }
  }
  return groups.filter((group) => group.items.length > 0);
}

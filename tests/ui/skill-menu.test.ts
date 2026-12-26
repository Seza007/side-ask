import { describe, expect, it } from 'vitest';
import { MAX_SKILL_CHARS } from '../../src/contracts';
import type * as C from '../../src/contracts';
import { PRESETS } from '../../src/core/prompt';
import { skillGroups } from '../../src/ui/skill-menu';

const makeSkill = (overrides: Partial<C.SkillInfo> & { id: string; name: string }): C.SkillInfo => ({
  description: '',
  source: 'built-in',
  origin: 'Built in',
  chars: 100,
  ...overrides,
});

describe('skillGroups', () => {
  it('groups skills by source with favorites first and leaves empty groups out', () => {
    const builtIn = makeSkill({ id: 'built-in/quiz', name: 'Quiz me', source: 'built-in', description: 'Ask questions' });
    const localFav = makeSkill({ id: 'local/caveman', name: 'Caveman', source: 'local', origin: 'Claude Code', description: 'Short answers' });
    const builtInFav = makeSkill({ id: 'built-in/proof', name: 'Proof check', source: 'built-in', description: 'Check steps' });
    const vault = makeSkill({ id: 'vault/notes', name: 'Note helper', source: 'vault', origin: 'Side-Ask skills' });

    const groups = skillGroups([builtIn, localFav, builtInFav, vault], [localFav.id, 'missing/id', builtInFav.id], '');
    expect(groups.map((g) => ({ id: g.id, label: g.label, items: g.items.map((i) => i.id) }))).toEqual([
      { id: 'presets', label: 'Quick questions', items: PRESETS.map((p) => p.id) },
      { id: 'favorites', label: 'Favorites', items: [localFav.id, builtInFav.id] },
      { id: 'built-in', label: 'Built in', items: [builtIn.id] },
      { id: 'vault', label: 'In this vault', items: [vault.id] },
    ]);

    const favGroup = groups[1]!;
    expect(favGroup.items[0]).toMatchObject({
      id: localFav.id,
      label: 'Caveman',
      starred: true,
      detail: 'Short answers',
      title: 'Short answers\nClaude Code',
    });
    expect(groups[2]!.items[0]).toMatchObject({
      id: builtIn.id,
      starred: false,
      title: 'Ask questions',
    });
  });

  it('omits favorites and empty source groups when there are no skills', () => {
    const groups = skillGroups([], ['missing/id'], '   ');
    expect(groups.map((g) => g.id)).toEqual(['presets']);
  });

  it('notes when a skill is longer than the character limit', () => {
    const atLimit = makeSkill({ id: 's/limit', name: 'At limit', chars: MAX_SKILL_CHARS, description: 'Exact' });
    const overLimit = makeSkill({ id: 's/over', name: 'Over limit', chars: MAX_SKILL_CHARS + 1, description: 'Cut' });
    const overEmpty = makeSkill({ id: 's/empty', name: 'Over empty', chars: MAX_SKILL_CHARS + 1, description: '' });

    const items = skillGroups([atLimit, overLimit, overEmpty], [], '').find((g) => g.id === 'built-in')!.items;
    expect(items.map((i) => i.detail)).toEqual([
      'Exact',
      'Long: only the first part is used. Cut',
      'Long: only the first part is used.',
    ]);
  });

  it('ranks search matches by prefix, all words in name, other fields, and favorites', () => {
    const inDesc = makeSkill({ id: 's/desc', name: 'Other', description: 'alpha beta', source: 'local', origin: 'Codex' });
    const inDescFav = makeSkill({ id: 's/desc-fav', name: 'Another', description: 'beta', origin: 'alpha' });
    const inName = makeSkill({ id: 's/name', name: 'My alpha beta skill' });
    const inNameFav = makeSkill({ id: 's/name-fav', name: 'Your beta alpha skill' });
    const prefix = makeSkill({ id: 's/prefix', name: 'Alpha beta start' });
    const prefixFav = makeSkill({ id: 's/prefix-fav', name: 'Alpha beta fav' });
    const prefixTie = makeSkill({ id: 's/prefix-tie', name: 'Alpha beta second' });
    const miss = makeSkill({ id: 's/miss', name: 'Alpha only', description: 'nothing else' });

    const groups = skillGroups(
      [inDesc, inDescFav, inName, inNameFav, prefix, prefixFav, prefixTie, miss],
      [inDescFav.id, inNameFav.id, prefixFav.id],
      'ALPHA beta',
    );
    expect(groups.map((g) => ({ id: g.id, label: g.label, items: g.items.map((i) => i.id) }))).toEqual([
      {
        id: 'found',
        label: 'Skills',
        items: [prefixFav.id, prefix.id, prefixTie.id, inNameFav.id, inName.id, inDescFav.id, inDesc.id],
      },
    ]);
  });

  it('filters quick questions and skills together during search and returns empty when nothing matches', () => {
    const s = makeSkill({ id: 's/1', name: 'Step guide', description: 'Walks through' });
    const found = skillGroups([s], [], 'STEP');
    expect(found.map((g) => ({ id: g.id, items: g.items.map((i) => i.id) }))).toEqual([
      { id: 'presets', items: ['step-by-step'] },
      { id: 'found', items: ['s/1'] },
    ]);
    expect(skillGroups([s], [], 'nonexistent')).toEqual([]);
  });
});

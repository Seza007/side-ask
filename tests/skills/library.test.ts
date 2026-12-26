import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BUILT_IN_SKILLS } from '../../src/skills/built-in';
import { SkillLibrary } from '../../src/skills/library';
import type { VaultFiles } from '../../src/skills/library';

const yaml = (text: string): unknown => Object.fromEntries(text.split('\n').map((line) => line.split(/: (.*)/s).slice(0, 2)));
const skill = (name: string, body: string, description = `About ${name}`): string => `---\nname: ${name}\ndescription: ${description}\n---\n${body}\n`;

let home: string;
beforeEach(async () => { home = await mkdtemp(path.join(tmpdir(), 'side-ask-skills-')); });
afterEach(() => rm(home, { recursive: true, force: true }));

const put = async (file: string, text: string): Promise<string> => {
  const full = path.join(home, file);
  await mkdir(path.dirname(full), { recursive: true });
  await writeFile(full, text);
  return full;
};

function setup(notes: Record<string, string> = {}) {
  const vault: VaultFiles = {
    exists: async (folder) => Object.keys(notes).some((file) => file.startsWith(`${folder}/`)),
    list: async (folder) => {
      const inside = Object.keys(notes).filter((file) => file.startsWith(`${folder}/`)).map((file) => file.slice(folder.length + 1));
      return {
        files: inside.filter((file) => !file.includes('/')).map((file) => `${folder}/${file}`),
        folders: [...new Set(inside.filter((file) => file.includes('/')).map((file) => `${folder}/${file.split('/')[0]}`))],
      };
    },
    read: async (file) => notes[file]!,
  };
  const settings = { skillsFolder: 'Skills', useLocalSkills: true };
  return { notes, settings, library: new SkillLibrary({ home, settings: () => settings, vault, parseYaml: yaml }) };
}
const own = (list: { source: string; name: string }[]): string[] => list.filter((s) => s.source !== 'built-in').map((s) => s.name);

describe('SkillLibrary', () => {
  it('offers the built-in skills when there is nothing else', async () => {
    const { library } = setup();
    expect(library.known()).toEqual([]);
    const list = await library.list();
    expect(list.map((s) => s.name).sort()).toEqual(BUILT_IN_SKILLS.map((s) => s.name).sort());
    expect(library.known()).toEqual(list);
    expect(await library.instructions({ id: 'built-in/quiz-me', name: 'Quiz me' })).toContain('one question at a time');
  });

  it('reads notes and folders of the vault', async () => {
    const { library } = setup({
      'Skills/My way.md': 'Explain with a drawing.', 'Skills/pic.png': '', 'Skills/lab/SKILL.md': skill('lab-report', 'Write it.'), 'Skills/empty.md': '', 'Skills/misc/notes.md': 'no',
    });
    const list = await library.list();
    expect(own(list)).toEqual(['lab-report', 'My way']);
    expect(list.find((s) => s.name === 'My way')).toEqual({ id: 'vault/my-way', name: 'My way', description: '', source: 'vault', origin: 'Skills', chars: 23 });
  });

  it('finds the skills of the tools on this computer, however deep they are', async () => {
    await put('.claude/skills/apple-design/SKILL.md', skill('apple-design', 'x'));
    await put('.claude/skills/apple-design/extras/inner/SKILL.md', skill('inner', 'belongs to apple-design'));
    await put('.claude/skills/.trash/old/SKILL.md', skill('old', 'x'));
    await put('.codex/skills/.system/creator/SKILL.md', skill('creator', 'x'));
    await put('.codex/skills/extras/student-learning/recall/SKILL.md', skill('recall', 'x'));
    await put('.agents/skills/council/SKILL.md', skill('council', 'x'));
    await put('.claude/plugins/synced/account/id/skills/math/proofs/SKILL.md', skill('proofs', 'x'));
    const list = await setup().library.list();
    expect(own(list)).toEqual(['apple-design', 'council', 'creator', 'proofs', 'recall']);
    expect(list.find((s) => s.name === 'recall')).toMatchObject({ id: 'local/recall', origin: 'Codex', description: 'About recall' });
  });

  it('takes only the installed version of a plugin', async () => {
    const folder = path.dirname(path.dirname(path.dirname(await put('.claude/plugins/cache/shop/caveman/2.0/skills/brief/SKILL.md', skill('brief', 'new')))));
    await put('.claude/plugins/cache/shop/caveman/1.0/skills/brief-old/SKILL.md', skill('brief-old', 'x'));
    await put('.claude/plugins/marketplaces/shop/other/skills/ad/SKILL.md', skill('ad', 'x'));
    await put('.claude/plugins/installed_plugins.json', JSON.stringify({ version: 2, plugins: { 'caveman@shop': [{ installPath: folder }], 'odd@shop': [null, { installPath: 5 }] } }));
    const list = await setup().library.list();
    expect(list.filter((s) => s.source === 'local')).toEqual([expect.objectContaining({ id: 'local/brief', origin: 'caveman plugin' })]);
  });

  it('prefers the skill of the vault, then the one of this computer', async () => {
    await put('.claude/skills/quiz/SKILL.md', skill('quiz-me', 'local'));
    await put('.codex/skills/quiz/SKILL.md', skill('Quiz Me', 'codex'));
    const { library, notes } = setup({ 'Skills/Quiz me.md': 'vault' });
    const quizzes = async () => (await library.list()).filter((s) => /quiz/i.test(s.name)).map((s) => s.id);
    expect(await quizzes()).toEqual(['vault/quiz-me']);
    // An old question still finds the skill when it now comes from another place.
    expect(await library.instructions({ id: 'local/quiz-me', name: 'quiz-me' })).toBe('vault');
    delete notes['Skills/Quiz me.md'];
    expect(await quizzes()).toEqual(['local/quiz-me']);
    expect(await library.instructions({ id: 'vault/quiz-me', name: 'Quiz me' })).toBe('local');
  });

  it('leaves out this computer when told to, also for a skill that was in use', async () => {
    await put('.claude/skills/teach/SKILL.md', skill('teach', 'x'));
    const { library, settings } = setup();
    expect(await library.instructions({ id: 'local/teach', name: 'teach' })).toBe('x');
    settings.useLocalSkills = false;
    expect(own(await library.list())).toEqual([]);
    expect(await library.instructions({ id: 'local/teach', name: 'teach' })).toBeNull();
  });

  it('reads a skill again each time, and looks for it when it has moved', async () => {
    const file = await put('.claude/skills/teach/SKILL.md', skill('teach', 'one'));
    const { library } = setup();
    const ref = { id: 'local/teach', name: 'teach' };
    expect(await library.instructions(ref)).toBe('one');
    await writeFile(file, skill('teach', 'two'));
    expect(await library.instructions(ref)).toBe('two');
    await rm(path.dirname(file), { recursive: true });
    await put('.claude/skills/new-place/SKILL.md', skill('teach', 'three'));
    expect(await library.instructions(ref)).toBe('three');
    await rm(path.join(home, '.claude'), { recursive: true });
    expect(await library.instructions(ref)).toBeNull();
  });

  it('survives links in a circle and counts a linked skill once', async () => {
    await put('.agents/skills/council/SKILL.md', skill('council', 'x'));
    await mkdir(path.join(home, '.claude/skills'), { recursive: true });
    await symlink(path.join(home, '.agents/skills/council'), path.join(home, '.claude/skills/council'));
    await symlink(path.join(home, '.claude/skills'), path.join(home, '.claude/skills/loop'));
    const list = await setup().library.list();
    expect(list.filter((s) => s.source === 'local')).toEqual([expect.objectContaining({ name: 'council', origin: 'Claude Code' })]);
  });

  it('shares one look at the disk, and starts another when the settings change meanwhile', async () => {
    await put('.claude/skills/teach/SKILL.md', skill('teach', 'x'));
    const { library, settings } = setup();
    const first = library.list();
    expect(library.list()).toBe(first);
    settings.useLocalSkills = false;
    const second = library.list();
    expect(second).not.toBe(first);
    await Promise.all([first, second]);
    expect(own(library.known())).toEqual([]);
  });

  it('still offers the others when the folder of the vault cannot be read', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const vault = { exists: () => Promise.reject(new Error('no')), list: vi.fn(), read: vi.fn() };
    const library = new SkillLibrary({ home, settings: () => ({ skillsFolder: 'S', useLocalSkills: true }), vault, parseYaml: yaml });
    expect(await library.list()).toHaveLength(BUILT_IN_SKILLS.length);
    expect(log).toHaveBeenCalled();
    log.mockRestore();
  });
});

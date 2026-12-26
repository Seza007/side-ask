import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import type * as C from '../contracts';
import { capSkill, parseSkillFile, skillKey } from '../core/skill-file';
import type { SkillFile } from '../core/skill-file';
import { BUILT_IN_SKILLS } from './built-in';

const SKILL_FILE = 'SKILL.md';
const SKIP = new Set(['node_modules', '.git', '.trash']);
const MAX_DEPTH = 6;
const MAX_FOLDERS = 5000;               // a link in a skill folder can lead anywhere
const MAX_FILE_BYTES = 1_000_000;
const READERS = 16;
const ORDER: Readonly<Record<C.SkillInfo['source'], number>> = { 'built-in': 0, vault: 1, local: 2 };

/** The part of Obsidian's DataAdapter that is needed here. Paths are relative to the vault. */
export interface VaultFiles {
  exists(path: string): Promise<boolean>;
  list(path: string): Promise<{ files: string[]; folders: string[] }>;
  read(path: string): Promise<string>;
}

export interface SkillLibraryDeps {
  home: string;
  settings(): Pick<C.PluginSettings, 'skillsFolder' | 'useLocalSkills'>;
  vault: VaultFiles;
  parseYaml(yaml: string): unknown;
}

interface Entry { info: C.SkillInfo; read(): Promise<SkillFile | null> }
interface Root { folder: string; origin: string }

/**
 * Finds skills when somebody asks for them, never when Obsidian starts. It remembers names only:
 * a skill is read again each time it is used, so an edit counts at once.
 */
export class SkillLibrary {
  private readonly deps: SkillLibraryDeps;
  private entries = new Map<string, Entry>();                        // by id
  private scan: { key: string; result: Promise<C.SkillInfo[]> } | null = null;

  constructor(deps: SkillLibraryDeps) {
    this.deps = deps;
  }

  /** What the last look at the disk found. Empty before the first one. */
  known(): C.SkillInfo[] {
    return [...this.entries.values()].map((entry) => entry.info);
  }

  /** Looks at the disk again. Calls at the same time share one look. */
  list(): Promise<C.SkillInfo[]> {
    const { skillsFolder, useLocalSkills } = this.deps.settings();
    const key = JSON.stringify([skillsFolder, useLocalSkills]);
    if (this.scan?.key === key) return this.scan.result;
    const scan = { key, result: this.collect(skillsFolder, useLocalSkills).then((entries) => {
      if (this.scan === scan) this.entries = entries;                // a setting may have changed meanwhile
      return [...entries.values()].map((entry) => entry.info);
    }).finally(() => {
      if (this.scan === scan) this.scan = null;
    }) };
    this.scan = scan;
    return scan.result;
  }

  /** The instructions of a skill, cut to what may be sent. Null if the skill is gone. */
  async instructions(ref: C.SkillRef): Promise<string | null> {
    for (const again of [false, true]) {
      if (again || this.entries.size === 0) await this.list();       // an update may have moved the file
      const file = await this.find(ref)?.read().catch(() => null);
      if (file) return capSkill(file.body);
    }
    return null;
  }

  /** The same skill can come from another place now, for example after it was copied into the vault. */
  private find(ref: C.SkillRef): Entry | undefined {
    const key = skillKey(ref.name);
    return this.entries.get(ref.id) ?? [...this.entries.values()].find((entry) => skillKey(entry.info.name) === key);
  }

  private async collect(folder: string, local: boolean): Promise<Map<string, Entry>> {
    const found = [...await this.vaultSkills(folder), ...(local ? await this.localSkills() : []), ...builtInSkills()];
    // Of several with one name, the first counts: the user's own before those that came with a tool.
    const unique = new Map<string, Entry>();
    for (const entry of found) {
      const key = skillKey(entry.info.name);
      if (!unique.has(key)) unique.set(key, entry);
    }
    const sorted = [...unique.values()].sort((a, b) => ORDER[a.info.source] - ORDER[b.info.source] || a.info.name.localeCompare(b.info.name));
    return new Map(sorted.map((entry) => [entry.info.id, entry]));
  }

  // ----------------------------------------------------------------------------------- the vault

  /** Every note in the folder is a skill, and so is every folder in it with a SKILL.md. */
  private async vaultSkills(folder: string): Promise<Entry[]> {
    const { vault, parseYaml } = this.deps;
    try {
      if (!(await vault.exists(folder))) return [];
      const { files, folders } = await vault.list(folder);
      const notes = files.filter((file) => /\.md$/i.test(file)).map((file) => ({ file, name: path.posix.basename(file).replace(/\.md$/i, '') }));
      const inFolders = await Promise.all(folders.map(async (sub) => {
        const file = (await vault.list(sub)).files.find((f) => path.posix.basename(f) === SKILL_FILE);
        return file ? [{ file, name: path.posix.basename(sub) }] : [];
      }));
      return await toEntries([...notes, ...inFolders.flat()].map(({ file, name }) => ({
        source: 'vault' as const, origin: folder, read: async () => parseSkillFile(await vault.read(file), name, parseYaml),
      })));
    } catch (e) {
      console.error('Side-Ask: could not read the skills folder of the vault', e);
      return [];
    }
  }

  // -------------------------------------------------------------------------------- this computer

  private async localSkills(): Promise<Entry[]> {
    const { home, parseYaml } = this.deps;
    const claude = path.join(home, '.claude');
    const roots: Root[] = [
      { folder: path.join(claude, 'skills'), origin: 'Claude Code' },
      { folder: path.join(home, '.agents', 'skills'), origin: 'Agents' },
      { folder: path.join(home, '.codex', 'skills'), origin: 'Codex' },
      ...await pluginFolders(claude),
      { folder: path.join(claude, 'plugins', 'synced'), origin: 'Claude plugin' },
    ];
    const walk = { seen: new Set<string>(), left: MAX_FOLDERS };
    const files: { file: string; origin: string }[] = [];
    // One root after the other, so that a skill linked from two of them always belongs to the first.
    for (const { folder, origin } of roots) {
      for (const file of await findSkillFiles(folder, MAX_DEPTH, walk)) files.push({ file, origin });
    }
    return toEntries(files.map(({ file, origin }) => ({
      source: 'local' as const, origin, read: async () => {
        const info = await stat(file);
        if (!info.isFile() || info.size > MAX_FILE_BYTES) return null;                 // reading a pipe would never end
        return parseSkillFile(await readFile(file, 'utf8'), path.basename(path.dirname(file)), parseYaml);
      },
    })));
  }
}

function builtInSkills(): Entry[] {
  return BUILT_IN_SKILLS.map((skill) => ({
    info: describe(skill, 'built-in', 'Side-Ask'),
    read: () => Promise.resolve({ ...skill }),
  }));
}

function describe({ name, description, body }: SkillFile, source: C.SkillInfo['source'], origin: string): C.SkillInfo {
  return { id: `${source}/${skillKey(name)}`, name, description, source, origin, chars: body.length };
}

/** Reads each file once for its name. One that cannot be read is left out. */
async function toEntries(files: { source: C.SkillInfo['source']; origin: string; read(): Promise<SkillFile | null> }[]): Promise<Entry[]> {
  const entries = new Array<Entry | null>(files.length).fill(null);
  let next = 0;
  const reader = async (): Promise<void> => {
    while (next < files.length) {
      const n = next++;
      const { source, origin, read } = files[n]!;
      const file = await read().catch(() => null);
      if (file) entries[n] = { info: describe(file, source, origin), read };
    }
  };
  await Promise.all(Array.from({ length: Math.min(READERS, files.length) }, reader));
  return entries.filter((entry) => entry !== null);
}

/** Folders with a SKILL.md. Whatever is inside such a folder belongs to that skill. */
async function findSkillFiles(folder: string, depth: number, walk: { seen: Set<string>; left: number }): Promise<string[]> {
  if (walk.left-- <= 0) return [];
  try {
    const real = await realpath(folder);
    if (walk.seen.has(real)) return [];
    walk.seen.add(real);
    const items = await readdir(folder, { withFileTypes: true });
    if (items.some((item) => item.name === SKILL_FILE && !item.isDirectory())) return [path.join(folder, SKILL_FILE)];
    if (depth === 0) return [];
    const inside = items.filter((item) => (item.isDirectory() || item.isSymbolicLink()) && !SKIP.has(item.name));
    return (await Promise.all(inside.map((item) => findSkillFiles(path.join(folder, item.name), depth - 1, walk)))).flat();
  } catch {
    return [];                          // it does not exist, is a file, or may not be read
  }
}

/** Claude Code keeps old versions of plugins and whole marketplaces on disk. This list names the ones in use. */
async function pluginFolders(claude: string): Promise<Root[]> {
  try {
    const list = JSON.parse(await readFile(path.join(claude, 'plugins', 'installed_plugins.json'), 'utf8')) as { plugins?: Record<string, unknown> } | null;
    return Object.entries(list?.plugins ?? {}).flatMap(([id, installs]) => [installs].flat().flatMap((install) => {
      const at = (install as { installPath?: unknown } | null)?.installPath;
      return typeof at === 'string' && path.isAbsolute(at) ? [{ folder: path.join(at, 'skills'), origin: `${id.split('@')[0]} plugin` }] : [];
    }));
  } catch {
    return [];
  }
}

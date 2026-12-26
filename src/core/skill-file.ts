import { MAX_SKILL_CHARS } from '../contracts';

export interface SkillFile { name: string; description: string; body: string }

const FRONT_MATTER = /^\uFEFF?---[ \t]*\r?\n(?:([\s\S]*?)\r?\n)?---[ \t]*(?:\r?\n|$)/;
const MAX_NAME = 80;
const MAX_DESCRIPTION = 600;

/**
 * Reads a skill: Markdown with optional front matter, as Claude Code and Codex use it.
 * Null if it has no instructions, or says that people should not start it themselves.
 * `parseYaml` is passed in because this folder does not know Obsidian.
 */
export function parseSkillFile(text: string, fallbackName: string, parseYaml: (yaml: string) => unknown): SkillFile | null {
  const match = FRONT_MATTER.exec(text);
  const body = text.slice(match?.[0].length ?? 0).replace(/^\uFEFF/, '').trim();
  const fields = readFrontMatter(match?.[1] ?? '', parseYaml);
  if (!body || String(fields['user-invocable']).toLowerCase() === 'false') return null;
  return {
    name: oneLine(fields.name, MAX_NAME) || oneLine(fallbackName, MAX_NAME) || 'Skill',
    description: oneLine(fields.description, MAX_DESCRIPTION),
    body,
  };
}

/** Skills with the same key are the same skill, wherever they come from. */
export function skillKey(name: string): string {
  return name.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '') || 'skill';
}

/** What is sent of a skill: whole lines, up to the limit. */
export function capSkill(body: string): string {
  if (body.length <= MAX_SKILL_CHARS) return body;
  const cut = body.slice(0, MAX_SKILL_CHARS);
  const line = cut.lastIndexOf('\n');
  return `${(line > 0 ? cut.slice(0, line) : cut).trimEnd()}\n\n[the rest of this skill was left out because of its length]`;
}

function readFrontMatter(yaml: string, parseYaml: (yaml: string) => unknown): Record<string, unknown> {
  if (!yaml.trim()) return {};
  try {
    const parsed = parseYaml(yaml);
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch {
    // Often only a colon in a description without quotes. Other tools accept that.
  }
  return readFields(yaml);
}

/** The top-level fields of front matter that is not valid YAML. */
function readFields(yaml: string): Record<string, string> {
  const fields: Record<string, string> = {};
  let key = '';
  for (const line of yaml.split(/\r?\n/)) {
    const match = /^([\w-]+):(?:[ \t]+(.*))?$/.exec(line);
    if (match) {
      key = match[1]!;
      const value = (match[2] ?? '').trim();
      fields[key] = /^[>|][-+\d]*$/.test(value) ? '' : value;
    } else if (key && /^\s+\S/.test(line)) {
      fields[key] = `${fields[key]} ${line.trim()}`.trim();
    }
  }
  for (const [name, value] of Object.entries(fields)) fields[name] = value.replace(/^(["'])([\s\S]*)\1$/, '$2');
  return fields;
}

function oneLine(value: unknown, max: number): string {
  if (typeof value !== 'string' && typeof value !== 'number') return '';
  const line = String(value).replace(/\s+/g, ' ').trim();
  return line.length > max ? `${line.slice(0, max).trimEnd()}…` : line;
}

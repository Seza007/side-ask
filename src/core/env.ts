import { PROFILE_ENV_BY_KIND } from '../contracts';
import type * as C from '../contracts';

const API_KEY_ENV_NAMES = [
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'OPENAI_API_KEY',
  'CODEX_API_KEY',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'COMMAND_CODE_API_KEY',
] as const;

function trimTrailingSeparators(path: string, platform: string): string {
  if (platform === 'win32') {
    const trimmed = path.replace(/\\+$/, '');
    if (trimmed === '') return '\\';
    if (/^[A-Za-z]:$/.test(trimmed)) return trimmed + '\\';
    return trimmed;
  }
  if (path.length <= 1) return path;
  const trimmed = path.replace(/\/+$/, '');
  return trimmed === '' ? '/' : trimmed;
}

function normalizeDir(raw: string, platform: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  return trimTrailingSeparators(trimmed, platform);
}

function joinDir(base: string, segments: string[], sep: string): string {
  let trimmed = base.trim();
  while (trimmed.length > 1 && trimmed.endsWith(sep)) {
    trimmed = trimmed.slice(0, -1);
  }
  if (trimmed === '' || trimmed === sep) return sep + segments.join(sep);
  return [trimmed, ...segments].join(sep);
}

function parseSemver(version: string): [number, number, number] {
  const match = version.trim().replace(/^v/i, '').match(/^(\d+)(?:\.(\d+))?(?:\.(\d+))?/);
  if (!match) return [0, 0, 0];
  return [Number(match[1] ?? 0), Number(match[2] ?? 0), Number(match[3] ?? 0)];
}

function compareSemverDesc(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  for (let i = 0; i < 3; i++) {
    const diff = (pb[i] ?? 0) - (pa[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

export function buildPath(i: {
  envPath?: string;
  home: string;
  platform: string;
  extra: string[];
  nvmVersions: string[];
}): string[] {
  const platform = i.platform;
  const sep = platform === 'win32' ? '\\' : '/';
  const pathSep = platform === 'win32' ? ';' : ':';
  const out: string[] = [];
  const seen = new Set<string>();

  const add = (raw: string | undefined | null): void => {
    if (typeof raw !== 'string') return;
    const normalized = normalizeDir(raw, platform);
    if (!normalized) return;
    const key = platform === 'win32' ? normalized.toLowerCase() : normalized;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(normalized);
  };

  for (const entry of i.extra ?? []) add(entry);

  const home = normalizeDir(i.home ?? '', platform);
  if (home) {
    add(joinDir(home, ['.local', 'bin'], sep));
    add(joinDir(home, ['.opencode', 'bin'], sep));
    add(joinDir(home, ['.t3', 'bin'], sep));
    add(joinDir(home, ['.bun', 'bin'], sep));
    add(joinDir(home, ['.npm-global', 'bin'], sep));
    add(joinDir(home, ['.volta', 'bin'], sep));
  }

  const versions = Array.from(
    new Set((i.nvmVersions ?? []).map((v) => (typeof v === 'string' ? v.trim() : '')).filter(Boolean)),
  ).sort(compareSemverDesc);
  if (home) {
    for (const version of versions) {
      add(joinDir(home, ['.nvm', 'versions', 'node', version, 'bin'], sep));
    }
  }

  add('/opt/homebrew/bin');
  add('/usr/local/bin');
  add('/usr/bin');

  if (typeof i.envPath === 'string' && i.envPath.length > 0) {
    for (const entry of i.envPath.split(pathSep)) add(entry);
  }

  return out;
}

function joinBinary(dir: string, name: string): string {
  let sep = '/';
  if (dir.includes('\\')) sep = '\\';
  else if (dir.includes('/')) sep = '/';
  else if (/^[A-Za-z]:/.test(dir)) sep = '\\';
  const trimmed = dir.replace(/[\\/]+$/, '');
  if (trimmed === '') return sep + name;
  return `${trimmed}${sep}${name}`;
}

export function findBinary(names: string[], dirs: string[], isExec: (p: string) => boolean): string | null {
  for (const dir of dirs ?? []) {
    if (typeof dir !== 'string' || dir.length === 0) continue;
    for (const name of names ?? []) {
      if (typeof name !== 'string' || name.length === 0) continue;
      const candidate = joinBinary(dir, name);
      if (isExec(candidate)) return candidate;
    }
  }
  return null;
}

export function childEnv(i: {
  base: NodeJS.ProcessEnv;
  sub: C.Subscription;
  path: string[];
  secrets: Record<string, string>;
  platform: string;
}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...(i.base ?? {}) };

  const isWin = i.platform === 'win32';
  const apiKeySet = new Set(API_KEY_ENV_NAMES.map((k) => (isWin ? k.toLowerCase() : k)));

  for (const key of Object.keys(env)) {
    const cmp = isWin ? key.toLowerCase() : key;
    if (
      cmp === (isWin ? 'electron_run_as_node' : 'ELECTRON_RUN_AS_NODE') ||
      cmp === (isWin ? 'claudecode' : 'CLAUDECODE') ||
      cmp.startsWith(isWin ? 'claude_code_' : 'CLAUDE_CODE_') ||
      cmp.startsWith(isWin ? 't3code_' : 'T3CODE_')
    ) {
      delete env[key];
      continue;
    }
    if (!i.sub.inheritApiKeyEnv && apiKeySet.has(cmp)) {
      delete env[key];
    }
  }

  const pathSep = i.platform === 'win32' ? ';' : ':';
  if (i.platform === 'win32') {
    for (const key of Object.keys(env)) {
      if (key !== 'PATH' && key.toLowerCase() === 'path') delete env[key];
    }
  }
  env.PATH = (i.path ?? []).join(pathSep);

  const spec = PROFILE_ENV_BY_KIND[i.sub.kind];
  const profileHome =
    typeof i.sub.profileHome === 'string' && i.sub.profileHome.length > 0
      ? i.sub.profileHome
      : undefined;
  if (profileHome && spec) {
    env[spec.name] = profileHome;
    if (spec.redirectXdg) {
      const sep = i.platform === 'win32' ? '\\' : '/';
      const home = normalizeDir(profileHome, i.platform);
      env.XDG_CONFIG_HOME = joinDir(home, ['.config'], sep);
      env.XDG_DATA_HOME = joinDir(home, ['.local', 'share'], sep);
      env.XDG_STATE_HOME = joinDir(home, ['.local', 'state'], sep);
      env.XDG_CACHE_HOME = joinDir(home, ['.cache'], sep);
    }
  }

  const secrets = i.secrets ?? {};
  for (const entry of i.sub.env ?? []) {
    if (!entry || typeof entry.name !== 'string' || entry.name.length === 0) continue;
    let value: string | undefined;
    if (typeof entry.secretId === 'string' && entry.secretId.length > 0) {
      value = Object.prototype.hasOwnProperty.call(secrets, entry.secretId)
        ? secrets[entry.secretId]
        : undefined;
    } else {
      value = entry.value;
    }
    if (value === undefined || value === '') continue;
    env[entry.name] = value;
  }

  return env;
}

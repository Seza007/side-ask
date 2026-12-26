import { describe, expect, it } from 'vitest';
import type * as C from '../../src/contracts';
import { buildPath, childEnv, findBinary } from '../../src/core/env';

function sub(overrides: Partial<C.Subscription> & { kind: C.ProviderKind }): C.Subscription {
  return {
    id: 's1',
    label: 'Sub',
    enabled: true,
    env: [],
    extraArgs: [],
    inheritApiKeyEnv: false,
    loadUserConfig: false,
    manualModels: [],
    models: [],
    ...overrides,
  };
}

describe('buildPath', () => {
  it('returns the Plan Section 4 order and deduplicates entries', () => {
    const path = buildPath({
      envPath: '/usr/bin:/opt/custom:/bin',
      home: '/home/me',
      platform: 'linux',
      extra: ['/opt/custom', '/home/me/.local/bin'],
      nvmVersions: ['v18.2.0', 'v20.11.0', 'v8.17.0'],
    });
    expect(path).toEqual([
      '/opt/custom',
      '/home/me/.local/bin',
      '/home/me/.opencode/bin',
      '/home/me/.t3/bin',
      '/home/me/.bun/bin',
      '/home/me/.npm-global/bin',
      '/home/me/.volta/bin',
      '/home/me/.nvm/versions/node/v20.11.0/bin',
      '/home/me/.nvm/versions/node/v18.2.0/bin',
      '/home/me/.nvm/versions/node/v8.17.0/bin',
      '/opt/homebrew/bin',
      '/usr/local/bin',
      '/usr/bin',
      '/bin',
    ]);
  });

  it('sorts nvm versions numerically, not lexically', () => {
    const path = buildPath({
      home: '/h',
      platform: 'linux',
      extra: [],
      nvmVersions: ['9.0.0', 'v20.0.0', 'v100.1.2', 'v20.0.0'],
    });
    expect(path.filter((p) => p.includes('/.nvm/'))).toEqual([
      '/h/.nvm/versions/node/v100.1.2/bin',
      '/h/.nvm/versions/node/v20.0.0/bin',
      '/h/.nvm/versions/node/9.0.0/bin',
    ]);
  });

  it('uses the passed home without normalizing trailing separators into duplicates', () => {
    const path = buildPath({
      home: '/home/me/',
      platform: 'darwin',
      extra: ['/home/me/.local/bin/'],
      nvmVersions: [],
      envPath: '/usr/local/bin/:/opt/homebrew/bin',
    });
    expect(path[0]).toBe('/home/me/.local/bin');
    expect(path.filter((p) => p === '/home/me/.local/bin')).toHaveLength(1);
    expect(path.filter((p) => p === '/opt/homebrew/bin')).toHaveLength(1);
    expect(path).not.toContain('/usr/local/bin/');
  });

  it('splits inherited PATH with semicolons on win32', () => {
    const path = buildPath({
      envPath: 'C:\\Windows;C:\\Tools;C:\\Windows',
      home: 'C:\\Users\\me',
      platform: 'win32',
      extra: [],
      nvmVersions: ['v20.1.0'],
    });
    expect(path).toContain('C:\\Users\\me\\.local\\bin');
    expect(path).toContain('C:\\Users\\me\\.nvm\\versions\\node\\v20.1.0\\bin');
    expect(path).toContain('C:\\Windows');
    expect(path).toContain('C:\\Tools');
    expect(path).not.toContain('C:\\Windows;C:\\Tools');
  });

  it('handles missing envPath and empty extra lists', () => {
    const path = buildPath({
      home: '/home/me',
      platform: 'linux',
      extra: [],
      nvmVersions: [],
    });
    expect(path).toEqual([
      '/home/me/.local/bin',
      '/home/me/.opencode/bin',
      '/home/me/.t3/bin',
      '/home/me/.bun/bin',
      '/home/me/.npm-global/bin',
      '/home/me/.volta/bin',
      '/opt/homebrew/bin',
      '/usr/local/bin',
      '/usr/bin',
    ]);
  });
});

describe('findBinary', () => {
  it('returns the first matching path in dir then name order', () => {
    const exec = new Set(['/a/claude.cmd', '/b/claude']);
    const found = findBinary(['claude', 'claude.cmd'], ['/a', '/b'], (p) => exec.has(p));
    expect(found).toBe('/a/claude.cmd');
  });

  it('checks directories in order before later directories', () => {
    const found = findBinary(
      ['codex', 'codex.cmd'],
      ['/first', '/second'],
      (p) => p === '/first/codex.cmd' || p === '/second/codex',
    );
    expect(found).toBe('/first/codex.cmd');
  });

  it('returns null when nothing matches and skips empty entries', () => {
    const checked: string[] = [];
    const found = findBinary(['a', 'b'], ['', '/x', '/y'], (p) => {
      checked.push(p);
      return false;
    });
    expect(found).toBeNull();
    expect(checked).toEqual(['/x/a', '/x/b', '/y/a', '/y/b']);
  });

  it('joins Windows directories with backslashes', () => {
    const found = findBinary(['codex.cmd'], ['C:\\Users\\me\\AppData\\npm'], (p) => {
      expect(p).toBe('C:\\Users\\me\\AppData\\npm\\codex.cmd');
      return true;
    });
    expect(found).toBe('C:\\Users\\me\\AppData\\npm\\codex.cmd');
  });
});

describe('childEnv', () => {
  it('clones base, strips runner markers, and does not mutate base', () => {
    const base: NodeJS.ProcessEnv = {
      ELECTRON_RUN_AS_NODE: '1',
      CLAUDECODE: '1',
      CLAUDE_CODE_ENTRYPOINT: 'cli',
      T3CODE_HOME: '/tmp/t3',
      KEEP: 'yes',
      PATH: '/old',
    };
    const env = childEnv({ base, sub: sub({ kind: 'claude' }), path: ['/new'], secrets: {}, platform: 'linux' });
    expect(env).toEqual({ KEEP: 'yes', PATH: '/new' });
    expect(base.ELECTRON_RUN_AS_NODE).toBe('1');
    expect(base.CLAUDECODE).toBe('1');
    expect(base.CLAUDE_CODE_ENTRYPOINT).toBe('cli');
  });

  it('removes API key variables unless inheritApiKeyEnv is true', () => {
    const base: NodeJS.ProcessEnv = {
      ANTHROPIC_API_KEY: 'a',
      ANTHROPIC_AUTH_TOKEN: 'b',
      OPENAI_API_KEY: 'c',
      CODEX_API_KEY: 'd',
      GEMINI_API_KEY: 'e',
      GOOGLE_API_KEY: 'f',
      COMMAND_CODE_API_KEY: 'g',
      KEEP: 'yes',
    };
    const stripped = childEnv({
      base,
      sub: sub({ kind: 'codex', inheritApiKeyEnv: false }),
      path: [],
      secrets: {},
      platform: 'linux',
    });
    expect(stripped).toEqual({ KEEP: 'yes', PATH: '' });

    const inherited = childEnv({
      base,
      sub: sub({ kind: 'codex', inheritApiKeyEnv: true }),
      path: [],
      secrets: {},
      platform: 'linux',
    });
    expect(inherited).toEqual({ ...base, PATH: '' });
  });

  it('joins PATH with : on posix and ; on win32', () => {
    const posix = childEnv({ base: {}, sub: sub({ kind: 'claude' }), path: ['/a', '/b'], secrets: {}, platform: 'linux' });
    expect(posix.PATH).toBe('/a:/b');

    const win = childEnv({ base: {}, sub: sub({ kind: 'claude' }), path: ['C:\\a', 'C:\\b'], secrets: {}, platform: 'win32' });
    expect(win.PATH).toBe('C:\\a;C:\\b');
  });

  it('sets the profile variable only, without XDG, for CLIs without redirectXdg', () => {
    const claude = childEnv({
      base: { HOME: '/home/me' },
      sub: sub({ kind: 'claude', profileHome: '/profiles/claude' }),
      path: [],
      secrets: {},
      platform: 'linux',
    });
    expect(claude.CLAUDE_CONFIG_DIR).toBe('/profiles/claude');
    expect(claude.HOME).toBe('/home/me');
    expect(claude.XDG_CONFIG_HOME).toBeUndefined();

    const codex = childEnv({
      base: {},
      sub: sub({ kind: 'codex', profileHome: '/profiles/codex' }),
      path: [],
      secrets: {},
      platform: 'linux',
    });
    expect(codex.CODEX_HOME).toBe('/profiles/codex');

    const gemini = childEnv({
      base: {},
      sub: sub({ kind: 'gemini', profileHome: '/profiles/gemini' }),
      path: [],
      secrets: {},
      platform: 'linux',
    });
    expect(gemini.GEMINI_CLI_HOME).toBe('/profiles/gemini');
    expect(gemini.XDG_CONFIG_HOME).toBeUndefined();
  });

  it('redirects HOME and XDG_* for antigravity and commandcode profiles', () => {
    for (const kind of ['antigravity', 'commandcode'] as const) {
      const env = childEnv({
        base: { HOME: '/home/me' },
        sub: sub({ kind, profileHome: '/profiles/second' }),
        path: [],
        secrets: {},
        platform: 'linux',
      });
      expect(env.HOME).toBe('/profiles/second');
      expect(env.XDG_CONFIG_HOME).toBe('/profiles/second/.config');
      expect(env.XDG_DATA_HOME).toBe('/profiles/second/.local/share');
      expect(env.XDG_STATE_HOME).toBe('/profiles/second/.local/state');
      expect(env.XDG_CACHE_HOME).toBe('/profiles/second/.cache');
    }
  });

  it('sets only XDG_DATA_HOME for an opencode profile', () => {
    const env = childEnv({
      base: { HOME: '/home/me' },
      sub: sub({ kind: 'opencode', profileHome: '/profiles/opencode' }),
      path: [],
      secrets: {},
      platform: 'linux',
    });
    expect(env.XDG_DATA_HOME).toBe('/profiles/opencode');
    expect(env.HOME).toBe('/home/me');
    expect(env.XDG_CONFIG_HOME).toBeUndefined();
    expect(env.XDG_STATE_HOME).toBeUndefined();
    expect(env.XDG_CACHE_HOME).toBeUndefined();
  });

  it('does not set a profile variable for kinds without one', () => {
    for (const kind of ['custom-cli', 'ollama', 'openai-http', 'anthropic-http'] as const) {
      const env = childEnv({
        base: { HOME: '/home/me' },
        sub: sub({ kind, profileHome: '/profiles/ignored' }),
        path: [],
        secrets: {},
        platform: 'linux',
      });
      expect(env).toEqual({ HOME: '/home/me', PATH: '' });
    }
  });

  it('applies subscription env vars last, resolving secret IDs', () => {
    const env = childEnv({
      base: { EXISTING: 'old', PATH: '/old' },
      sub: sub({
        kind: 'openai-http',
        profileHome: '/profiles/ignored',
        env: [
          { name: 'EXISTING', value: 'new' },
          { name: 'FROM_SECRET', secretId: 'side-ask-0123456789abcdef' },
          { name: 'MISSING_SECRET', secretId: 'side-ask-ffffffffffffffff' },
          { name: 'EMPTY_SECRET', secretId: 'side-ask-empty' },
          { name: 'EMPTY_VALUE', value: '' },
          { name: 'SECRET_WINS', secretId: 'side-ask-0123456789abcdef', value: 'literal' },
          { name: '', value: 'dropped' },
        ],
      }),
      path: ['/new'],
      secrets: {
        'side-ask-0123456789abcdef': 'resolved-value',
        'side-ask-empty': '',
      },
      platform: 'linux',
    });
    expect(env.EXISTING).toBe('new');
    expect(env.FROM_SECRET).toBe('resolved-value');
    expect(env.SECRET_WINS).toBe('resolved-value');
    expect(env.PATH).toBe('/new');
    expect(env).not.toHaveProperty('MISSING_SECRET');
    expect(env).not.toHaveProperty('EMPTY_SECRET');
    expect(env).not.toHaveProperty('EMPTY_VALUE');
  });

  it('can override PATH through subscription env vars', () => {
    const env = childEnv({
      base: {},
      sub: sub({ kind: 'claude', env: [{ name: 'PATH', value: '/override' }] }),
      path: ['/default'],
      secrets: {},
      platform: 'linux',
    });
    expect(env.PATH).toBe('/override');
  });
});

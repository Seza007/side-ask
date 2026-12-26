import { describe, expect, it } from 'vitest';
import type * as C from '../../src/contracts';
import { newSubscription, parseSettings, resolveModel } from '../../src/core/settings';

function sub(overrides: Partial<C.Subscription> & { id: string; kind: C.ProviderKind }): C.Subscription {
  return {
    label: overrides.label ?? overrides.id,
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

describe('parseSettings', () => {
  it('returns defaults for null, non-objects, and empty objects', () => {
    for (const raw of [null, undefined, 'garbage', 42, [], {}]) {
      const s = parseSettings(raw);
      expect(s).toEqual({
        version: 1,
        subscriptions: [],
        favorites: [],
        recents: [],
        followActiveDoc: true,
        openInPopoutWindows: true,
        contextTokenBudget: 32000,
        filesTokenBudget: 60000,
        includeFrontmatter: true,
        customInstructions: '',
        extraPathDirs: [],
        glass: true,
        skillsFolder: 'Side-Ask skills',
        useLocalSkills: true,
        favoriteSkills: [],
        openNewArtifacts: true,
        saveArtifacts: false,
      });
    }
  });

  it('knows the efforts of a Command Code model also from an old list', () => {
    const models = [{ id: 'deepseek/deepseek-v4.1-flash', label: 'x' }, { id: 'other', label: 'y' }];
    const read = (kind: string): unknown => parseSettings({ subscriptions: [{ id: 's', kind, models }] }).subscriptions[0]!.models.map(({ efforts }) => efforts);
    expect(read('commandcode')).toEqual([['off', 'low', 'high', 'max'], undefined]);
    expect(read('custom-cli')).toEqual([undefined, undefined]);
  });
  it('keeps the skills folder inside the vault', () => {
    const folder = (skillsFolder: unknown): string => parseSettings({ skillsFolder }).skillsFolder;
    expect(folder('/Study/ Skills /')).toBe('Study/Skills');
    expect(folder('..\\../etc')).toBe('etc');
    expect(folder('  ')).toBe('Side-Ask skills');
    expect(folder(7)).toBe('Side-Ask skills');
  });

  it('reads the choices about skills and glass', () => {
    const s = parseSettings({ glass: false, useLocalSkills: false, favoriteSkills: ['a', 'a', ' ', 3, 'b'] });
    expect(s).toMatchObject({ glass: false, useLocalSkills: false, favoriteSkills: ['a', 'b'] });
  });

  it('preserves valid booleans and clamps the token budget', () => {
    expect(parseSettings({ followActiveDoc: false }).followActiveDoc).toBe(false);
    expect(parseSettings({ includeFrontmatter: false }).includeFrontmatter).toBe(false);
    expect(parseSettings({ contextTokenBudget: 100 }).contextTokenBudget).toBe(2000);
    expect(parseSettings({ contextTokenBudget: 999999 }).contextTokenBudget).toBe(500000);
    expect(parseSettings({ contextTokenBudget: 0 }).contextTokenBudget).toBe(2000);
    expect(parseSettings({ contextTokenBudget: 'big' }).contextTokenBudget).toBe(32000);
    expect(parseSettings({ contextTokenBudget: Number.NaN }).contextTokenBudget).toBe(32000);
    expect(parseSettings({ contextTokenBudget: 12345.9 }).contextTokenBudget).toBe(12345);
  });

  it('opens in new windows unless that was turned off, also with settings from before the option', () => {
    expect(parseSettings({ version: 1, followActiveDoc: false }).openInPopoutWindows).toBe(true);
    expect(parseSettings({ openInPopoutWindows: 'no' }).openInPopoutWindows).toBe(true);
    expect(parseSettings({ openInPopoutWindows: false }).openInPopoutWindows).toBe(false);
  });

  it('caps custom instructions at 8000 characters and recents at 8 entries', () => {
    const s = parseSettings({
      customInstructions: 'x'.repeat(9000),
      recents: Array.from({ length: 12 }, (_, i) => ({
        subscriptionId: 'sub',
        modelId: `m${i}`,
      })),
    });
    expect(s.customInstructions).toHaveLength(8000);
    expect(s.recents).toHaveLength(8);
    expect(s.recents[0]).toEqual({ subscriptionId: 'sub', modelId: 'm0' });
    expect(s.recents[7]).toEqual({ subscriptionId: 'sub', modelId: 'm7' });
    expect(parseSettings({ customInstructions: 123 }).customInstructions).toBe('');
  });

  it('filters invalid subscriptions and fills field defaults', () => {
    const raw = {
      subscriptions: [
        null,
        'nope',
        { kind: 'not-a-kind' },
        {
          kind: 'codex',
          label: 'Codex main',
          binaryPath: '  /usr/bin/codex  ',
          profileHome: '/home/me/.codex',
          profileName: 'work',
          baseUrl: 'http://localhost:11434',
          apiKeySecretId: 'side-ask-0123456789abcdef',
          env: [
            { name: 'A', value: '1' },
            { name: 'B', secretId: ' side-ask-aaaaaaaaaaaaaaaa ' },
            { name: '', value: 'dropped' },
            { value: 'no-name' },
            'bad',
          ],
          extraArgs: ['--flag', 4],
          custom: {
            args: ['-p', '{{promptFile}}'],
            promptVia: 'file',
            output: 'ndjson',
            textPath: 'delta.text',
            modelsArgs: ['--list'],
          },
          manualModels: [
            { id: 'manual', label: 'Manual', efforts: ['high', 'bogus'], defaultEffort: 'low' },
            { id: '' },
            { label: 'no id' },
          ],
          models: [
            { id: 'discovered', label: 'Discovered', contextTokens: 1000.9 },
            'bad',
          ],
          modelsFetchedAt: 1234,
        },
      ],
    };
    const s = parseSettings(raw);
    expect(s.subscriptions).toHaveLength(1);
    const sub = s.subscriptions[0]!;
    expect(sub.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(sub.kind).toBe('codex');
    expect(sub.label).toBe('Codex main');
    expect(sub.enabled).toBe(true);
    expect(sub.inheritApiKeyEnv).toBe(false);
    expect(sub.loadUserConfig).toBe(false);
    expect(sub.binaryPath).toBe('/usr/bin/codex');
    expect(sub.profileHome).toBe('/home/me/.codex');
    expect(sub.profileName).toBe('work');
    expect(sub.baseUrl).toBe('http://localhost:11434');
    expect(sub.apiKeySecretId).toBe('side-ask-0123456789abcdef');
    expect(sub.env).toEqual([
      { name: 'A', value: '1' },
      { name: 'B', secretId: 'side-ask-aaaaaaaaaaaaaaaa' },
    ]);
    expect(sub.extraArgs).toEqual(['--flag']);
    expect(sub.custom).toEqual({
      args: ['-p', '{{promptFile}}'],
      promptVia: 'file',
      output: 'ndjson',
      textPath: 'delta.text',
      modelsArgs: ['--list'],
    });
    expect(sub.manualModels).toEqual([
      { id: 'manual', label: 'Manual', efforts: ['high'], defaultEffort: 'low' },
    ]);
    expect(sub.models).toEqual([{ id: 'discovered', label: 'Discovered', contextTokens: 1000 }]);
    expect(sub.modelsFetchedAt).toBe(1234);
  });

  it('defaults missing subscription label to kind and preserves explicit flags', () => {
    const s = parseSettings({
      subscriptions: [
        {
          id: 'keep-id',
          kind: 'claude',
          enabled: false,
          inheritApiKeyEnv: true,
          loadUserConfig: true,
        },
      ],
    });
    const sub = s.subscriptions[0]!;
    expect(sub.id).toBe('keep-id');
    expect(sub.label).toBe('claude');
    expect(sub.enabled).toBe(false);
    expect(sub.inheritApiKeyEnv).toBe(true);
    expect(sub.loadUserConfig).toBe(true);
  });

  it('validates model references and extra path dirs', () => {
    const s = parseSettings({
      defaultModel: { subscriptionId: 's', modelId: 'm', effort: 'high' },
      pictureReader: { subscriptionId: 's', modelId: 'eye' },
      favorites: [
        { subscriptionId: 's', modelId: 'm', effort: 'high' },
        { subscriptionId: '', modelId: 'm' },
        { subscriptionId: 's', modelId: '  ' },
        { subscriptionId: 's', modelId: 'm', effort: 'bogus' },
        'bad',
      ],
      extraPathDirs: ['/opt/bin', '  /custom  ', '', 7],
    });
    expect(s.defaultModel).toEqual({ subscriptionId: 's', modelId: 'm', effort: 'high' });
    expect(s.pictureReader).toEqual({ subscriptionId: 's', modelId: 'eye' });
    expect(s.favorites).toEqual([
      { subscriptionId: 's', modelId: 'm', effort: 'high' },
      { subscriptionId: 's', modelId: 'm' },
    ]);
    expect(s.extraPathDirs).toEqual(['/opt/bin', '/custom']);
    expect(parseSettings({ defaultModel: { subscriptionId: '', modelId: 'm' } }).defaultModel).toBeUndefined();
  });

  it('does not mutate the raw input', () => {
    const raw = { contextTokenBudget: 100, subscriptions: [{ kind: 'claude', label: 'C' }] };
    const copy = JSON.parse(JSON.stringify(raw));
    parseSettings(raw);
    expect(raw).toEqual(copy);
  });
});

describe('newSubscription', () => {
  it('builds a subscription with defaults and a fresh UUID', () => {
    const s1 = newSubscription('gemini', 'Gemini work');
    const s2 = newSubscription('gemini', 'Gemini work');
    expect(s1).toEqual({
      id: s1.id,
      kind: 'gemini',
      label: 'Gemini work',
      enabled: true,
      env: [],
      extraArgs: [],
      inheritApiKeyEnv: false,
      loadUserConfig: false,
      manualModels: [],
      models: [],
    });
    expect(s1.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(s1.id).not.toBe(s2.id);
  });
});

describe('resolveModel', () => {
  function baseSettings(): C.PluginSettings {
    return {
      version: 1,
      subscriptions: [
        sub({
          id: 'a',
          kind: 'claude',
          models: [{ id: 'a-discovered', label: 'A discovered' }],
          manualModels: [{ id: 'a-manual', label: 'A manual' }],
        }),
        sub({
          id: 'b',
          kind: 'codex',
          enabled: false,
          models: [{ id: 'b-discovered', label: 'B discovered' }],
        }),
        sub({
          id: 'c',
          kind: 'gemini',
          models: [],
          manualModels: [{ id: 'c-manual', label: 'C manual' }],
        }),
      ],
      favorites: [],
      recents: [],
      followActiveDoc: true,
      openInPopoutWindows: true,
      contextTokenBudget: 32000,
      filesTokenBudget: 60000,
      includeFrontmatter: true,
      customInstructions: '',
      extraPathDirs: [],
      glass: true,
      skillsFolder: 'Side-Ask skills',
      useLocalSkills: true,
      favoriteSkills: [],
      openNewArtifacts: true,
      saveArtifacts: false,
    };
  }

  it('prefers a valid thread model and preserves effort', () => {
    const s = baseSettings();
    const threadModel: C.ModelRef = { subscriptionId: 'a', modelId: 'a-manual', effort: 'high' };
    expect(resolveModel(s, threadModel)).toEqual(threadModel);
  });

  it('ignores thread models for missing, disabled, or empty subscriptions', () => {
    const s = baseSettings();
    s.defaultModel = { subscriptionId: 'c', modelId: 'c-manual' };
    expect(resolveModel(s, { subscriptionId: 'missing', modelId: 'm' })).toEqual({
      subscriptionId: 'c',
      modelId: 'c-manual',
    });
    expect(resolveModel(s, { subscriptionId: 'b', modelId: 'b-discovered' })).toEqual({
      subscriptionId: 'c',
      modelId: 'c-manual',
    });
    expect(resolveModel(s, { subscriptionId: 'a', modelId: '   ' })).toEqual({
      subscriptionId: 'c',
      modelId: 'c-manual',
    });
  });

  it('falls back to default, then first valid favorite', () => {
    const s = baseSettings();
    s.defaultModel = { subscriptionId: 'a', modelId: 'a-discovered', effort: 'low' };
    expect(resolveModel(s)).toEqual({ subscriptionId: 'a', modelId: 'a-discovered', effort: 'low' });

    s.defaultModel = { subscriptionId: 'b', modelId: 'b-discovered' };
    s.favorites = [
      { subscriptionId: 'missing', modelId: 'x' },
      { subscriptionId: 'b', modelId: 'b-discovered' },
      { subscriptionId: 'c', modelId: 'c-manual' },
    ];
    expect(resolveModel(s)).toEqual({ subscriptionId: 'c', modelId: 'c-manual' });
  });

  it('falls back to the first model of the first enabled subscription', () => {
    const s = baseSettings();
    expect(resolveModel(s)).toEqual({ subscriptionId: 'a', modelId: 'a-discovered' });
  });

  it('uses manual models and skips enabled subscriptions without models', () => {
    const s = baseSettings();
    s.subscriptions[0] = sub({ id: 'a', kind: 'claude', models: [], manualModels: [] });
    s.subscriptions[2] = sub({
      id: 'c',
      kind: 'gemini',
      models: [],
      manualModels: [{ id: 'c-manual', label: 'C manual' }],
    });
    expect(resolveModel(s)).toEqual({ subscriptionId: 'c', modelId: 'c-manual' });
  });

  it('returns null when nothing valid is available', () => {
    const s = baseSettings();
    s.subscriptions = [sub({ id: 'b', kind: 'codex', enabled: false, models: [{ id: 'b1', label: 'B' }] })];
    expect(resolveModel(s)).toBeNull();
    expect(resolveModel({ ...s, subscriptions: [] })).toBeNull();
  });
});

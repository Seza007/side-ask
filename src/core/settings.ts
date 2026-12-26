import { EFFORTS } from '../contracts';
import type * as C from '../contracts';
import { commandCodeEfforts } from './efforts';
import { newId } from './ids';

const PROVIDER_KINDS: readonly C.ProviderKind[] = [
  'claude', 'codex', 'antigravity', 'commandcode', 'gemini', 'opencode', 'custom-cli',
  'ollama', 'openai-http', 'anthropic-http',
];

const DEFAULT_CONTEXT_TOKEN_BUDGET = 32000;
const DEFAULT_FILES_TOKEN_BUDGET = 60_000;
const MIN_CONTEXT_TOKEN_BUDGET = 2000;
const MAX_CONTEXT_TOKEN_BUDGET = 500000;
const MAX_CUSTOM_INSTRUCTIONS = 8000;
const MAX_RECENTS = 8;
const DEFAULT_SKILLS_FOLDER = 'Side-Ask skills';
const MAX_FAVORITE_SKILLS = 100;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isKind(v: unknown): v is C.ProviderKind {
  return typeof v === 'string' && (PROVIDER_KINDS as readonly string[]).includes(v);
}

function isEffort(v: unknown): v is C.Effort {
  return v === 'off' || (typeof v === 'string' && (EFFORTS as readonly string[]).includes(v));
}

function nonEmptyString(v: unknown): string | undefined {
  if (typeof v !== 'string') return undefined;
  const trimmed = v.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function parseModelRef(raw: unknown): C.ModelRef | undefined {
  if (!isRecord(raw)) return undefined;
  const subscriptionId = typeof raw.subscriptionId === 'string' ? raw.subscriptionId.trim() : '';
  const modelId = typeof raw.modelId === 'string' ? raw.modelId.trim() : '';
  if (!subscriptionId || !modelId) return undefined;
  const ref: C.ModelRef = { subscriptionId, modelId };
  if (isEffort(raw.effort)) ref.effort = raw.effort;
  return ref;
}

function parseModelRefList(raw: unknown): C.ModelRef[] {
  if (!Array.isArray(raw)) return [];
  const out: C.ModelRef[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const ref = parseModelRef(item);
    if (!ref) continue;
    const key = `${ref.subscriptionId}\u0000${ref.modelId}\u0000${ref.effort ?? ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(ref);
  }
  return out;
}

function parseModelInfo(raw: unknown): C.ModelInfo | undefined {
  if (!isRecord(raw)) return undefined;
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  if (!id) return undefined;
  const info: C.ModelInfo = { id, label: nonEmptyString(raw.label) ?? id };
  if (typeof raw.description === 'string' && raw.description.length > 0) {
    info.description = raw.description;
  }
  if (
    typeof raw.contextTokens === 'number' &&
    Number.isFinite(raw.contextTokens) &&
    raw.contextTokens > 0
  ) {
    info.contextTokens = Math.floor(raw.contextTokens);
  }
  if (Array.isArray(raw.efforts)) {
    const efforts: C.Effort[] = [];
    for (const effort of raw.efforts) {
      if (isEffort(effort) && !efforts.includes(effort)) efforts.push(effort);
    }
    if (efforts.length > 0) info.efforts = efforts;
  }
  if (isEffort(raw.defaultEffort)) info.defaultEffort = raw.defaultEffort;
  return info;
}

function parseModelInfoList(raw: unknown): C.ModelInfo[] {
  if (!Array.isArray(raw)) return [];
  const out: C.ModelInfo[] = [];
  for (const item of raw) {
    const info = parseModelInfo(item);
    if (info) out.push(info);
  }
  return out;
}

function parseEnvVars(raw: unknown): C.EnvVar[] {
  if (!Array.isArray(raw)) return [];
  const out: C.EnvVar[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const name = nonEmptyString(item.name);
    if (!name) continue;
    const entry: C.EnvVar = { name };
    if (typeof item.value === 'string') entry.value = item.value;
    const secretId = nonEmptyString(item.secretId);
    if (secretId) entry.secretId = secretId;
    out.push(entry);
  }
  return out;
}

function parseStringArray(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((item): item is string => typeof item === 'string');
}

function parsePathList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    const value = nonEmptyString(item);
    if (value) out.push(value);
  }
  return out;
}

function parseCustomCli(raw: unknown): C.CustomCliConfig | undefined {
  if (!isRecord(raw)) return undefined;
  const config: C.CustomCliConfig = {
    args: parseStringArray(raw.args),
    promptVia: raw.promptVia === 'file' ? 'file' : 'stdin',
    output: raw.output === 'ndjson' ? 'ndjson' : 'text',
  };
  const textPath = nonEmptyString(raw.textPath);
  if (textPath) config.textPath = textPath;
  const reasoningPath = nonEmptyString(raw.reasoningPath);
  if (reasoningPath) config.reasoningPath = reasoningPath;
  const errorPath = nonEmptyString(raw.errorPath);
  if (errorPath) config.errorPath = errorPath;
  if (raw.textMode === 'delta' || raw.textMode === 'snapshot') config.textMode = raw.textMode;
  if (Array.isArray(raw.modelsArgs)) config.modelsArgs = parseStringArray(raw.modelsArgs);
  return config;
}

function parseSubscription(raw: unknown): C.Subscription | undefined {
  if (!isRecord(raw) || !isKind(raw.kind)) return undefined;
  const kind = raw.kind;
  const sub: C.Subscription = {
    id: nonEmptyString(raw.id) ?? newId(),
    kind,
    label: nonEmptyString(raw.label) ?? kind,
    enabled: typeof raw.enabled === 'boolean' ? raw.enabled : true,
    env: parseEnvVars(raw.env),
    extraArgs: parseStringArray(raw.extraArgs),
    inheritApiKeyEnv: typeof raw.inheritApiKeyEnv === 'boolean' ? raw.inheritApiKeyEnv : false,
    loadUserConfig: typeof raw.loadUserConfig === 'boolean' ? raw.loadUserConfig : false,
    manualModels: parseModelInfoList(raw.manualModels),
    models: parseModelInfoList(raw.models),
  };
  // The saved list can be older than what is known about its models now.
  if (kind === 'commandcode') {
    for (const model of sub.models) {
      const efforts = commandCodeEfforts(model.id);
      if (efforts) model.efforts = efforts;
    }
  }

  const binaryPath = nonEmptyString(raw.binaryPath);
  if (binaryPath) sub.binaryPath = binaryPath;
  const profileHome = nonEmptyString(raw.profileHome);
  if (profileHome) sub.profileHome = profileHome;
  const profileName = nonEmptyString(raw.profileName);
  if (profileName) sub.profileName = profileName;
  const baseUrl = nonEmptyString(raw.baseUrl);
  if (baseUrl) sub.baseUrl = baseUrl;
  const apiKeySecretId = nonEmptyString(raw.apiKeySecretId);
  if (apiKeySecretId) sub.apiKeySecretId = apiKeySecretId;
  const custom = parseCustomCli(raw.custom);
  if (custom) sub.custom = custom;
  if (typeof raw.modelsFetchedAt === 'number' && Number.isFinite(raw.modelsFetchedAt)) {
    sub.modelsFetchedAt = raw.modelsFetchedAt;
  }

  return sub;
}

function parseBudget(raw: unknown, byDefault = DEFAULT_CONTEXT_TOKEN_BUDGET): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return byDefault;
  const value = Math.floor(raw);
  return Math.min(MAX_CONTEXT_TOKEN_BUDGET, Math.max(MIN_CONTEXT_TOKEN_BUDGET, value));
}

/** A folder of the vault as Obsidian writes it: no slash at either end, and nothing that leaves the vault. */
export function parseSkillsFolder(raw: unknown): string {
  const parts = (typeof raw === 'string' ? raw : '').split(/[\\/]+/).map((part) => part.trim());
  const folder = parts.filter((part) => part !== '' && part !== '.' && part !== '..').join('/');
  return folder || DEFAULT_SKILLS_FOLDER;
}

export function parseSettings(raw: unknown): C.PluginSettings {
  const r = isRecord(raw) ? raw : {};
  const subscriptions = Array.isArray(r.subscriptions)
    ? r.subscriptions
        .map(parseSubscription)
        .filter((sub): sub is C.Subscription => sub !== undefined)
    : [];

  const settings: C.PluginSettings = {
    version: 1,
    subscriptions,
    favorites: parseModelRefList(r.favorites),
    recents: parseModelRefList(r.recents).slice(0, MAX_RECENTS),
    followActiveDoc: typeof r.followActiveDoc === 'boolean' ? r.followActiveDoc : true,
    openInPopoutWindows: typeof r.openInPopoutWindows === 'boolean' ? r.openInPopoutWindows : true,
    contextTokenBudget: parseBudget(r.contextTokenBudget),
    filesTokenBudget: parseBudget(r.filesTokenBudget, DEFAULT_FILES_TOKEN_BUDGET),
    includeFrontmatter: typeof r.includeFrontmatter === 'boolean' ? r.includeFrontmatter : true,
    customInstructions:
      typeof r.customInstructions === 'string'
        ? r.customInstructions.slice(0, MAX_CUSTOM_INSTRUCTIONS)
        : '',
    extraPathDirs: parsePathList(r.extraPathDirs),
    glass: typeof r.glass === 'boolean' ? r.glass : true,
    skillsFolder: parseSkillsFolder(r.skillsFolder),
    useLocalSkills: typeof r.useLocalSkills === 'boolean' ? r.useLocalSkills : true,
    favoriteSkills: [...new Set(parsePathList(r.favoriteSkills))].slice(0, MAX_FAVORITE_SKILLS),
    openNewArtifacts: typeof r.openNewArtifacts === 'boolean' ? r.openNewArtifacts : true,
    saveArtifacts: r.saveArtifacts === true,
  };

  const defaultModel = parseModelRef(r.defaultModel);
  if (defaultModel) settings.defaultModel = defaultModel;
  const pictureReader = parseModelRef(r.pictureReader);
  if (pictureReader) settings.pictureReader = pictureReader;
  const artifactModel = parseModelRef(r.artifactModel);
  if (artifactModel) settings.artifactModel = artifactModel;

  return settings;
}

export function newSubscription(kind: C.ProviderKind, label: string): C.Subscription {
  return {
    id: newId(),
    kind,
    label,
    enabled: true,
    env: [],
    extraArgs: [],
    inheritApiKeyEnv: false,
    loadUserConfig: false,
    manualModels: [],
    models: [],
  };
}

export function resolveModel(s: C.PluginSettings, threadModel?: C.ModelRef): C.ModelRef | null {
  const subs = new Map<string, C.Subscription>();
  for (const sub of s.subscriptions ?? []) {
    if (!sub || typeof sub.id !== 'string') continue;
    if (!subs.has(sub.id)) subs.set(sub.id, sub);
  }

  const isValid = (ref: C.ModelRef | undefined): ref is C.ModelRef => {
    if (!ref || typeof ref.subscriptionId !== 'string' || typeof ref.modelId !== 'string') return false;
    if (!ref.modelId.trim() || !ref.subscriptionId.trim()) return false;
    const sub = subs.get(ref.subscriptionId);
    return !!sub && sub.enabled !== false;
  };

  const copy = (ref: C.ModelRef): C.ModelRef => {
    const out: C.ModelRef = { subscriptionId: ref.subscriptionId, modelId: ref.modelId };
    if (ref.effort) out.effort = ref.effort;
    return out;
  };

  if (isValid(threadModel)) return copy(threadModel);
  if (isValid(s.defaultModel)) return copy(s.defaultModel);
  for (const favorite of s.favorites ?? []) {
    if (isValid(favorite)) return copy(favorite);
  }

  for (const sub of s.subscriptions ?? []) {
    if (!sub || sub.enabled === false) continue;
    const models = [...(sub.models ?? []), ...(sub.manualModels ?? [])];
    for (const model of models) {
      if (model && typeof model.id === 'string' && model.id.trim()) {
        return { subscriptionId: sub.id, modelId: model.id };
      }
    }
  }

  return null;
}

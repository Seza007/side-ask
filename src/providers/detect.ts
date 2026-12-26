import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import type * as C from '../contracts';
import { buildPath, findBinary } from '../core/env';
import { newSubscription } from '../core/settings';
import { antigravityAdapter } from './cli/antigravity';
import { claudeAdapter } from './cli/claude';
import { codexAdapter } from './cli/codex';
import { commandcodeAdapter } from './cli/commandcode';
import { geminiAdapter } from './cli/gemini';
import { opencodeAdapter } from './cli/opencode';
import { getProvider } from './registry';

const PROBE_TIMEOUT_MS = 15_000;
const OLLAMA_TIMEOUT_MS = 2_000;
const DEFAULT_OLLAMA_URL = 'http://127.0.0.1:11434';

const CODEX_SIBLING_RE = /^\.codex-(.+)$/;
const CLAUDE_SIBLING_RE = /^\.claude-(.+)$/;

interface CliDetectSpec {
  readonly kind: C.ProviderKind;
  readonly label: string;
  readonly binaryNames: readonly string[];
}

const CLI_SPECS: readonly CliDetectSpec[] = [
  { kind: 'claude', label: 'Claude', binaryNames: claudeAdapter.binaryNames },
  { kind: 'codex', label: 'Codex', binaryNames: codexAdapter.binaryNames },
  { kind: 'antigravity', label: 'Antigravity', binaryNames: antigravityAdapter.binaryNames },
  { kind: 'commandcode', label: 'Command Code', binaryNames: commandcodeAdapter.binaryNames },
  { kind: 'gemini', label: 'Gemini', binaryNames: geminiAdapter.binaryNames },
  { kind: 'opencode', label: 'OpenCode', binaryNames: opencodeAdapter.binaryNames },
];

function isExec(p: string): boolean {
  try {
    if (!statSync(p).isFile()) return false;
    if (process.platform === 'win32') {
      accessSync(p, constants.F_OK);
    } else {
      accessSync(p, constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

async function readNvmVersions(home: string): Promise<string[]> {
  if (!home) return [];
  try {
    return await readdir(path.join(home, '.nvm', 'versions', 'node'));
  } catch {
    return [];
  }
}

function canonicalPath(p: string | undefined): string {
  const trimmed = p?.trim();
  if (!trimmed) return '';
  try {
    return realpathSync(trimmed);
  } catch {
    return path.resolve(trimmed);
  }
}

function resolveExistingBinary(
  sub: C.Subscription,
  defaultBinaries: Map<C.ProviderKind, string | null>,
  pathDirs: string[],
): string {
  const explicit = sub.binaryPath?.trim();
  if (explicit) {
    const hasSeparator = explicit.includes('/') || explicit.includes('\\') || path.isAbsolute(explicit);
    if (hasSeparator) {
      return canonicalPath(explicit);
    }
    const resolved = findBinary([explicit], pathDirs, isExec);
    return canonicalPath(resolved ?? explicit);
  }
  if (sub.kind === 'ollama' || sub.kind === 'openai-http' || sub.kind === 'anthropic-http') {
    return '';
  }
  const fallback = defaultBinaries.get(sub.kind) ?? null;
  return fallback ? canonicalPath(fallback) : '';
}

function createCombinedSignal(
  parent: AbortSignal,
  timeoutMs: number,
): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();
  if (parent.aborted) {
    controller.abort(parent.reason);
    return { signal: controller.signal, cleanup: () => {} };
  }

  const onParentAbort = (): void => {
    controller.abort(parent.reason);
  };
  parent.addEventListener('abort', onParentAbort, { once: true });

  const timer = setTimeout(() => {
    controller.abort(new Error(`Probe timed out after ${timeoutMs} ms`));
  }, timeoutMs);

  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      parent.removeEventListener('abort', onParentAbort);
    },
  };
}

async function isProfileDirWithFiles(dirPath: string, candidateFiles: readonly string[]): Promise<boolean> {
  try {
    const dirStat = await stat(dirPath);
    if (!dirStat.isDirectory()) return false;
  } catch {
    return false;
  }

  for (const fileName of candidateFiles) {
    try {
      const fileStat = await stat(path.join(dirPath, fileName));
      if (fileStat.isFile()) return true;
    } catch {
      // Check remaining candidate marker files.
    }
  }
  return false;
}

interface CliProbeTask {
  readonly kind: C.ProviderKind;
  readonly binaryPath: string;
  readonly profileHome?: string;
  readonly suggestedLabel: string;
}

async function scanSiblingProfiles(
  home: string,
  codexBinary: string | null,
  claudeBinary: string | null,
): Promise<CliProbeTask[]> {
  if (!home || (!codexBinary && !claudeBinary)) return [];

  let entries: string[];
  try {
    entries = await readdir(home);
  } catch {
    return [];
  }
  entries.sort((a, b) => a.localeCompare(b));

  const tasks: CliProbeTask[] = [];

  for (const name of entries) {
    if (codexBinary) {
      const codexMatch = CODEX_SIBLING_RE.exec(name);
      if (codexMatch) {
        const profileHome = path.join(home, name);
        if (await isProfileDirWithFiles(profileHome, ['auth.json'])) {
          tasks.push({
            kind: 'codex',
            binaryPath: codexBinary,
            profileHome,
            suggestedLabel: `Codex (${codexMatch[1]!})`,
          });
        }
        continue;
      }
    }

    if (claudeBinary) {
      const claudeMatch = CLAUDE_SIBLING_RE.exec(name);
      if (claudeMatch) {
        const profileHome = path.join(home, name);
        if (await isProfileDirWithFiles(profileHome, ['.credentials.json', 'settings.json'])) {
          tasks.push({
            kind: 'claude',
            binaryPath: claudeBinary,
            profileHome,
            suggestedLabel: `Claude (${claudeMatch[1]!})`,
          });
        }
      }
    }
  }

  return tasks;
}

async function runCliProbe(
  task: CliProbeTask,
  workRoot: string,
  extraPathDirs: string[],
  parentSignal: AbortSignal,
): Promise<C.ProbeResult> {
  const sub = newSubscription(task.kind, task.suggestedLabel);
  sub.binaryPath = task.binaryPath;
  if (task.profileHome) {
    sub.profileHome = task.profileHome;
  }

  const combined = createCombinedSignal(parentSignal, PROBE_TIMEOUT_MS);
  try {
    return await getProvider(task.kind).probe({
      subscription: sub,
      signal: combined.signal,
      resolveSecret: () => null,
      workRoot,
      extraPathDirs,
      timeouts: { firstEventMs: PROBE_TIMEOUT_MS, idleMs: PROBE_TIMEOUT_MS },
    });
  } finally {
    combined.cleanup();
  }
}

async function runOllamaProbe(
  workRoot: string,
  extraPathDirs: string[],
  parentSignal: AbortSignal,
): Promise<C.ProbeResult> {
  const sub = newSubscription('ollama', 'Ollama');
  sub.baseUrl = DEFAULT_OLLAMA_URL;

  const combined = createCombinedSignal(parentSignal, OLLAMA_TIMEOUT_MS);
  try {
    return await getProvider('ollama').probe({
      subscription: sub,
      signal: combined.signal,
      resolveSecret: () => null,
      workRoot,
      extraPathDirs,
      timeouts: { firstEventMs: OLLAMA_TIMEOUT_MS, idleMs: OLLAMA_TIMEOUT_MS },
    });
  } finally {
    combined.cleanup();
  }
}

export async function detectSubscriptions(i: {
  home: string;
  extraPathDirs: string[];
  existing: C.Subscription[];
  workRoot: string;
  signal: AbortSignal;
}): Promise<C.DetectedSubscription[]> {
  if (i.signal.aborted) {
    return [];
  }

  const nvmVersions = await readNvmVersions(i.home);
  if (i.signal.aborted) {
    return [];
  }

  const pathDirs = buildPath({
    envPath: process.env.PATH,
    home: i.home,
    platform: process.platform,
    extra: i.extraPathDirs,
    nvmVersions,
  });

  const defaultBinaries = new Map<C.ProviderKind, string | null>();
  const cliTasks: CliProbeTask[] = [];

  for (const spec of CLI_SPECS) {
    const bin = findBinary([...spec.binaryNames], pathDirs, isExec);
    defaultBinaries.set(spec.kind, bin);
    if (bin) {
      cliTasks.push({
        kind: spec.kind,
        binaryPath: bin,
        suggestedLabel: spec.label,
      });
    }
  }

  const siblingTasks = await scanSiblingProfiles(
    i.home,
    defaultBinaries.get('codex') ?? null,
    defaultBinaries.get('claude') ?? null,
  );
  if (i.signal.aborted) {
    return [];
  }

  const allCliTasks = [...cliTasks, ...siblingTasks];
  const ollamaBinary = findBinary(['ollama'], pathDirs, isExec);

  const existingKeys = new Set<string>();
  for (const sub of i.existing ?? []) {
    const binKey = resolveExistingBinary(sub, defaultBinaries, pathDirs);
    const profileKey = canonicalPath(sub.profileHome);
    existingKeys.add(`${sub.kind}\u0000${binKey}\u0000${profileKey}`);
  }

  const isAlreadyAdded = (
    kind: C.ProviderKind,
    binaryPath: string | undefined,
    profileHome: string | undefined,
  ): boolean => {
    const binKey = binaryPath ? canonicalPath(binaryPath) : '';
    const profileKey = canonicalPath(profileHome);
    return existingKeys.has(`${kind}\u0000${binKey}\u0000${profileKey}`);
  };

  const runPooled = async <T, R>(
    items: readonly T[],
    limit: number,
    worker: (item: T) => Promise<R>,
  ): Promise<R[]> => {
    const out = new Array<R>(items.length);
    let next = 0;
    const runWorker = async (): Promise<void> => {
      while (true) {
        const idx = next++;
        if (idx >= items.length) return;
        out[idx] = await worker(items[idx]!);
      }
    };
    const count = Math.min(limit, items.length);
    await Promise.all(Array.from({ length: count }, () => runWorker()));
    return out;
  };

  const [cliProbes, ollamaProbe] = await Promise.all([
    runPooled(allCliTasks, 3, (task) => runCliProbe(task, i.workRoot, i.extraPathDirs, i.signal)),
    runOllamaProbe(i.workRoot, i.extraPathDirs, i.signal),
  ]);

  if (i.signal.aborted) {
    return [];
  }

  const detected: C.DetectedSubscription[] = [];

  for (let idx = 0; idx < allCliTasks.length; idx++) {
    const task = allCliTasks[idx]!;
    const probe = cliProbes[idx]!;
    const entry: C.DetectedSubscription = {
      kind: task.kind,
      binaryPath: task.binaryPath,
      suggestedLabel: task.suggestedLabel,
      probe,
      alreadyAdded: isAlreadyAdded(task.kind, task.binaryPath, task.profileHome),
    };
    if (task.profileHome) {
      entry.profileHome = task.profileHome;
    }
    detected.push(entry);
  }

  if (ollamaProbe.ok || ollamaBinary !== null) {
    detected.push({
      kind: 'ollama',
      suggestedLabel: 'Ollama',
      probe: ollamaProbe,
      alreadyAdded: isAlreadyAdded('ollama', undefined, undefined),
    });
  }

  return detected;
}

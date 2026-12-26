import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { builtinModules } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptDir, '..');

const FAST_MODEL_PREFERENCES = {
  claude: ['haiku', 'sonnet', 'opus', 'fable'],
  codex: ['gpt-6-luna', 'gpt-5-codex-mini', 'codex-mini', 'luna', 'mini'],
  antigravity: ['gemini-4-hydrogen-low', 'gemini-3-flash', 'flash', 'low'],
  commandcode: ['deepseek/deepseek-v4.1-flash', 'deepseek-v4.1-flash', ':free', 'flash', 'mini'],
  gemini: ['gemini-3.1-flash-lite', 'gemini-3.5-flash', 'flash-lite', 'flash', 'auto'],
  opencode: ['opencode/deepseek-v4.1-flash-free', 'opencode/big-pickle', 'free', 'flash', 'mini'],
  ollama: [],
};

function usage() {
  return [
    'Usage: node scripts/smoke.mjs [--send [kind...]]',
    '',
    'Default mode: detects local CLIs and Ollama, runs free probes and listModels,',
    'and prints an aligned summary table.',
    '',
    'Options:',
    '  --send [kind...]   Run 1 tiny turn ("Reply with only the word OK.") per signed-in',
    '                     detected subscription (or only the specified provider kinds).',
    '  -h, --help         Show this help message.',
  ].join('\n');
}

function parseArgs(argv) {
  let sendMode = false;
  const kinds = [];
  for (const arg of argv) {
    if (arg === '-h' || arg === '--help') {
      console.log(usage());
      process.exit(0);
    }
    if (arg === '--send') {
      sendMode = true;
      continue;
    }
    if (arg.startsWith('-')) {
      console.error(`Unknown option: ${arg}\n`);
      console.error(usage());
      process.exit(1);
    }
    kinds.push(arg);
  }
  return { sendMode, kinds };
}

function formatTable(headers, rows) {
  const widths = headers.map((h, col) =>
    Math.max(h.length, ...rows.map((r) => String(r[col] ?? '').length)),
  );
  const renderRow = (cols) =>
    cols.map((c, idx) => String(c ?? '').padEnd(widths[idx])).join('  ');
  const sep = widths.map((w) => '-'.repeat(w)).join('  ');
  return [renderRow(headers), sep, ...rows.map(renderRow)].join('\n');
}

function pickModel(kind, models) {
  const prefs = FAST_MODEL_PREFERENCES[kind] ?? [];
  for (const pref of prefs) {
    const exact = models.find((m) => m.id.toLowerCase() === pref.toLowerCase());
    if (exact) return exact;
  }
  for (const pref of prefs) {
    const partial = models.find((m) => m.id.toLowerCase().includes(pref.toLowerCase()));
    if (partial) return partial;
  }
  if (models.length > 0) return models[0];
  if (prefs.length > 0) return { id: prefs[0], label: prefs[0] };
  return null;
}

function listOpenCodeServePids() {
  if (process.platform !== 'linux' && process.platform !== 'darwin') {
    return new Map();
  }
  try {
    const stdout = execFileSync('pgrep', ['-af', 'opencode serve'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const map = new Map();
    for (const rawLine of stdout.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      const spaceIdx = line.indexOf(' ');
      if (spaceIdx <= 0) continue;
      const pid = line.slice(0, spaceIdx);
      const cmd = line.slice(spaceIdx + 1);
      map.set(pid, cmd);
    }
    return map;
  } catch {
    return new Map();
  }
}

function makeSubscriptionFromDetected(d, newSubscription) {
  const sub = newSubscription(d.kind, d.suggestedLabel);
  if (d.binaryPath) sub.binaryPath = d.binaryPath;
  if (d.profileHome) sub.profileHome = d.profileHome;
  if (d.kind === 'ollama') sub.baseUrl = 'http://127.0.0.1:11434';
  return sub;
}

function makeContext(sub, workRoot, signal, timeoutMs = 45_000) {
  return {
    subscription: sub,
    signal,
    resolveSecret: () => null,
    workRoot,
    extraPathDirs: [],
    timeouts: { firstEventMs: timeoutMs, idleMs: timeoutMs },
  };
}

function makeSmokeRequest(modelId, effort, newId) {
  const system = 'Reply concisely and follow instructions exactly.';
  const question = 'Reply with only the word OK.';
  const flatPrompt = question;
  const flatPromptWithSystem = `<system>\n${system}\n</system>\n\n${flatPrompt}`;
  const req = {
    requestId: newId(),
    modelId,
    system,
    turns: [{ role: 'user', content: flatPrompt }],
    flatPrompt,
    flatPromptWithSystem,
    estimatedTokens: Math.ceil(flatPromptWithSystem.length / 4),
  };
  if (effort) req.effort = effort;
  return req;
}

function formatProbeStatus(probe) {
  if (probe.ok) {
    const extra = probe.account || probe.version;
    return extra ? `ok (${extra})` : 'ok';
  }
  const code = probe.error?.code ?? 'error';
  const msg = probe.error?.message ?? 'failed';
  return `error [${code}]: ${msg}`;
}

async function bundleSmokeRuntime(bundleDir) {
  const entrySource = [
    "export { getProvider } from './src/providers/registry.ts';",
    "export { detectSubscriptions } from './src/providers/detect.ts';",
    "export { killAll, liveCount } from './src/providers/process.ts';",
    "export { newSubscription } from './src/core/settings.ts';",
    "export { newId } from './src/core/ids.ts';",
  ].join('\n');

  const outfile = path.join(bundleDir, 'smoke-bundle.cjs');
  await build({
    stdin: {
      contents: entrySource,
      resolveDir: repoRoot,
      loader: 'ts',
      sourcefile: 'smoke-entry.ts',
    },
    outfile,
    bundle: true,
    format: 'cjs',
    platform: 'node',
    target: 'node22',
    logLevel: 'silent',
    external: [
      'obsidian',
      'electron',
      '@codemirror/*',
      ...builtinModules,
      ...builtinModules.map((m) => `node:${m}`),
    ],
  });
  return import(pathToFileURL(outfile).href);
}

async function main() {
  const { sendMode, kinds } = parseArgs(process.argv.slice(2));
  const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'side-ask-smoke-'));
  const bundleDir = path.join(tempRoot, 'bundle');
  const workRoot = path.join(tempRoot, 'work');
  mkdirSync(bundleDir, { recursive: true });
  mkdirSync(workRoot, { recursive: true });

  let runtime;
  let exitCode = 0;

  try {
    runtime = await bundleSmokeRuntime(bundleDir);
    const { getProvider, detectSubscriptions, killAll, liveCount, newSubscription, newId } = runtime;

    const ac = new AbortController();
    const onSigInt = () => ac.abort();
    process.once('SIGINT', onSigInt);

    try {
      console.log('Detecting local subscriptions...');
      const detected = await detectSubscriptions({
        home: os.homedir(),
        extraPathDirs: [],
        existing: [],
        workRoot,
        signal: ac.signal,
      });

      if (detected.length === 0) {
        console.log('No local CLIs or Ollama server detected.');
        return;
      }

      const entries = [];
      for (const item of detected) {
        const sub = makeSubscriptionFromDetected(item, newSubscription);
        const provider = getProvider(item.kind);
        const probe = item.probe;

        let models = [];
        if (probe.ok) {
          try {
            models = await provider.listModels(makeContext(sub, workRoot, ac.signal, 30_000));
          } catch {
            models = [];
          }
        }
        entries.push({ detected: item, sub, provider, probe, models });
      }

      const tableRows = entries.map(({ detected: d, probe, models }) => [
        d.kind,
        d.suggestedLabel,
        formatProbeStatus(probe),
        String(models.length),
        models[0]?.id ?? '-',
      ]);
      console.log('');
      console.log(formatTable(['kind', 'label', 'probe', 'models', 'sample model'], tableRows));

      if (!sendMode) {
        return;
      }

      const targets = entries.filter(({ detected: d, probe }) => {
        if (kinds.length > 0 && !kinds.includes(d.kind)) return false;
        return probe.ok;
      });

      if (kinds.length > 0) {
        for (const k of kinds) {
          if (!targets.some((t) => t.detected.kind === k)) {
            console.error(`\n[FAIL] Requested kind "${k}" is not detected or not signed in.`);
            exitCode = 1;
          }
        }
      }

      if (targets.length === 0) {
        console.error('\n[FAIL] No signed-in subscriptions selected for --send.');
        exitCode = 1;
        return;
      }

      const beforeOpenCode = listOpenCodeServePids();
      const codexResults = [];

      console.log('\nRunning --send smoke turns...');
      for (const target of targets) {
        const { detected: d, sub, provider, models } = target;
        const picked = pickModel(d.kind, models);
        if (!picked) {
          console.error(`\n[FAIL] ${d.suggestedLabel} (${d.kind}): no model available to test.`);
          exitCode = 1;
          continue;
        }

        const effort = picked.efforts?.includes('low') ? 'low' : undefined;
        const req = makeSmokeRequest(picked.id, effort, newId);
        const ctx = makeContext(sub, workRoot, ac.signal, 60_000);

        let text = '';
        let usage = null;
        let terminalError = null;
        let doneReason = null;

        for await (const ev of provider.send(req, ctx)) {
          if (ev.type === 'text') {
            text += ev.delta;
          } else if (ev.type === 'usage') {
            usage = ev.usage;
          } else if (ev.type === 'error') {
            terminalError = ev.error;
          } else if (ev.type === 'done') {
            doneReason = ev.reason;
          }
        }

        const statusStr = terminalError
          ? `ERROR (${terminalError.code}: ${terminalError.message})`
          : `OK (${doneReason ?? 'complete'})`;
        const usageStr = usage ? JSON.stringify(usage) : 'none';
        const cleanText = text.trim().replace(/\s+/g, ' ');

        console.log(`\n- ${d.suggestedLabel} [${d.kind}] model=${picked.id}`);
        console.log(`  status: ${statusStr}`);
        console.log(`  output: ${cleanText || '(empty)'}`);
        console.log(`  usage:  ${usageStr}`);

        if (d.kind === 'antigravity' && terminalError?.code === 'unsafe-mode') {
          console.error('  [FAIL] Antigravity returned unsafe-mode! Strict permission gate failed.');
          exitCode = 1;
        }

        const succeeded = !terminalError && (doneReason === 'complete' || doneReason === 'truncated');
        if (!succeeded) {
          exitCode = 1;
        }
        if (d.kind === 'codex') {
          codexResults.push({ label: d.suggestedLabel, succeeded });
        }
      }

      if (codexResults.length >= 2) {
        const failedCodex = codexResults.filter((r) => !r.succeeded);
        if (failedCodex.length > 0) {
          console.error(
            `\n[FAIL] Multiple Codex homes detected (${codexResults.length}), but not all completed: ${failedCodex.map((r) => r.label).join(', ')}`,
          );
          exitCode = 1;
        } else {
          console.log(`\n[PASS] Multiple Codex homes (${codexResults.length}) all completed turns.`);
        }
      }

      const afterOpenCode = listOpenCodeServePids();
      const newServeService = [];
      for (const [pid, cmd] of afterOpenCode.entries()) {
        if (!beforeOpenCode.has(pid) && /opencode\s+serve\b.*--service/i.test(cmd)) {
          newServeService.push(`${pid} ${cmd}`);
        }
      }
      if (newServeService.length > 0) {
        console.error(
          `\n[FAIL] New "opencode serve --service" process(es) appeared:\n  ${newServeService.join('\n  ')}`,
        );
        exitCode = 1;
      }
    } finally {
      process.removeListener('SIGINT', onSigInt);
      await killAll(true);
      const remaining = liveCount();
      if (remaining !== 0) {
        console.error(`\n[FAIL] Expected liveCount() === 0 after cleanup, got ${remaining}.`);
        exitCode = 1;
      }
    }
  } finally {
    try {
      rmSync(tempRoot, { recursive: true, force: true });
    } catch {
      // ignore temp cleanup failure
    }
  }

  if (exitCode !== 0) {
    process.exit(exitCode);
  }
}

await main();

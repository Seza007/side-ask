import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type * as C from '../../src/contracts';
import { newSubscription } from '../../src/core/settings';
import { detectSubscriptions } from '../../src/providers/detect';
import { killAll, liveCount } from '../../src/providers/process';

const tempDirs: string[] = [];
let savedPath: string | undefined;

async function makeTempDir(prefix = 'side-ask-detect-'): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function writeFakeExec(dir: string, name: string, jsBody: string, mode = 0o755): Promise<string> {
  await mkdir(dir, { recursive: true });
  const filePath = path.join(dir, name);
  await writeFile(filePath, `#!/usr/bin/env node\n${jsBody}\n`, { encoding: 'utf8', mode });
  await chmod(filePath, mode);
  return filePath;
}

async function writeStubsShadowingSystem(dir: string): Promise<void> {
  // Fast stubs for CLIs that may exist in /usr/bin on the test host
  await writeFakeExec(
    dir,
    'commandcode',
    `console.log('ok'); process.exit(0);`,
  );
  await writeFakeExec(
    dir,
    'gemini',
    `console.log('gemini-2.5-pro (Pro)'); process.exit(0);`,
  );
  await writeFakeExec(
    dir,
    'ollama',
    `process.exit(0);`,
  );
}

beforeEach(() => {
  savedPath = process.env.PATH;
  process.env.PATH = path.dirname(process.execPath);
});

afterEach(async () => {
  process.env.PATH = savedPath;
  await killAll(true);
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe('providers/detect', () => {
  it('detects installed CLIs, nvm binaries, sibling Codex and Claude profiles, and Ollama', async () => {
    const home = await makeTempDir('side-ask-home-');
    const workRoot = await makeTempDir('side-ask-work-');
    const localBin = path.join(home, '.local', 'bin');
    const nvmBin = path.join(home, '.nvm', 'versions', 'node', 'v22.9.0', 'bin');

    const claudeBin = await writeFakeExec(
      nvmBin,
      'claude',
      `console.log(JSON.stringify({ loggedIn: true, email: process.env.CLAUDE_CONFIG_DIR || 'default-claude' }));`,
    );
    const codexBin = await writeFakeExec(
      localBin,
      'codex',
      `console.log('Codex account: ' + (process.env.CODEX_HOME || 'default'));`,
    );
    await writeFakeExec(
      localBin,
      'agy',
      `console.log('gemini-4-hydrogen-low\\tGemini 4 Hydrogen Low');`,
    );
    await writeStubsShadowingSystem(localBin);

    // Default homes should NOT create duplicate sibling entries
    await mkdir(path.join(home, '.codex'), { recursive: true });
    await writeFile(path.join(home, '.codex', 'auth.json'), '{}', 'utf8');
    await mkdir(path.join(home, '.claude'), { recursive: true });
    await writeFile(path.join(home, '.claude', '.credentials.json'), '{}', 'utf8');

    // Sibling Codex homes: .codex-second has auth.json, .codex-empty does not
    const codexSecond = path.join(home, '.codex-second');
    await mkdir(codexSecond, { recursive: true });
    await writeFile(path.join(codexSecond, 'auth.json'), '{}', 'utf8');
    await mkdir(path.join(home, '.codex-empty'), { recursive: true });

    // Sibling Claude homes: .claude-work (.credentials.json), .claude-alt (settings.json), .claude-empty (neither)
    const claudeWork = path.join(home, '.claude-work');
    await mkdir(claudeWork, { recursive: true });
    await writeFile(path.join(claudeWork, '.credentials.json'), '{}', 'utf8');
    const claudeAlt = path.join(home, '.claude-alt');
    await mkdir(claudeAlt, { recursive: true });
    await writeFile(path.join(claudeAlt, 'settings.json'), '{}', 'utf8');
    await mkdir(path.join(home, '.claude-empty'), { recursive: true });

    const detected = await detectSubscriptions({
      home,
      extraPathDirs: [],
      existing: [],
      workRoot,
      signal: new AbortController().signal,
    });

    const claudeDefault = detected.find((d) => d.kind === 'claude' && !d.profileHome);
    expect(claudeDefault).toBeDefined();
    expect(claudeDefault?.binaryPath).toBe(claudeBin);
    expect(claudeDefault?.suggestedLabel).toBe('Claude');
    expect(claudeDefault?.probe.ok).toBe(true);
    expect(claudeDefault?.probe.account).toBe('default-claude');

    const codexDefault = detected.find((d) => d.kind === 'codex' && !d.profileHome);
    expect(codexDefault).toBeDefined();
    expect(codexDefault?.binaryPath).toBe(codexBin);
    expect(codexDefault?.probe.ok).toBe(true);
    expect(codexDefault?.probe.account).toBe('Codex account: default');

    const codexSiblings = detected.filter((d) => d.kind === 'codex' && d.profileHome);
    expect(codexSiblings).toHaveLength(1);
    expect(codexSiblings[0]).toMatchObject({
      kind: 'codex',
      binaryPath: codexBin,
      profileHome: codexSecond,
      suggestedLabel: 'Codex (second)',
      alreadyAdded: false,
    });
    expect(codexSiblings[0]?.probe.ok).toBe(true);
    expect(codexSiblings[0]?.probe.account).toBe(`Codex account: ${codexSecond}`);

    const claudeSiblings = detected.filter((d) => d.kind === 'claude' && d.profileHome);
    expect(claudeSiblings).toHaveLength(2);
    expect(claudeSiblings.map((d) => d.suggestedLabel)).toEqual(['Claude (alt)', 'Claude (work)']);
    expect(claudeSiblings.find((d) => d.profileHome === claudeWork)?.probe.account).toBe(claudeWork);
    expect(claudeSiblings.find((d) => d.profileHome === claudeAlt)?.probe.account).toBe(claudeAlt);

    const agyDefault = detected.find((d) => d.kind === 'antigravity');
    expect(agyDefault?.probe.ok).toBe(true);

    const ollama = detected.find((d) => d.kind === 'ollama');
    expect(ollama).toBeDefined();
    expect(ollama?.binaryPath).toBeUndefined();
    expect(ollama?.suggestedLabel).toBe('Ollama');
    if (!ollama?.probe.ok) {
      expect(ollama?.probe.error?.code).toBe('server-not-running');
      expect(ollama?.probe.error?.fix?.command).toBe('ollama serve');
    }

    expect(liveCount()).toBe(0);
  });

  it('ignores non-executable files and respects extraPathDirs precedence', async () => {
    const home = await makeTempDir('side-ask-home-');
    const workRoot = await makeTempDir('side-ask-work-');
    const extraDir = await makeTempDir('side-ask-extra-');
    const localBin = path.join(home, '.local', 'bin');

    await writeStubsShadowingSystem(extraDir);
    // Non-executable claude in extraDir must be ignored and fall through to localBin
    const claudeNonExec = await writeFakeExec(extraDir, 'claude', 'process.exit(0);', 0o644);
    const claudeFallback = await writeFakeExec(
      localBin,
      'claude',
      `console.log(JSON.stringify({ loggedIn: true, email: 'fallback@example.com' }));`,
    );
    // Executable codex in extraDir should win over localBin codex
    const codexExtra = await writeFakeExec(extraDir, 'codex', `console.log('extra-codex');`);
    await writeFakeExec(localBin, 'codex', `console.log('local-codex');`);

    const detected = await detectSubscriptions({
      home,
      extraPathDirs: [extraDir],
      existing: [],
      workRoot,
      signal: new AbortController().signal,
    });

    const claude = detected.find((d) => d.kind === 'claude');
    expect(claude?.binaryPath).not.toBe(claudeNonExec);
    expect(claude?.binaryPath).toBe(claudeFallback);
    expect(claude?.probe.ok).toBe(true);

    const codex = detected.find((d) => d.kind === 'codex');
    expect(codex?.binaryPath).toBe(codexExtra);
    expect(codex?.probe.ok).toBe(true);
    expect(codex?.probe.account).toBe('extra-codex');
    expect(liveCount()).toBe(0);
  });

  it('computes alreadyAdded using realpathSync (with path.resolve fallback) and default binary matching', async () => {
    const home = await makeTempDir('side-ask-home-');
    const workRoot = await makeTempDir('side-ask-work-');
    const realBinDir = await makeTempDir('side-ask-realbin-');
    const linkDir = await makeTempDir('side-ask-linkdir-');
    const localBin = path.join(home, '.local', 'bin');
    await mkdir(localBin, { recursive: true });

    await writeStubsShadowingSystem(localBin);

    const realClaude = await writeFakeExec(
      realBinDir,
      'claude',
      `console.log(JSON.stringify({ loggedIn: true, email: 'a@b.c' }));`,
    );
    const symlinkedClaudeInPath = path.join(localBin, 'claude');
    await symlink(realClaude, symlinkedClaudeInPath);

    const claudeExplicitAlias = path.join(linkDir, 'claude-alias');
    await symlink(realClaude, claudeExplicitAlias);

    const codexBin = await writeFakeExec(localBin, 'codex', `console.log('ok');`);
    const codexSecond = path.join(home, '.codex-second');
    await mkdir(codexSecond, { recursive: true });
    await writeFile(path.join(codexSecond, 'auth.json'), '{}', 'utf8');

    const codexSecondLink = path.join(linkDir, 'codex-second-link');
    await symlink(codexSecond, codexSecondLink);

    const claudeWork = path.join(home, '.claude-work');
    await mkdir(claudeWork, { recursive: true });
    await writeFile(path.join(claudeWork, '.credentials.json'), '{}', 'utf8');

    const existingClaude = newSubscription('claude', 'My Claude');
    existingClaude.binaryPath = claudeExplicitAlias;

    const existingCodexSibling = newSubscription('codex', 'My Codex 2');
    // Leave binaryPath unset -> should match default auto-detected codex binary
    existingCodexSibling.profileHome = codexSecondLink;

    const existingCodexNonexistent = newSubscription('codex', 'Old Codex');
    existingCodexNonexistent.binaryPath = path.join(linkDir, 'does-not-exist', 'codex');

    const existingOllama = newSubscription('ollama', 'Local Ollama');

    const detected = await detectSubscriptions({
      home,
      extraPathDirs: [],
      existing: [existingClaude, existingCodexSibling, existingCodexNonexistent, existingOllama],
      workRoot,
      signal: new AbortController().signal,
    });

    const claudeDefault = detected.find((d) => d.kind === 'claude' && !d.profileHome);
    expect(claudeDefault?.alreadyAdded).toBe(true);

    const claudeSibling = detected.find((d) => d.kind === 'claude' && d.profileHome === claudeWork);
    expect(claudeSibling?.alreadyAdded).toBe(false);

    const codexDefault = detected.find((d) => d.kind === 'codex' && !d.profileHome);
    expect(codexDefault?.binaryPath).toBe(codexBin);
    expect(codexDefault?.alreadyAdded).toBe(false);

    const codexSibling = detected.find((d) => d.kind === 'codex' && d.profileHome === codexSecond);
    expect(codexSibling?.alreadyAdded).toBe(true);

    const ollama = detected.find((d) => d.kind === 'ollama');
    expect(ollama?.alreadyAdded).toBe(true);
    expect(liveCount()).toBe(0);
  });

  it('aborts promptly on pre-aborted and mid-probe AbortSignals without leaving live processes', async () => {
    const home = await makeTempDir('side-ask-home-');
    const workRoot = await makeTempDir('side-ask-work-');
    const localBin = path.join(home, '.local', 'bin');
    await writeStubsShadowingSystem(localBin);

    // Pre-aborted signal returns immediately
    const preAborted = new AbortController();
    preAborted.abort();
    const resPre = await detectSubscriptions({
      home,
      extraPathDirs: [],
      existing: [],
      workRoot,
      signal: preAborted.signal,
    });
    expect(resPre).toEqual([]);
    expect(liveCount()).toBe(0);

    // Hanging binary should be killed promptly when signal aborts
    await writeFakeExec(localBin, 'claude', `setInterval(() => {}, 1000);`);
    const ac = new AbortController();
    const startedAt = Date.now();
    setTimeout(() => ac.abort(), 80);

    const resMid = await detectSubscriptions({
      home,
      extraPathDirs: [],
      existing: [],
      workRoot,
      signal: ac.signal,
    });

    const elapsedMs = Date.now() - startedAt;
    expect(resMid).toEqual([]);
    expect(elapsedMs).toBeLessThan(3000);
    expect(liveCount()).toBe(0);
  });
});

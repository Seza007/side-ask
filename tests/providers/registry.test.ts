import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type * as C from '../../src/contracts';
import { newSubscription } from '../../src/core/settings';
import { anthropicProvider } from '../../src/providers/http/anthropic';
import { ollamaProvider } from '../../src/providers/http/ollama';
import { openaiProvider } from '../../src/providers/http/openai';
import { killAll, liveCount } from '../../src/providers/process';
import { getProvider } from '../../src/providers/registry';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'side-ask-registry-'));
  tempDirs.push(dir);
  return dir;
}

async function makeNodeScript(dir: string, name: string, body: string): Promise<string> {
  const filePath = path.join(dir, name);
  await writeFile(filePath, `#!/usr/bin/env node\n${body}\n`, { encoding: 'utf8', mode: 0o755 });
  await chmod(filePath, 0o755);
  return filePath;
}

function makeCtx(
  workRoot: string,
  sub: C.Subscription,
  signal: AbortSignal = new AbortController().signal,
): C.ProviderContext {
  return {
    subscription: sub,
    signal,
    resolveSecret: () => null,
    workRoot,
    extraPathDirs: [],
    timeouts: { firstEventMs: 5000, idleMs: 5000 },
  };
}

function makeReq(modelId = 'test-model'): C.ChatRequest {
  return {
    requestId: 'req-reg-1',
    modelId,
    system: 'Be concise.',
    turns: [{ role: 'user', content: 'Hi' }],
    flatPrompt: 'Hi',
    flatPromptWithSystem: '<system>\nBe concise.\n</system>\n\nHi',
    estimatedTokens: 10,
  };
}

afterEach(async () => {
  await killAll(true);
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe('providers/registry', () => {
  it('wires all 10 provider kinds with matching kind and valid stream mode', () => {
    const expected: Array<[C.ProviderKind, 'token' | 'block']> = [
      ['claude', 'token'],
      ['codex', 'block'],
      ['antigravity', 'token'],
      ['commandcode', 'token'],
      ['gemini', 'token'],
      ['opencode', 'block'],
      ['custom-cli', 'token'],
      ['ollama', 'token'],
      ['openai-http', 'token'],
      ['anthropic-http', 'token'],
    ];

    for (const [kind, streams] of expected) {
      const provider = getProvider(kind);
      expect(provider.kind).toBe(kind);
      expect(provider.streams).toBe(streams);
      expect(typeof provider.send).toBe('function');
      expect(typeof provider.listModels).toBe('function');
      expect(typeof provider.probe).toBe('function');
    }

    expect(getProvider('claude')).toBe(getProvider('claude'));
    expect(getProvider('codex')).toBe(getProvider('codex'));
    expect(getProvider('ollama')).toBe(ollamaProvider);
    expect(getProvider('openai-http')).toBe(openaiProvider);
    expect(getProvider('anthropic-http')).toBe(anthropicProvider);
  });

  it('returns actionable open-settings error when custom-cli config is missing', async () => {
    const workRoot = await makeTempDir();
    const sub = newSubscription('custom-cli', 'My Custom');
    const provider = getProvider('custom-cli');
    const ctx = makeCtx(workRoot, sub);

    const probeResult = await provider.probe(ctx);
    expect(probeResult).toEqual({
      ok: false,
      error: {
        code: 'unknown',
        message: 'Custom CLI configuration is missing.',
        fix: { label: 'Open settings', action: 'open-settings' },
      },
    });

    const models = await provider.listModels(ctx);
    expect(models).toEqual([]);

    const events: C.StreamEvent[] = [];
    for await (const ev of provider.send(makeReq(), ctx)) {
      events.push(ev);
    }
    expect(events).toEqual([
      {
        type: 'error',
        error: {
          code: 'unknown',
          message: 'Custom CLI configuration is missing.',
          fix: { label: 'Open settings', action: 'open-settings' },
        },
      },
    ]);
  });

  it('yields done/cancelled on pre-aborted signal even when custom-cli config is missing', async () => {
    const workRoot = await makeTempDir();
    const sub = newSubscription('custom-cli', 'My Custom');
    const ac = new AbortController();
    ac.abort();

    const events: C.StreamEvent[] = [];
    for await (const ev of getProvider('custom-cli').send(makeReq(), makeCtx(workRoot, sub, ac.signal))) {
      events.push(ev);
    }
    expect(events).toEqual([{ type: 'done', reason: 'cancelled' }]);
  });

  it('constructs a working custom-cli provider per call from ctx.subscription.custom', async () => {
    const dir = await makeTempDir();
    const workRoot = await makeTempDir();
    const binPath = await makeNodeScript(
      dir,
      'my-custom-cli',
      `
const args = process.argv.slice(2);
if (args[0] === '--version') {
  console.log('my-custom-cli 1.2.3');
  process.exit(0);
}
if (args[0] === '--models') {
  console.log('alpha\\tAlpha Model');
  console.log('beta\\tBeta Model');
  process.exit(0);
}
const modelIdx = args.indexOf('--model');
const model = modelIdx >= 0 ? args[modelIdx + 1] : 'unknown';
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => { input += c; });
process.stdin.on('end', () => {
  console.log(JSON.stringify({ delta: { text: 'reply:' + model + ':' + input.includes('<system>') } }));
});
`,
    );

    const provider = getProvider('custom-cli');

    const subA = newSubscription('custom-cli', 'Custom A');
    subA.binaryPath = binPath;
    subA.custom = {
      args: ['--model', '{{model}}'],
      promptVia: 'stdin',
      output: 'ndjson',
      textPath: 'delta.text',
      modelsArgs: ['--models'],
    };

    const probeA = await provider.probe(makeCtx(workRoot, subA));
    expect(probeA.ok).toBe(true);
    expect(probeA.version).toBe('my-custom-cli 1.2.3');
    expect(probeA.binary).toBe(binPath);

    const modelsA = await provider.listModels(makeCtx(workRoot, subA));
    expect(modelsA).toEqual([
      { id: 'alpha', label: 'Alpha Model' },
      { id: 'beta', label: 'Beta Model' },
    ]);

    const eventsA: C.StreamEvent[] = [];
    for await (const ev of provider.send(makeReq('alpha'), makeCtx(workRoot, subA))) {
      eventsA.push(ev);
    }
    expect(eventsA).toEqual([
      { type: 'text', delta: 'reply:alpha:true' },
      { type: 'done', reason: 'complete' },
    ]);

    // Verify per-call custom config switching on the same singleton provider instance
    const subB = newSubscription('custom-cli', 'Custom B');
    subB.binaryPath = binPath;
    subB.custom = {
      args: ['--model', '{{model}}', '--system', '{{system}}'],
      promptVia: 'stdin',
      output: 'ndjson',
      textPath: 'delta.text',
    };

    const eventsB: C.StreamEvent[] = [];
    for await (const ev of provider.send(makeReq('beta'), makeCtx(workRoot, subB))) {
      eventsB.push(ev);
    }
    expect(eventsB).toEqual([
      { type: 'text', delta: 'reply:beta:false' },
      { type: 'done', reason: 'complete' },
    ]);
    expect(liveCount()).toBe(0);
  });
});

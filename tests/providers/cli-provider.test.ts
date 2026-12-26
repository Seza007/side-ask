import { chmod, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import type * as C from '../../src/contracts';
import { createCliProvider } from '../../src/providers/cli-provider';
import { antigravityAdapter } from '../../src/providers/cli/antigravity';
import { customAdapter } from '../../src/providers/cli/custom';
import { killAll, liveCount } from '../../src/providers/process';

const MOCK_CLI = fileURLToPath(new URL('../fixtures/mock-cli.mjs', import.meta.url));
const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'side-ask-cliprov-'));
  tempDirs.push(dir);
  return dir;
}

async function makeNodeWrapper(dir: string, name: string, jsBody: string): Promise<string> {
  const binPath = path.join(dir, name);
  const content = `#!/usr/bin/env node\n${jsBody}\n`;
  await writeFile(binPath, content, { encoding: 'utf8', mode: 0o755 });
  await chmod(binPath, 0o755);
  return binPath;
}

function makeMockAdapter(mode: string, extra: Partial<C.CliAdapter> = {}): C.CliAdapter {
  return {
    kind: 'custom-cli',
    streams: 'token',
    binaryNames: [],
    systemVia: 'prompt',
    chat() {
      return { args: [mode], stdin: '' };
    },
    parser() {
      return {
        line(raw) {
          try {
            const parsed = JSON.parse(raw.trim()) as C.StreamEvent;
            if (parsed && typeof parsed.type === 'string') {
              return [parsed];
            }
          } catch {
            // ignore non-JSON
          }
          return [];
        },
        end(exit) {
          if (exit.code !== 0 || exit.signal !== null) {
            return [
              {
                type: 'error',
                error: {
                  code: 'not-logged-in',
                  message: `exit ${exit.code}: ${exit.stderr}`.trim(),
                  detail: exit.stderr,
                },
              },
            ];
          }
          return [{ type: 'done', reason: 'complete' }];
        },
      };
    },
    probeCall: {
      args: ['probe'],
      parse(stdout, exit) {
        return exit.code === 0 ? { ok: true, account: stdout.trim() || undefined } : { ok: false };
      },
    },
    ...extra,
  };
}

function makeSub(binaryPath: string | undefined, overrides: Partial<C.Subscription> = {}): C.Subscription {
  return {
    id: 'sub-test',
    kind: 'custom-cli',
    label: 'Test CLI',
    enabled: true,
    binaryPath,
    env: [],
    extraArgs: [],
    inheritApiKeyEnv: false,
    loadUserConfig: false,
    manualModels: [],
    models: [],
    ...overrides,
  };
}

function makeCtx(
  workRoot: string,
  sub: C.Subscription,
  opts: {
    signal?: AbortSignal;
    secrets?: Record<string, string>;
    firstEventMs?: number;
    idleMs?: number;
    exitGraceMs?: number;
  } = {},
): C.ProviderContext {
  const secrets = opts.secrets ?? {};
  const timeouts = {
    firstEventMs: opts.firstEventMs ?? 5000,
    idleMs: opts.idleMs ?? 5000,
    ...(opts.exitGraceMs !== undefined ? { exitGraceMs: opts.exitGraceMs } : {}),
  } as C.ProviderContext['timeouts'];
  return {
    subscription: sub,
    signal: opts.signal ?? new AbortController().signal,
    resolveSecret: (id) => secrets[id] ?? null,
    workRoot,
    extraPathDirs: [],
    timeouts,
  };
}

function makeReq(overrides: Partial<C.ChatRequest> = {}): C.ChatRequest {
  return {
    requestId: 'req-1',
    modelId: 'model-1',
    system: 'Be brief.',
    turns: [{ role: 'user', content: 'Hi' }],
    flatPrompt: 'Hi',
    flatPromptWithSystem: '<system>\nBe brief.\n</system>\n\nHi',
    estimatedTokens: 50,
    ...overrides,
  };
}

async function collect(iter: AsyncIterable<C.StreamEvent>): Promise<C.StreamEvent[]> {
  const out: C.StreamEvent[] = [];
  for await (const ev of iter) {
    out.push(ev);
  }
  return out;
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

afterEach(async () => {
  await killAll(true);
  expect(liveCount()).toBe(0);
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('createCliProvider with mock-cli.mjs modes', () => {
  it('1. split-chunks preserves multi-byte UTF-8 and enforces single terminal done event', async () => {
    const workRoot = await makeTempDir();
    const provider = createCliProvider(makeMockAdapter('split-chunks'));
    const events = await collect(provider.send(makeReq(), makeCtx(workRoot, makeSub(MOCK_CLI))));

    expect(events).toEqual([
      { type: 'text', delta: 'Hello 🚀 ' },
      { type: 'text', delta: '∑(α ∈ ℝ) ≠ ∞ 🧪 ' },
      { type: 'text', delta: '∫ f(x) dx ≤ π 👨‍👩‍👧‍👦' },
      { type: 'done', reason: 'complete' },
    ]);
    expect(liveCount()).toBe(0);
    expect(await readdir(path.join(workRoot, 'tmp'))).toEqual([]);
  });

  it('2. hang triggers firstEventMs timeout, kills child, and emits error/timeout', async () => {
    const workRoot = await makeTempDir();
    const provider = createCliProvider(makeMockAdapter('hang'));
    const events = await collect(
      provider.send(makeReq(), makeCtx(workRoot, makeSub(MOCK_CLI), { firstEventMs: 120, idleMs: 5000 })),
    );

    expect(events).toHaveLength(1);
    expect(events[0]?.type).toBe('error');
    if (events[0]?.type === 'error') {
      expect(events[0].error.code).toBe('timeout');
    }
    expect(liveCount()).toBe(0);
    expect(await readdir(path.join(workRoot, 'tmp'))).toEqual([]);
  });

  it('3. ignore-sigterm + abort kills process cleanly and emits done/cancelled', async () => {
    const workRoot = await makeTempDir();
    const ac = new AbortController();
    const provider = createCliProvider(makeMockAdapter('ignore-sigterm'));

    setTimeout(() => ac.abort(), 80);
    const events = await collect(
      provider.send(makeReq(), makeCtx(workRoot, makeSub(MOCK_CLI), { signal: ac.signal })),
    );

    expect(events).toEqual([{ type: 'done', reason: 'cancelled' }]);
    expect(liveCount()).toBe(0);
  }, 10000);

  it('4. spawn-grandchild + abort kills entire process group including grandchild', async () => {
    const workRoot = await makeTempDir();
    const ac = new AbortController();
    let grandchildPid: number | undefined;

    const adapter = makeMockAdapter('spawn-grandchild', {
      parser() {
        return {
          line(raw) {
            const match = /GRANDCHILD_PID=(\d+)/.exec(raw);
            if (match) {
              grandchildPid = Number(match[1]);
              return [{ type: 'status', kind: 'working', message: 'spawned' }];
            }
            return [];
          },
          end() {
            return [{ type: 'done', reason: 'complete' }];
          },
        };
      },
    });

    const provider = createCliProvider(adapter);
    const events: C.StreamEvent[] = [];
    for await (const ev of provider.send(makeReq(), makeCtx(workRoot, makeSub(MOCK_CLI), { signal: ac.signal }))) {
      events.push(ev);
      if (ev.type === 'status') {
        ac.abort();
      }
    }

    expect(grandchildPid).toBeTypeOf('number');
    expect(events).toEqual([
      { type: 'status', kind: 'working', message: 'spawned' },
      { type: 'done', reason: 'cancelled' },
    ]);
    expect(liveCount()).toBe(0);
    expect(isPidAlive(grandchildPid!)).toBe(false);
  });

  it('5. exit-3-stderr emits error and preserves stderr detail', async () => {
    const workRoot = await makeTempDir();
    const provider = createCliProvider(makeMockAdapter('exit-3-stderr'));
    const events = await collect(provider.send(makeReq(), makeCtx(workRoot, makeSub(MOCK_CLI))));

    expect(events).toHaveLength(1);
    expect(events[0]?.type).toBe('error');
    if (events[0]?.type === 'error') {
      expect(events[0].error.detail).toContain('authentication failed');
    }
    expect(liveCount()).toBe(0);
  });

  it('6. garbage ignores non-JSON and broken JSON while emitting valid JSON events', async () => {
    const workRoot = await makeTempDir();
    const provider = createCliProvider(makeMockAdapter('garbage'));
    const events = await collect(provider.send(makeReq(), makeCtx(workRoot, makeSub(MOCK_CLI))));

    expect(events).toEqual([
      { type: 'text', delta: 'valid-line' },
      { type: 'done', reason: 'complete' },
    ]);
    expect(liveCount()).toBe(0);
  });

  it('7. no-output on exit 0 emits bad-output error', async () => {
    const workRoot = await makeTempDir();
    const provider = createCliProvider(makeMockAdapter('no-output'));
    const events = await collect(provider.send(makeReq(), makeCtx(workRoot, makeSub(MOCK_CLI))));

    expect(events).toHaveLength(1);
    expect(events[0]?.type).toBe('error');
    if (events[0]?.type === 'error') {
      expect(events[0].error.code).toBe('bad-output');
    }
    expect(liveCount()).toBe(0);
  });
});

describe('what a program can do', () => {
  it('is asked once, and an answer goes on without it', async () => {
    const dir = await makeTempDir();
    const log = path.join(dir, 'log');
    const bin = await makeNodeWrapper(dir, 'tool', `require('fs').appendFileSync(${JSON.stringify(log)}, process.argv.slice(2).join(' ') + '\\n');
      if (process.argv[2] === 'features') console.log('shell');`);
    const provider = (args: string[]): C.SubscriptionProvider => createCliProvider(makeMockAdapter('', {
      featuresCall: { args, parse: (stdout) => stdout.split('\n').filter(Boolean) },
      chat: (_req, _sub, _dirs, features = []) => ({ args: ['chat', ...features], stdin: '' }),
    }));
    const ask = (one: C.SubscriptionProvider): Promise<C.StreamEvent[]> => collect(one.send(makeReq(), makeCtx(dir, makeSub(bin))));
    const good = provider(['features']);
    await ask(good);
    await ask(good);
    await ask(provider(['nothing']));
    expect((await readFile(log, 'utf8')).trim().split('\n')).toEqual(['features', 'chat shell', 'chat shell', 'nothing', 'chat']);
  });
});

describe('createCliProvider safety, timeouts, fallback, secrets, listModels, probe', () => {
  it('returns done/cancelled immediately on pre-aborted signal without spawning', async () => {
    const workRoot = await makeTempDir();
    const ac = new AbortController();
    ac.abort();

    const provider = createCliProvider(makeMockAdapter('hang'));
    const events = await collect(
      provider.send(makeReq(), makeCtx(workRoot, makeSub(MOCK_CLI), { signal: ac.signal })),
    );

    expect(events).toEqual([{ type: 'done', reason: 'cancelled' }]);
    expect(liveCount()).toBe(0);
  });

  it('returns binary-missing when binary cannot be found', async () => {
    const workRoot = await makeTempDir();
    const provider = createCliProvider(makeMockAdapter('no-output'));
    const events = await collect(
      provider.send(makeReq(), makeCtx(workRoot, makeSub('/nonexistent/side-ask-missing-bin'))),
    );

    expect(events).toHaveLength(1);
    expect(events[0]?.type).toBe('error');
    if (events[0]?.type === 'error') {
      expect(events[0].error.code).toBe('binary-missing');
    }
  });

  it('resets idle timer on status events and triggers idle timeout when stalled after first event', async () => {
    const workRoot = await makeTempDir();
    const binDir = await makeTempDir();
    const bin = await makeNodeWrapper(
      binDir,
      'idle-test.mjs',
      `
      const mode = process.argv[2];
      if (mode === 'keepalive') {
        console.log(JSON.stringify({ type: 'status', kind: 'working', message: 'step1' }));
        setTimeout(() => console.log(JSON.stringify({ type: 'status', kind: 'working', message: 'step2' })), 60);
        setTimeout(() => console.log(JSON.stringify({ type: 'text', delta: 'ok' })), 120);
        setTimeout(() => process.exit(0), 130);
      } else {
        console.log(JSON.stringify({ type: 'status', kind: 'working', message: 'started' }));
        setInterval(() => {}, 1000);
      }
      `,
    );

    const keepEvents = await collect(
      createCliProvider(makeMockAdapter('keepalive')).send(
        makeReq(),
        makeCtx(workRoot, makeSub(bin), { firstEventMs: 300, idleMs: 110 }),
      ),
    );
    expect(keepEvents).toEqual([
      { type: 'status', kind: 'working', message: 'step1' },
      { type: 'status', kind: 'working', message: 'step2' },
      { type: 'text', delta: 'ok' },
      { type: 'done', reason: 'complete' },
    ]);

    const stallEvents = await collect(
      createCliProvider(makeMockAdapter('stall')).send(
        makeReq(),
        makeCtx(workRoot, makeSub(bin), { firstEventMs: 300, idleMs: 90 }),
      ),
    );
    expect(stallEvents[0]).toEqual({ type: 'status', kind: 'working', message: 'started' });
    expect(stallEvents[1]?.type).toBe('error');
    if (stallEvents[1]?.type === 'error') {
      expect(stallEvents[1].error.code).toBe('timeout');
    }
    expect(liveCount()).toBe(0);
  });

  it('kills agy immediately on unsafe-mode (non-strict init AND text before init)', async () => {
    const workRoot = await makeTempDir();
    const binDir = await makeTempDir();

    const nonStrictBin = await makeNodeWrapper(
      binDir,
      'agy-nonstrict.mjs',
      `
      console.log(JSON.stringify({ event: 'init', init: { permission_mode: 'always-proceed' } }));
      setInterval(() => {}, 1000);
      `,
    );
    const provider = createCliProvider(antigravityAdapter);
    const nonStrictEvents = await collect(
      provider.send(makeReq(), makeCtx(workRoot, makeSub(nonStrictBin, { kind: 'antigravity' }))),
    );
    expect(nonStrictEvents).toHaveLength(1);
    expect(nonStrictEvents[0]?.type).toBe('error');
    if (nonStrictEvents[0]?.type === 'error') {
      expect(nonStrictEvents[0].error.code).toBe('unsafe-mode');
    }
    expect(liveCount()).toBe(0);

    const earlyTextBin = await makeNodeWrapper(
      binDir,
      'agy-early-text.mjs',
      `
      console.log(JSON.stringify({ event: 'step_update', step_update: { text_delta: 'hi' } }));
      setInterval(() => {}, 1000);
      `,
    );
    const earlyEvents = await collect(
      provider.send(makeReq(), makeCtx(workRoot, makeSub(earlyTextBin, { kind: 'antigravity' }))),
    );
    expect(earlyEvents).toHaveLength(1);
    expect(earlyEvents[0]?.type).toBe('error');
    if (earlyEvents[0]?.type === 'error') {
      expect(earlyEvents[0].error.code).toBe('unsafe-mode');
    }
    expect(liveCount()).toBe(0);
  });

  it('keeps last 4 KB of non-JSON stdout as fallback on exit 0 with no text event', async () => {
    const workRoot = await makeTempDir();
    const binDir = await makeTempDir();
    const bin = await makeNodeWrapper(
      binDir,
      'plain-text.mjs',
      `
      process.stdout.write('A'.repeat(5000) + '\\n');
      process.stdout.write('TAIL_OK');
      process.exit(0);
      `,
    );

    const events = await collect(
      createCliProvider(makeMockAdapter('plain')).send(makeReq(), makeCtx(workRoot, makeSub(bin))),
    );
    expect(events).toHaveLength(2);
    expect(events[0]?.type).toBe('text');
    if (events[0]?.type === 'text') {
      expect(Buffer.byteLength(events[0].delta, 'utf8')).toBeLessThanOrEqual(4096);
      expect(events[0].delta.endsWith('TAIL_OK')).toBe(true);
    }
    expect(events[1]).toEqual({ type: 'done', reason: 'complete' });
  });

  it('redacts known secrets and token patterns from stderr and error details', async () => {
    const workRoot = await makeTempDir();
    const binDir = await makeTempDir();
    const secretVal = 'super-custom-secret-value-xyz';
    const bin = await makeNodeWrapper(
      binDir,
      'leak-secret.mjs',
      `
      process.stderr.write('failed with ' + process.env.MY_TOKEN + ' and sk-ant-secretkey1234567890');
      process.exit(1);
      `,
    );

    const sub = makeSub(bin, { env: [{ name: 'MY_TOKEN', secretId: 'sec-1' }] });
    const events = await collect(
      createCliProvider(makeMockAdapter('err')).send(
        makeReq(),
        makeCtx(workRoot, sub, { secrets: { 'sec-1': secretVal } }),
      ),
    );

    expect(events).toHaveLength(1);
    expect(events[0]?.type).toBe('error');
    if (events[0]?.type === 'error') {
      expect(events[0].error.message).not.toContain(secretVal);
      expect(events[0].error.detail).not.toContain(secretVal);
      expect(events[0].error.detail).not.toContain('sk-ant-secretkey1234567890');
      expect(events[0].error.detail).toContain('[REDACTED]');
    }
  });

  it('cleans up custom promptFile in scratch after completion', async () => {
    const workRoot = await makeTempDir();
    const binDir = await makeTempDir();
    const bin = await makeNodeWrapper(
      binDir,
      'read-prompt-file.mjs',
      `
      import fs from 'node:fs';
      const idx = process.argv.indexOf('--file');
      const content = fs.readFileSync(process.argv[idx + 1], 'utf8');
      process.stdout.write(content);
      `,
    );

    const adapter = customAdapter({
      args: ['--file', '{{promptFile}}'],
      promptVia: 'file',
      output: 'text',
    });
    const req = makeReq();
    const events = await collect(
      createCliProvider(adapter).send(req, makeCtx(workRoot, makeSub(bin))),
    );

    const fullText = events
      .filter((e): e is Extract<C.StreamEvent, { type: 'text' }> => e.type === 'text')
      .map((e) => e.delta)
      .join('');
    expect(fullText).toBe(req.flatPromptWithSystem);
    expect(events.at(-1)).toEqual({ type: 'done', reason: 'complete' });
    expect(await readdir(path.join(workRoot, 'tmp'))).toEqual([]);
  });

  it('listModels enforces maxBytes, rejects on failure, and never hangs on abort', async () => {
    const workRoot = await makeTempDir();
    const binDir = await makeTempDir();
    const bigBin = await makeNodeWrapper(
      binDir,
      'big-models.mjs',
      `
      const mode = process.argv[2];
      if (mode === 'ok') {
        console.log('m1\\tModel 1');
      } else if (mode === 'huge') {
        process.stdout.write('x'.repeat(2048));
      } else {
        setInterval(() => {}, 1000);
      }
      `,
    );

    const okProvider = createCliProvider(
      makeMockAdapter('ok', {
        modelsCall: {
          args: ['ok'],
          parse(stdout) {
            return stdout.trim().split('\n').map((l) => {
              const [id, label] = l.split('\t');
              return { id: id!, label: label! };
            });
          },
        },
        staticModels: [{ id: 'fallback', label: 'Fallback' }],
      }),
    );
    expect(await okProvider.listModels(makeCtx(workRoot, makeSub(bigBin)))).toEqual([
      { id: 'm1', label: 'Model 1' },
    ]);

    const staticOnlyProvider = createCliProvider(
      makeMockAdapter('static', {
        staticModels: [{ id: 'fallback', label: 'Fallback' }],
      }),
    );
    expect(await staticOnlyProvider.listModels(makeCtx(workRoot, makeSub(bigBin)))).toEqual([
      { id: 'fallback', label: 'Fallback' },
    ]);

    const hugeProvider = createCliProvider(
      makeMockAdapter('huge', {
        modelsCall: {
          args: ['huge'],
          maxBytes: 100,
          parse: () => [{ id: 'should-not-parse', label: 'X' }],
        },
        staticModels: [{ id: 'fallback', label: 'Fallback' }],
      }),
    );
    await expect(hugeProvider.listModels(makeCtx(workRoot, makeSub(bigBin)))).rejects.toThrow(/size limit/i);

    const ac = new AbortController();
    setTimeout(() => ac.abort(), 50);
    const hangProvider = createCliProvider(
      makeMockAdapter('hang', {
        modelsCall: { args: ['hang'], parse: () => [] },
        staticModels: [{ id: 'fallback', label: 'Fallback' }],
      }),
    );
    await expect(hangProvider.listModels(makeCtx(workRoot, makeSub(bigBin), { signal: ac.signal }))).rejects.toThrow(
      /cancel/i,
    );
    expect(liveCount()).toBe(0);
  });

  it('probe closes stdin, scrubs CLAUDECODE/ELECTRON_RUN_AS_NODE, and populates binary', async () => {
    const workRoot = await makeTempDir();
    const binDir = await makeTempDir();
    const bin = await makeNodeWrapper(
      binDir,
      'probe-check.mjs',
      `
      let stdinData = '';
      process.stdin.setEncoding('utf8');
      process.stdin.on('data', (c) => { stdinData += c; });
      process.stdin.on('end', () => {
        console.log(JSON.stringify({
          stdinLen: stdinData.length,
          hasClaudeCode: 'CLAUDECODE' in process.env,
          hasElectronNode: 'ELECTRON_RUN_AS_NODE' in process.env,
        }));
      });
      `,
    );

    const prevClaude = process.env.CLAUDECODE;
    const prevElectron = process.env.ELECTRON_RUN_AS_NODE;
    process.env.CLAUDECODE = '1';
    process.env.ELECTRON_RUN_AS_NODE = '1';

    try {
      const provider = createCliProvider(
        makeMockAdapter('probe', {
          probeCall: {
            args: ['probe'],
            parse(stdout, exit) {
              const info = JSON.parse(stdout.trim()) as {
                stdinLen: number;
                hasClaudeCode: boolean;
                hasElectronNode: boolean;
              };
              expect(exit.code).toBe(0);
              expect(info).toEqual({ stdinLen: 0, hasClaudeCode: false, hasElectronNode: false });
              return { ok: true, account: 'verified' };
            },
          },
        }),
      );

      const res = await provider.probe(makeCtx(workRoot, makeSub(bin)));
      expect(res).toEqual({ ok: true, account: 'verified', binary: bin });
    } finally {
      if (prevClaude === undefined) delete process.env.CLAUDECODE;
      else process.env.CLAUDECODE = prevClaude;
      if (prevElectron === undefined) delete process.env.ELECTRON_RUN_AS_NODE;
      else process.env.ELECTRON_RUN_AS_NODE = prevElectron;
    }
  });

  it('redacts secrets in plain non-JSON stdout fallback on exit 0 with and without pending done', async () => {
    const workRoot = await makeTempDir();
    const binDir = await makeTempDir();
    const secretVal = 'secret-plain-fallback-xyz';
    const bin = await makeNodeWrapper(
      binDir,
      'plain-secret.mjs',
      `
      const mode = process.argv[2];
      process.stdout.write('key=' + process.env.MY_TOKEN + ' token=sk-ant-plainsecret1234567890\\n');
      if (mode === 'with-done') {
        console.log(JSON.stringify({ type: 'done', reason: 'complete' }));
      }
      process.exit(0);
      `,
    );

    const sub = makeSub(bin, { env: [{ name: 'MY_TOKEN', secretId: 'sec-1' }] });
    for (const mode of ['plain', 'with-done']) {
      const events = await collect(
        createCliProvider(makeMockAdapter(mode)).send(
          makeReq(),
          makeCtx(workRoot, sub, { secrets: { 'sec-1': secretVal } }),
        ),
      );
      expect(events).toHaveLength(2);
      expect(events[0]?.type).toBe('text');
      if (events[0]?.type === 'text') {
        expect(events[0].delta).not.toContain(secretVal);
        expect(events[0].delta).not.toContain('sk-ant-plainsecret1234567890');
        expect(events[0].delta).toContain('key=[REDACTED] token=[REDACTED]');
      }
      expect(events[1]).toEqual({ type: 'done', reason: 'complete' });
    }
  });

  it('stops a lingering process after a terminal event and delivers the parser event', async () => {
    const workRoot = await makeTempDir();
    const binDir = await makeTempDir();
    let grandchildPid: number | undefined;

    const bin = await makeNodeWrapper(
      binDir,
      'linger-after-terminal.mjs',
      `
      import { spawn } from 'node:child_process';
      const mode = process.argv[2];
      if (mode === 'done-linger') {
        const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
        console.log(JSON.stringify({ type: 'status', kind: 'working', message: 'GC=' + child.pid }));
        console.log(JSON.stringify({ type: 'text', delta: 'good answer' }));
        console.log(JSON.stringify({ type: 'done', reason: 'complete' }));
        setInterval(() => {}, 1000);
      } else if (mode === 'error-linger') {
        console.log(JSON.stringify({
          type: 'error',
          error: { code: 'rate-limited', message: '429 rate limit' },
        }));
        process.stdout.end();
        setInterval(() => {}, 1000);
      } else if (mode === 'done-fail-fast') {
        console.log(JSON.stringify({ type: 'done', reason: 'complete' }));
        process.stderr.write('authentication failed');
        process.exit(3);
      }
      `,
    );

    const doneLingerAdapter = makeMockAdapter('done-linger', {
      parser() {
        const base = makeMockAdapter('done-linger').parser();
        return {
          line(raw) {
            const events = base.line(raw);
            for (const ev of events) {
              if (ev.type === 'status') {
                const m = /^GC=(\d+)$/.exec(ev.message);
                if (m) grandchildPid = Number(m[1]);
              }
            }
            return events;
          },
          end: base.end,
        };
      },
    });

    const doneEvents = await collect(
      createCliProvider(doneLingerAdapter).send(
        makeReq(),
        makeCtx(workRoot, makeSub(bin), { idleMs: 400, exitGraceMs: 80 }),
      ),
    );
    expect(doneEvents).toEqual([
      { type: 'status', kind: 'working', message: `GC=${grandchildPid}` },
      { type: 'text', delta: 'good answer' },
      { type: 'done', reason: 'complete' },
    ]);
    expect(grandchildPid).toBeTypeOf('number');
    expect(isPidAlive(grandchildPid!)).toBe(false);
    expect(liveCount()).toBe(0);
    expect(await readdir(path.join(workRoot, 'tmp'))).toEqual([]);

    const errorEvents = await collect(
      createCliProvider(makeMockAdapter('error-linger')).send(
        makeReq(),
        makeCtx(workRoot, makeSub(bin), { idleMs: 400, exitGraceMs: 80 }),
      ),
    );
    expect(errorEvents).toEqual([
      { type: 'error', error: { code: 'rate-limited', message: '429 rate limit' } },
    ]);
    expect(liveCount()).toBe(0);
    expect(await readdir(path.join(workRoot, 'tmp'))).toEqual([]);

    const failFastEvents = await collect(
      createCliProvider(makeMockAdapter('done-fail-fast')).send(
        makeReq(),
        makeCtx(workRoot, makeSub(bin), { idleMs: 5000, exitGraceMs: 500 }),
      ),
    );
    expect(failFastEvents).toHaveLength(1);
    expect(failFastEvents[0]?.type).toBe('error');
    if (failFastEvents[0]?.type === 'error') {
      expect(failFastEvents[0].error.code).toBe('not-logged-in');
      expect(failFastEvents[0].error.detail).toContain('authentication failed');
    }
    expect(liveCount()).toBe(0);
  }, 10000);
});

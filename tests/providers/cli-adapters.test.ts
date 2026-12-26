import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type * as C from '../../src/contracts';
import { antigravityAdapter } from '../../src/providers/cli/antigravity';
import { claudeAdapter } from '../../src/providers/cli/claude';
import { codexAdapter } from '../../src/providers/cli/codex';
import { commandcodeAdapter } from '../../src/providers/cli/commandcode';
import { customAdapter } from '../../src/providers/cli/custom';
import { geminiAdapter } from '../../src/providers/cli/gemini';
import { opencodeAdapter } from '../../src/providers/cli/opencode';
import { tomlString } from '../../src/providers/cli/toml';

function fixturePath(rel: string): string {
  return fileURLToPath(new URL(`../fixtures/${rel}`, import.meta.url));
}

function readFixture(rel: string): string {
  return readFileSync(fixturePath(rel), 'utf8');
}

function parseNdjson(adapter: C.CliAdapter, raw: string, exit: C.ExitInfo = { code: 0, signal: null, stderr: '' }): C.StreamEvent[] {
  const parser = adapter.parser();
  const events: C.StreamEvent[] = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line) continue;
    events.push(...parser.line(line));
  }
  events.push(...parser.end(exit));
  return events;
}

function makeSub(kind: C.ProviderKind, overrides: Partial<C.Subscription> = {}): C.Subscription {
  return {
    id: 'sub-1',
    kind,
    label: kind,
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

function makeReq(overrides: Partial<C.ChatRequest> = {}): C.ChatRequest {
  const system = 'Always cite [L1] and use $math$.';
  const flatPrompt = 'User: What does line 1 say?';
  return {
    requestId: 'req-1',
    modelId: 'test-model',
    system,
    turns: [{ role: 'user', content: 'What does line 1 say?' }],
    flatPrompt,
    flatPromptWithSystem: `<system>\n${system}\n</system>\n\n${flatPrompt}`,
    estimatedTokens: 100,
    ...overrides,
  };
}

const tempDirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('tomlString', () => {
  it('escapes quotes, backslashes, newlines, DEL, and lone surrogates', () => {
    expect(tomlString('say "hi" \\ there\nline2')).toBe('"say \\"hi\\" \\\\ there\\nline2"');
    expect(tomlString('del:\x7f')).toBe('"del:\\u007f"');
    expect(tomlString('lone:\uD800end')).toBe('"lone:\uFFFDend"');
    expect(tomlString('trail:\uDC00')).toBe('"trail:\uFFFD"');
    expect(tomlString('emoji:🚀')).toBe('"emoji:🚀"');
  });
});

describe('shared adapter systemVia contract', () => {
  const adapters: C.CliAdapter[] = [
    claudeAdapter,
    codexAdapter,
    antigravityAdapter,
    commandcodeAdapter,
    geminiAdapter,
    opencodeAdapter,
    customAdapter({ args: ['-m', '{{model}}'], promptVia: 'stdin', output: 'text' }),
    customAdapter({ args: ['-s', '{{system}}', '-m', '{{model}}'], promptVia: 'stdin', output: 'text' }),
  ];

  it('sends flatPromptWithSystem on stdin for every systemVia: "prompt" adapter and flatPrompt for "argv"', () => {
    const req = makeReq();
    for (const adapter of adapters) {
      const sub = makeSub(adapter.kind);
      const dirs: C.WorkDirs = { cwd: '/tmp/cwd', scratch: '/tmp/scratch' };
      const inv = adapter.chat(req, sub, dirs);

      if (adapter.systemVia === 'prompt') {
        if (adapter.kind === 'antigravity') {
          const parsed = JSON.parse(inv.stdin.trim()) as { event: string; message: { role: string; content: string } };
          expect(parsed).toEqual({
            event: 'user',
            message: { role: 'user', content: req.flatPromptWithSystem },
          });
        } else {
          expect(inv.stdin, `${adapter.kind} must send flatPromptWithSystem`).toBe(req.flatPromptWithSystem);
        }
      } else {
        expect(inv.stdin, `${adapter.kind} must send flatPrompt without system`).toBe(req.flatPrompt);
        expect(inv.args.join(' ')).toContain('Always cite [L1]');
      }
    }
  });
});

describe('CLI adapter argv & config behavior', () => {
  it('claude: toggles --safe-mode and --strict-mcp-config based on loadUserConfig and passes --effort for static models', () => {
    const req = makeReq({ modelId: 'haiku', effort: 'low' });
    const safeInv = claudeAdapter.chat(req, makeSub('claude', { extraArgs: ['--foo'] }), { cwd: '/c', scratch: '/s' });
    expect(safeInv.args).toContain('--safe-mode');
    expect(safeInv.args).toContain('--strict-mcp-config');
    expect(safeInv.args).toContain('--effort');
    expect(safeInv.args).toContain('low');
    expect(safeInv.args.at(-1)).toBe('--foo');
    expect(claudeAdapter.staticModels?.map((m) => m.id)).toEqual(['opus', 'sonnet', 'haiku', 'fable']);
    for (const m of claudeAdapter.staticModels ?? []) {
      expect(m.efforts).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
    }

    const userCfgInv = claudeAdapter.chat(req, makeSub('claude', { loadUserConfig: true }), { cwd: '/c', scratch: '/s' });
    expect(userCfgInv.args).not.toContain('--safe-mode');
    expect(userCfgInv.args).not.toContain('--strict-mcp-config');

    const manualNoEffort = makeSub('claude', {
      manualModels: [{ id: 'custom-no-effort', label: 'No Effort', efforts: [] }],
    });
    const noEffortInv = claudeAdapter.chat(
      makeReq({ modelId: 'custom-no-effort', effort: 'high' }),
      manualNoEffort,
      { cwd: '/c', scratch: '/s' },
    );
    expect(noEffortInv.args).not.toContain('--effort');
  });

  it('codex: handles ignore flags, profileName, tomlString instructions, extraArgs, and trailing -', () => {
    const req = makeReq({ modelId: 'gpt-6-luna', effort: 'high', system: 'Quote "x"\x7f\uD800' });
    const dirs = { cwd: '/work/cwd', scratch: '/work/scratch' };

    const invDefault = codexAdapter.chat(req, makeSub('codex', { extraArgs: ['--extra'] }), dirs);
    expect(invDefault.args).toContain('--ignore-user-config');
    expect(invDefault.args).toContain('--ignore-rules');
    expect(invDefault.args).toContain(`developer_instructions=${tomlString(req.system)}`);
    expect(invDefault.args).toContain('model_reasoning_effort="high"');
    expect(invDefault.args.slice(-4)).toEqual(['--extra', '-m', 'gpt-6-luna', '-']);

    // Without tools it cannot read files of the user. A name that this version does not know would end the run.
    const known = codexAdapter.featuresCall!.parse('shell_tool   stable  true\napps  stable  true\nguardianv3.x  removed  false\n\nWARNING: no\n');
    expect(known).toEqual(['shell_tool', 'apps', 'guardianv3.x']);
    const locked = codexAdapter.chat(req, makeSub('codex'), dirs, known).args;
    expect(locked.flatMap((arg, n) => (arg === '--disable' ? [locked[n + 1]] : []))).toEqual(['shell_tool', 'apps']);
    expect(invDefault.args).not.toContain('--disable');
    expect(invDefault.args).toContain('web_search="disabled"');

    const invProfile = codexAdapter.chat(req, makeSub('codex', { profileName: 'work' }), dirs);
    expect(invProfile.args).not.toContain('--ignore-user-config');
    expect(invProfile.args).toContain('--ignore-rules');
    expect(invProfile.args).toContain('-p');
    expect(invProfile.args).toContain('work');

    const invUserCfg = codexAdapter.chat(req, makeSub('codex', { loadUserConfig: true }), dirs);
    expect(invUserCfg.args).not.toContain('--ignore-user-config');
    expect(invUserCfg.args).not.toContain('--ignore-rules');
  });

  it('antigravity: enforces strict toolPermission flags and --no-server', () => {
    const inv = antigravityAdapter.chat(
      makeReq({ modelId: 'gemini-4-hydrogen-high' }),
      makeSub('antigravity', { extraArgs: ['--extra'] }),
      { cwd: '/c', scratch: '/s' },
    );
    expect(inv.args).toEqual([
      '--no-server',
      '--input-format', 'stream-json',
      '--output-format', 'stream-json',
      '--mode', 'plan',
      '--sandbox',
      '--settings', '{"toolPermission":"strict"}',
      '--disable-slash-commands',
      '--model', 'gemini-4-hydrogen-high',
      '--extra',
    ]);
  });

  it('commandcode: offers the efforts of the models that are known to have some', () => {
    const list = 'deepseek/deepseek-v4.1-flash            V4.1 hybrid-attention reasoning\nmoonshotai/kimi-k2.7-code               coding with vision\n';
    const models = commandcodeAdapter.modelsCall!.parse(list);
    expect(models.map(({ efforts }) => efforts)).toEqual([['off', 'low', 'high', 'max'], undefined]);
  });

  it('opencode: runs an agent that may do nothing', () => {
    const { args, env } = opencodeAdapter.chat(makeReq({ modelId: 'p/m' }), makeSub('opencode'), { cwd: '/c', scratch: '/s' });
    const agent = args[args.indexOf('--agent') + 1]!;
    expect(JSON.parse(env!.OPENCODE_CONFIG_CONTENT!).agents[agent].permissions).toEqual([{ action: '*', resource: '*', effect: 'deny' }]);
    expect(args).not.toContain('--auto');
  });

  it('commandcode, gemini, opencode: build expected safe flags', () => {
    const req = makeReq({ modelId: 'm1', effort: 'medium' });
    const ccInv = commandcodeAdapter.chat(req, makeSub('commandcode'), { cwd: '/c', scratch: '/s' });
    expect(ccInv.args).toContain('--max-turns');
    expect(ccInv.args).toContain('1');
    expect(ccInv.args).toContain('--safe-mode');
    expect(ccInv.args).toContain('--effort');
    expect(ccInv.args).toContain('medium');

    const gemSafe = geminiAdapter.chat(req, makeSub('gemini'), { cwd: '/c', scratch: '/s' });
    expect(gemSafe.args).toContain('-e');
    expect(gemSafe.args).toContain('none');
    expect(gemSafe.args).toContain('--allowed-mcp-server-names');
    expect(gemSafe.args).toContain('side-ask-none');

    const gemUser = geminiAdapter.chat(req, makeSub('gemini', { loadUserConfig: true }), { cwd: '/c', scratch: '/s' });
    expect(gemUser.args).not.toContain('-e');
    expect(gemUser.args).not.toContain('--allowed-mcp-server-names');

    const ocInv = opencodeAdapter.chat(req, makeSub('opencode'), { cwd: '/c', scratch: '/s' });
    expect(ocInv.args).toContain('--standalone');
    expect(ocInv.args).toContain('--archived');
    expect(ocInv.args).not.toContain('--auto');
  });

  it('customAdapter: performs array-only substitution, writes 0o600 promptFile, and parses text/ndjson', async () => {
    const scratch = await mkdtemp(path.join(os.tmpdir(), 'side-ask-custom-'));
    tempDirs.push(scratch);

    const fileAdapter = customAdapter({
      args: ['run', '--model={{model}}', '--effort', '{{effort}}', '--sys', '{{system}}', '--file', '{{promptFile}}'],
      promptVia: 'file',
      output: 'ndjson',
      textPath: 'delta.text',
      reasoningPath: 'delta.thinking',
      errorPath: 'err.message',
      textMode: 'snapshot',
      modelsArgs: ['--list'],
    });

    expect(fileAdapter.systemVia).toBe('argv');
    const req = makeReq({ modelId: 'm-1', effort: 'high', system: 'A; rm -rf / && echo "hi"' });
    const inv = fileAdapter.chat(req, makeSub('custom-cli'), { cwd: scratch, scratch });
    expect(inv.stdin).toBe('');
    const expectedFile = path.join(scratch, 'prompt.txt');
    expect(inv.args).toEqual([
      'run',
      '--model=m-1',
      '--effort',
      'high',
      '--sys',
      'A; rm -rf / && echo "hi"',
      '--file',
      expectedFile,
    ]);
    expect(await readFile(expectedFile, 'utf8')).toBe(req.flatPrompt);
    if (process.platform !== 'win32') {
      expect((await stat(expectedFile)).mode & 0o777).toBe(0o600);
    }

    const ndjsonEvents = parseNdjson(
      fileAdapter,
      [
        JSON.stringify({ delta: { thinking: 'plan' } }),
        JSON.stringify({ delta: { text: 'Hel' } }),
        JSON.stringify({ delta: { text: 'Hello' } }),
        JSON.stringify({ delta: { text: 'Conflict' } }),
      ].join('\n'),
    );
    expect(ndjsonEvents).toEqual([
      { type: 'reasoning', delta: 'plan' },
      { type: 'text', delta: 'Hel' },
      { type: 'text', delta: 'lo' },
      { type: 'done', reason: 'complete' },
    ]);

    const errEvents = parseNdjson(fileAdapter, JSON.stringify({ err: { message: 'rate limit 429' } }));
    expect(errEvents).toHaveLength(1);
    expect(errEvents[0]?.type).toBe('error');
    if (errEvents[0]?.type === 'error') {
      expect(errEvents[0].error.code).toBe('rate-limited');
    }

    expect(fileAdapter.modelsCall?.parse('m1\tModel One\nm2\n')).toEqual([
      { id: 'm1', label: 'Model One' },
      { id: 'm2', label: 'm2' },
    ]);

    const textAdapter = customAdapter({
      args: ['--model', '{{model}}'],
      promptVia: 'stdin',
      output: 'text',
    });
    expect(textAdapter.systemVia).toBe('prompt');
    expect(parseNdjson(textAdapter, 'line1\nline2')).toEqual([
      { type: 'text', delta: 'line1' },
      { type: 'text', delta: '\nline2' },
      { type: 'done', reason: 'complete' },
    ]);
  });
});

describe('stream fixture parsing', () => {
  it('parses claude.ndjson and handles snapshot suffix/conflict + errors', () => {
    const events = parseNdjson(claudeAdapter, readFixture('streams/claude.ndjson'));
    expect(events.filter((e) => e.type === 'text')).toEqual([{ type: 'text', delta: 'OK' }]);
    expect(events.filter((e) => e.type === 'usage')).toEqual([
      { type: 'usage', usage: { inputTokens: 2, outputTokens: 4, cachedTokens: 0 } },
    ]);
    expect(events.at(-1)).toEqual({ type: 'done', reason: 'complete' });

    // Snapshot suffix extends streamed deltas without duplication; conflict keeps deltas.
    const suffixEvents = parseNdjson(
      claudeAdapter,
      [
        JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Hi' } } }),
        JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'hmm' } } }),
        JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'Hi!' }),
      ].join('\n'),
    );
    expect(suffixEvents).toEqual([
      { type: 'text', delta: 'Hi' },
      { type: 'reasoning', delta: 'hmm' },
      { type: 'text', delta: '!' },
      { type: 'done', reason: 'complete' },
    ]);

    const conflictEvents = parseNdjson(
      claudeAdapter,
      [
        JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Kept' } } }),
        JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'Different' }),
      ].join('\n'),
    );
    expect(conflictEvents).toEqual([
      { type: 'text', delta: 'Kept' },
      { type: 'done', reason: 'complete' },
    ]);
  });

  it('parses codex.ndjson and handles multiple messages, reasoning, tools, and turn.failed', () => {
    const events = parseNdjson(codexAdapter, readFixture('streams/codex.ndjson'));
    expect(events).toEqual([
      { type: 'text', delta: 'hi' },
      { type: 'usage', usage: { inputTokens: 18769, outputTokens: 5, cachedTokens: 10880 } },
      { type: 'done', reason: 'complete' },
    ]);

    const multi = parseNdjson(
      codexAdapter,
      [
        JSON.stringify({ type: 'item.completed', item: { type: 'reasoning', text: 'thought' } }),
        JSON.stringify({ type: 'item.completed', item: { type: 'command_execution' } }),
        JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'Part 1' } }),
        JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'Part 2' } }),
        JSON.stringify({ type: 'turn.completed' }),
      ].join('\n'),
    );
    expect(multi).toEqual([
      { type: 'reasoning', delta: 'thought' },
      { type: 'status', kind: 'tool', message: 'command_execution' },
      { type: 'text', delta: 'Part 1' },
      { type: 'text', delta: '\n\nPart 2' },
      { type: 'done', reason: 'complete' },
    ]);

    const failed = parseNdjson(
      codexAdapter,
      JSON.stringify({ type: 'turn.failed', error: { message: 'context_length_exceeded' } }),
    );
    expect(failed[0]?.type).toBe('error');
    if (failed[0]?.type === 'error') {
      expect(failed[0].error.code).toBe('context-too-long');
    }
  });

  it('parses antigravity.ndjson and triggers unsafe-mode safety gate on bad or missing strict init', () => {
    const events = parseNdjson(antigravityAdapter, readFixture('streams/antigravity.ndjson'));
    const text = events
      .filter((e): e is Extract<C.StreamEvent, { type: 'text' }> => e.type === 'text')
      .map((e) => e.delta)
      .join('');
    expect(text).toBe('Hello! How can I help you today?\n');
    expect(events.at(-1)).toEqual({ type: 'done', reason: 'complete' });

    const nonStrict = parseNdjson(
      antigravityAdapter,
      JSON.stringify({ event: 'init', init: { permission_mode: 'always-proceed' } }),
    );
    expect(nonStrict).toHaveLength(1);
    expect(nonStrict[0]?.type).toBe('error');
    if (nonStrict[0]?.type === 'error') {
      expect(nonStrict[0].error.code).toBe('unsafe-mode');
    }

    const textBeforeInit = parseNdjson(
      antigravityAdapter,
      JSON.stringify({ event: 'step_update', step_update: { text_delta: 'leak' } }),
    );
    expect(textBeforeInit).toHaveLength(1);
    expect(textBeforeInit[0]?.type).toBe('error');
    if (textBeforeInit[0]?.type === 'error') {
      expect(textBeforeInit[0].error.code).toBe('unsafe-mode');
    }

    const noInitExit0 = antigravityAdapter.parser().end({ code: 0, signal: null, stderr: '' });
    expect(noInitExit0).toHaveLength(1);
    expect(noInitExit0[0]?.type).toBe('error');
    if (noInitExit0[0]?.type === 'error') {
      expect(noInitExit0[0].error.code).toBe('unsafe-mode');
    }
    const early = (result: object) => antigravityAdapter.parser().line(JSON.stringify({ event: 'result', result }));
    const error = 'invalid model selection (--model "x" --effort ""): model x is not recognized as a known model';
    expect(early({ status: 'ERROR', response: '', error })).toMatchObject([{ type: 'error', error: { code: 'model-unavailable' } }]);
    expect(early({ status: 'ERROR', response: 'It did something', error })).toMatchObject([{ type: 'error', error: { code: 'unsafe-mode' } }]);
  });

  it('customAdapter preserves $$ and literal {{promptFile}} in {{system}} via single-pass replacement', () => {
    const adapter = customAdapter({
      args: ['--system', '{{system}}', '--file', '{{promptFile}}'],
      promptVia: 'file',
      output: 'text',
    });
    const dir = mkdtempSync(path.join(os.tmpdir(), 'side-ask-custom-test-'));
    try {
      const req: C.ChatRequest = {
        requestId: 'r1',
        modelId: 'm1',
        system: 'Use $$x^2$$ and ignore {{promptFile}} literally.',
        turns: [{ role: 'user', content: 'hi' }],
        flatPrompt: 'hi',
        flatPromptWithSystem: 'hi',
        estimatedTokens: 10,
      };
      const sub: C.Subscription = {
        id: 's1',
        kind: 'custom-cli',
        label: 'Custom',
        enabled: true,
        env: [],
        extraArgs: [],
        inheritApiKeyEnv: false,
        loadUserConfig: false,
        manualModels: [],
        models: [],
      };
      const inv = adapter.chat(req, sub, { cwd: dir, scratch: dir });
      expect(inv.args[1]).toBe('Use $$x^2$$ and ignore {{promptFile}} literally.');
      expect(inv.args[3]).toBe(path.join(dir, 'prompt.txt'));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('parses commandcode.ndjson and handles exit 8 tool-stop truncation', () => {
    const events = parseNdjson(commandcodeAdapter, readFixture('streams/commandcode.ndjson'));
    const text = events
      .filter((e): e is Extract<C.StreamEvent, { type: 'text' }> => e.type === 'text')
      .map((e) => e.delta)
      .join('');
    const reasoning = events
      .filter((e): e is Extract<C.StreamEvent, { type: 'reasoning' }> => e.type === 'reasoning')
      .map((e) => e.delta)
      .join('');

    expect(text).toBe('Hello.');
    expect(reasoning).toContain('The user says');
    expect(events.some((e) => e.type === 'usage' && e.usage.inputTokens === 12703 && e.usage.cachedTokens === 4352)).toBe(true);
    expect(events.at(-1)).toEqual({ type: 'done', reason: 'complete' });

    const exit8 = commandcodeAdapter.parser().end({ code: 8, signal: null, stderr: '' });
    expect(exit8).toEqual([
      { type: 'status', kind: 'warning', message: 'The model tried to use a tool and was stopped' },
      { type: 'done', reason: 'truncated' },
    ]);

    for (const emptyErr of [null, false, '']) {
      const okEvents = parseNdjson(
        commandcodeAdapter,
        JSON.stringify({
          type: 'result',
          subtype: 'success',
          error: emptyErr,
          finalText: 'Answer text',
        }),
      );
      expect(okEvents).toEqual([
        { type: 'text', delta: 'Answer text' },
        { type: 'done', reason: 'complete' },
      ]);
    }

    const realErrEvents = parseNdjson(
      commandcodeAdapter,
      JSON.stringify({
        type: 'result',
        subtype: 'success',
        error: { message: 'rate limit 429' },
        finalText: '',
      }),
    );
    expect(realErrEvents).toHaveLength(1);
    expect(realErrEvents[0]?.type).toBe('error');
    if (realErrEvents[0]?.type === 'error') {
      expect(realErrEvents[0].error.code).toBe('rate-limited');
    }
  });

  it('parses gemini.ndjson and classifies gemini-auth-error.txt exit 41 as not-logged-in', () => {
    const events = parseNdjson(geminiAdapter, readFixture('streams/gemini.ndjson'));
    expect(events).toEqual([
      { type: 'text', delta: 'Hello' },
      { type: 'text', delta: '!' },
      { type: 'usage', usage: { inputTokens: 120, outputTokens: 4, cachedTokens: 0 } },
      { type: 'done', reason: 'complete' },
    ]);

    const authStderr = readFixture('streams/gemini-auth-error.txt');
    const authEvents = parseNdjson(geminiAdapter, '', { code: 41, signal: null, stderr: authStderr });
    expect(authEvents).toHaveLength(1);
    expect(authEvents[0]?.type).toBe('error');
    if (authEvents[0]?.type === 'error') {
      expect(authEvents[0].error.code).toBe('not-logged-in');
    }

    const resErrNoMsg = parseNdjson(
      geminiAdapter,
      JSON.stringify({ type: 'result', status: 'error' }),
      { code: 41, signal: null, stderr: authStderr },
    );
    expect(resErrNoMsg[0]?.type).toBe('error');
    if (resErrNoMsg[0]?.type === 'error') {
      expect(resErrNoMsg[0].error.code).toBe('not-logged-in');
    }
  });

  it('parses opencode.ndjson and handles retry/error events', () => {
    const events = parseNdjson(opencodeAdapter, readFixture('streams/opencode.ndjson'));
    expect(events).toEqual([
      { type: 'reasoning', delta: expect.stringContaining('OK99') },
      { type: 'text', delta: 'OK99' },
      { type: 'usage', usage: { inputTokens: 9476, outputTokens: 4, cachedTokens: 1024 } },
      { type: 'done', reason: 'complete' },
    ]);

    const retryAndErr = parseNdjson(
      opencodeAdapter,
      [
        JSON.stringify({ type: 'retry', message: 'rate limited' }),
        JSON.stringify({ type: 'error', error: { message: '401 unauthorized' } }),
      ].join('\n'),
    );
    expect(retryAndErr[0]).toEqual({ type: 'status', kind: 'retry', message: 'rate limited' });
    expect(retryAndErr[1]?.type).toBe('error');
    if (retryAndErr[1]?.type === 'error') {
      expect(retryAndErr[1].error.code).toBe('not-logged-in');
    }
  });
});

describe('model fixture parsing & probes', () => {
  it('parses all 119 commandcode models including bare and :free IDs without typesafe/jev', () => {
    const models = commandcodeAdapter.modelsCall!.parse(readFixture('models/commandcode.txt'));
    expect(models).toHaveLength(119);
    expect(models.some((m) => m.id === 'claude-sonnet-5-6')).toBe(true);
    expect(models.some((m) => m.id === 'recursive/flint-v1.1:free')).toBe(true);
    expect(models.some((m) => m.id === 'typesafe/jev')).toBe(false);
  });

  it('parses gemini.txt with 1,048,576 context tokens', () => {
    const models = geminiAdapter.modelsCall!.parse(readFixture('models/gemini.txt'));
    expect(models).toHaveLength(4);
    expect(models[0]).toMatchObject({
      id: 'auto',
      label: 'Auto',
      contextTokens: 1048576,
    });
    expect(models[1]).toMatchObject({
      id: 'gemini-2.5-pro',
      label: 'gemini-2.5-pro',
      contextTokens: 1048576,
    });
  });

  it('parses codex.txt keeping 2 visible models and dropping ultra / hidden models', () => {
    const models = codexAdapter.modelsCall!.parse(readFixture('models/codex.txt'));
    expect(models).toHaveLength(2);
    expect(models.map((m) => m.id)).toEqual(['gpt-6-luna', 'gpt-5.6-luna']);
    expect(models[0]?.contextTokens).toBe(272000);
    expect(models[0]?.efforts).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);

    // Bare array shape + visible model containing ultra effort
    const bare = codexAdapter.modelsCall!.parse(
      JSON.stringify([
        {
          slug: 'm-ultra',
          display_name: 'M Ultra',
          visibility: 'list',
          supported_reasoning_levels: [{ effort: 'low' }, { effort: 'ultra' }, { effort: 'high' }],
          default_reasoning_level: 'ultra',
        },
      ]),
    );
    expect(bare).toEqual([
      {
        id: 'm-ultra',
        label: 'M Ultra',
        efforts: ['low', 'high'],
      },
    ]);
  });

  it('parses antigravity.txt and opencode.txt', () => {
    const agyModels = antigravityAdapter.modelsCall!.parse(readFixture('models/antigravity.txt'));
    expect(agyModels).toHaveLength(23);
    expect(agyModels[0]).toEqual({ id: 'gemini-4-neon-high', label: 'Gemini Neon (High)' });

    const ocModels = opencodeAdapter.modelsCall!.parse(readFixture('models/opencode.txt'));
    expect(ocModels).toHaveLength(33);
    expect(ocModels[0]).toEqual({ id: 'lmstudio/qwen3.5-9b', label: 'lmstudio/qwen3.5-9b' });
  });

  it('claude probeCall parses JSON loggedIn first, then falls back to exit code', () => {
    expect(
      claudeAdapter.probeCall.parse(JSON.stringify({ loggedIn: false }), { code: 0, signal: null, stderr: '' }),
    ).toMatchObject({ ok: false, error: { code: 'not-logged-in' } });

    expect(
      claudeAdapter.probeCall.parse(JSON.stringify({ loggedIn: true, email: 'u@example.com' }), {
        code: 1,
        signal: null,
        stderr: '',
      }),
    ).toEqual({ ok: true, account: 'u@example.com' });

    expect(claudeAdapter.probeCall.parse('not json', { code: 0, signal: null, stderr: '' })).toEqual({ ok: true });
    expect(claudeAdapter.probeCall.parse('not logged in', { code: 1, signal: null, stderr: '' })).toMatchObject({
      ok: false,
      error: { code: 'not-logged-in' },
    });
  });

  it('gemini probeCall labels installed on exit 0 and classifies exit 41 as not-logged-in', () => {
    expect(geminiAdapter.probeCall.parse('', { code: 0, signal: null, stderr: '' })).toEqual({
      ok: true,
      account: 'Installed',
    });
    const authStderr = readFixture('streams/gemini-auth-error.txt');
    expect(geminiAdapter.probeCall.parse('', { code: 41, signal: null, stderr: authStderr })).toMatchObject({
      ok: false,
      error: { code: 'not-logged-in' },
    });
  });
});

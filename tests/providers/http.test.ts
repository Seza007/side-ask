import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import type * as C from '../../src/contracts';
import { anthropicProvider } from '../../src/providers/http/anthropic';
import { isLoopbackHttp } from '../../src/providers/http/client';
import { ollamaProvider } from '../../src/providers/http/ollama';
import { openaiProvider } from '../../src/providers/http/openai';

const servers: http.Server[] = [];

async function startServer(
  handler: http.RequestListener,
  host = '127.0.0.1',
): Promise<{ url: string; server: http.Server }> {
  const server = http.createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, host, () => resolve());
  });
  const addr = server.address() as AddressInfo;
  return { url: `http://${host}:${addr.port}`, server };
}

async function readBody(req: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf8');
}

function makeSub(overrides: Partial<C.Subscription>): C.Subscription {
  return {
    id: 'sub-1',
    kind: 'openai-http',
    label: 'Test',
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

function makeCtx(
  sub: C.Subscription,
  opts?: {
    signal?: AbortSignal;
    secrets?: Record<string, string>;
    firstEventMs?: number;
    idleMs?: number;
  },
): C.ProviderContext {
  const secrets = opts?.secrets ?? {};
  return {
    subscription: sub,
    signal: opts?.signal ?? new AbortController().signal,
    resolveSecret: (id) => secrets[id] ?? null,
    workRoot: '/tmp/side-ask-test',
    extraPathDirs: [],
    timeouts: {
      firstEventMs: opts?.firstEventMs ?? 5000,
      idleMs: opts?.idleMs ?? 5000,
    },
  };
}

function makeReq(overrides?: Partial<C.ChatRequest>): C.ChatRequest {
  return {
    requestId: 'req-1',
    modelId: 'test-model',
    system: 'Be concise.',
    turns: [{ role: 'user', content: 'Hello' }],
    flatPrompt: 'Hello',
    flatPromptWithSystem: '<system>\nBe concise.\n</system>\n\nHello',
    estimatedTokens: 200,
    ...overrides,
  };
}

async function collectEvents(iter: AsyncIterable<C.StreamEvent>): Promise<C.StreamEvent[]> {
  const events: C.StreamEvent[] = [];
  for await (const ev of iter) {
    events.push(ev);
  }
  return events;
}

function assertSingleTerminalLast(events: C.StreamEvent[]): void {
  expect(events.length).toBeGreaterThan(0);
  const terminals = events.filter((e) => e.type === 'done' || e.type === 'error');
  expect(terminals).toHaveLength(1);
  const last = events[events.length - 1]!;
  expect(last.type === 'done' || last.type === 'error').toBe(true);
}

afterEach(async () => {
  while (servers.length > 0) {
    const s = servers.pop()!;
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }
});

describe('HTTP client shared behavior', () => {
  it('identifies loopback HTTP URLs accurately', () => {
    expect(isLoopbackHttp(new URL('http://127.0.0.1:11434'))).toBe(true);
    expect(isLoopbackHttp(new URL('http://localhost:8080/v1'))).toBe(true);
    expect(isLoopbackHttp(new URL('http://[::1]:8080'))).toBe(true);
    expect(isLoopbackHttp(new URL('http://127.0.0.2:8080'))).toBe(false);
    expect(isLoopbackHttp(new URL('http://api.example.com/v1'))).toBe(false);
    expect(isLoopbackHttp(new URL('https://127.0.0.1:11434'))).toBe(false);
  });

  it('rejects 3xx redirects as network errors without following or forwarding auth', async () => {
    let redirectedHit = false;
    const target = await startServer((_req, res) => {
      redirectedHit = true;
      res.writeHead(200);
      res.end('should not be reached');
    });

    const redirector = await startServer((_req, res) => {
      res.writeHead(302, { location: `${target.url}/v1/chat/completions` });
      res.end();
    });

    const sub = makeSub({
      kind: 'openai-http',
      baseUrl: redirector.url,
      apiKeySecretId: 'sec-1',
    });
    const ctx = makeCtx(sub, { secrets: { 'sec-1': 'sk-secret-redirect-test' } });

    const events = await collectEvents(openaiProvider.send(makeReq(), ctx));
    assertSingleTerminalLast(events);
    const terminal = events[events.length - 1]!;
    expect(terminal.type).toBe('error');
    if (terminal.type === 'error') {
      expect(terminal.error.code).toBe('network');
      expect(terminal.error.message.toLowerCase()).toContain('redirect');
    }
    expect(redirectedHit).toBe(false);

    const probe = await openaiProvider.probe(ctx);
    expect(probe.ok).toBe(false);
    expect(probe.error?.code).toBe('network');
  });

  it('emits a warning when sending an API key over non-loopback http:// and redacts secrets', async () => {
    const secret = 'my-super-secret-token-xyz123456';
    const { url } = await startServer((_req, res) => {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: `Unauthorized with Bearer ${secret}` } }));
    }, '127.0.0.2');

    const sub = makeSub({
      kind: 'openai-http',
      baseUrl: url,
      apiKeySecretId: 'sec-1',
    });
    const ctx = makeCtx(sub, { secrets: { 'sec-1': secret } });

    const events = await collectEvents(openaiProvider.send(makeReq(), ctx));
    assertSingleTerminalLast(events);

    expect(events[0]).toEqual({
      type: 'status',
      kind: 'warning',
      message: expect.stringMatching(/non-loopback HTTP/i),
    });

    const last = events[events.length - 1]!;
    expect(last.type).toBe('error');
    if (last.type === 'error') {
      expect(last.error.code).toBe('not-logged-in');
      expect(last.error.message).not.toContain(secret);
      expect(last.error.detail ?? '').not.toContain(secret);
      expect(last.error.detail ?? '').toContain('[REDACTED]');
    }
  });

  it('enforces firstEventMs timeout', async () => {
    const { url } = await startServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      // Never send any SSE event.
    });

    const sub = makeSub({ kind: 'openai-http', baseUrl: url });
    const ctx = makeCtx(sub, { firstEventMs: 60, idleMs: 500 });

    const events = await collectEvents(openaiProvider.send(makeReq(), ctx));
    assertSingleTerminalLast(events);
    const last = events[events.length - 1]!;
    expect(last.type).toBe('error');
    if (last.type === 'error') {
      expect(last.error.code).toBe('timeout');
    }
  });

  it('enforces idleMs timeout after first event', async () => {
    const { url } = await startServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n');
      // Hang after first event.
    });

    const sub = makeSub({ kind: 'openai-http', baseUrl: url });
    const ctx = makeCtx(sub, { firstEventMs: 500, idleMs: 60 });

    const events = await collectEvents(openaiProvider.send(makeReq(), ctx));
    assertSingleTerminalLast(events);
    expect(events[0]).toEqual({ type: 'text', delta: 'hi' });
    const last = events[events.length - 1]!;
    expect(last.type).toBe('error');
    if (last.type === 'error') {
      expect(last.error.code).toBe('timeout');
    }
  });

  it('yields done/cancelled on pre-aborted and mid-stream abort, never error', async () => {
    const preAbort = new AbortController();
    preAbort.abort();
    const sub = makeSub({ kind: 'openai-http', baseUrl: 'http://127.0.0.1:1' });
    const preEvents = await collectEvents(
      openaiProvider.send(makeReq(), makeCtx(sub, { signal: preAbort.signal })),
    );
    expect(preEvents).toEqual([{ type: 'done', reason: 'cancelled' }]);

    const controller = new AbortController();
    const { url } = await startServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n');
    });

    const midSub = makeSub({ kind: 'openai-http', baseUrl: url });
    const collected: C.StreamEvent[] = [];
    for await (const ev of openaiProvider.send(makeReq(), makeCtx(midSub, { signal: controller.signal }))) {
      collected.push(ev);
      if (ev.type === 'text') {
        controller.abort();
      }
    }
    assertSingleTerminalLast(collected);
    expect(collected).toEqual([
      { type: 'text', delta: 'partial' },
      { type: 'done', reason: 'cancelled' },
    ]);
  });
});

describe('ollamaProvider', () => {
  it('lists models with details and probes version', async () => {
    const { url } = await startServer((req, res) => {
      if (req.url === '/api/tags') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            models: [
              {
                name: 'qwen2.5:7b',
                details: { family: 'qwen2', parameter_size: '7.6B', quantization_level: 'Q4_K_M' },
              },
              { name: 'llama3.2:latest' },
            ],
          }),
        );
        return;
      }
      if (req.url === '/api/version') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ version: '0.40.21' }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const sub = makeSub({ kind: 'ollama', baseUrl: `${url}/` });
    const ctx = makeCtx(sub);

    const models = await ollamaProvider.listModels(ctx);
    expect(models).toEqual([
      { id: 'qwen2.5:7b', label: 'qwen2.5:7b', description: 'qwen2 · 7.6B · Q4_K_M' },
      { id: 'llama3.2:latest', label: 'llama3.2:latest' },
    ]);

    const probe = await ollamaProvider.probe(ctx);
    expect(probe).toEqual({ ok: true, version: '0.40.21' });
  });

  it('discovers and caches context window via /api/show, computes num_ctx, and streams NDJSON', async () => {
    let showCalls = 0;
    const chatBodies: Array<Record<string, unknown>> = [];

    const { url } = await startServer(async (req, res) => {
      const body = await readBody(req);
      if (req.url === '/api/show') {
        showCalls += 1;
        const parsed = JSON.parse(body);
        expect(parsed).toEqual({ model: 'qwen2.5:7b' });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ model_info: { 'qwen2.context_length': 8192 } }));
        return;
      }
      if (req.url === '/api/chat') {
        chatBodies.push(JSON.parse(body));
        res.writeHead(200, { 'content-type': 'application/x-ndjson' });
        res.write(JSON.stringify({ message: { role: 'assistant', thinking: 'hmm ' }, done: false }) + '\n');
        res.write(JSON.stringify({ message: { role: 'assistant', content: 'ans' }, done: false }) + '\n');
        res.write(
          JSON.stringify({
            message: { role: 'assistant', content: '' },
            done: true,
            done_reason: 'length',
            prompt_eval_count: 100,
            eval_count: 50,
          }) + '\n',
        );
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const sub = makeSub({ kind: 'ollama', baseUrl: `${url}///` });
    const ctx = makeCtx(sub);

    const events1 = await collectEvents(
      ollamaProvider.send(makeReq({ modelId: 'qwen2.5:7b', estimatedTokens: 1000 }), ctx),
    );
    assertSingleTerminalLast(events1);
    expect(events1).toEqual([
      { type: 'reasoning', delta: 'hmm ' },
      { type: 'text', delta: 'ans' },
      { type: 'usage', usage: { inputTokens: 100, outputTokens: 50 } },
      { type: 'done', reason: 'truncated' },
    ]);

    // Second turn with large estimatedTokens should be capped at 8192 and reuse cache.
    const events2 = await collectEvents(
      ollamaProvider.send(makeReq({ modelId: 'qwen2.5:7b', estimatedTokens: 10000 }), ctx),
    );
    assertSingleTerminalLast(events2);

    expect(showCalls).toBe(1);
    expect(chatBodies[0]?.options).toEqual({ num_ctx: 5096 });
    expect(chatBodies[1]?.options).toEqual({ num_ctx: 8192 });
  });

  it('knows from /api/show which models see. Those of old servers may try', async () => {
    const capabilities: Record<string, unknown> = { blind: ['completion'], eye: ['completion', 'vision'], old: undefined };
    const { url } = await startServer(async (req, res) => {
      const { model } = JSON.parse(await readBody(req)) as { model: string };
      res.statusCode = model === 'gone' ? 404 : 200;
      res.end(JSON.stringify({ capabilities: capabilities[model] }));
    });
    const ctx = makeCtx(makeSub({ kind: 'ollama', baseUrl: url }));
    expect(await Promise.all(['blind', 'eye', 'old', 'gone'].map((id) => ollamaProvider.canSee!(id, ctx)))).toEqual([false, true, true, true]);
  });

  it('fails softly if /api/show errors and maps ECONNREFUSED to server-not-running', async () => {
    const chatBodies: Array<Record<string, unknown>> = [];
    const { url } = await startServer(async (req, res) => {
      const body = await readBody(req);
      if (req.url === '/api/show') {
        res.writeHead(500);
        res.end('show failed');
        return;
      }
      if (req.url === '/api/chat') {
        chatBodies.push(JSON.parse(body));
        res.writeHead(200, { 'content-type': 'application/x-ndjson' });
        res.end(JSON.stringify({ message: { role: 'assistant', content: 'ok' }, done: true }) + '\n');
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const sub = makeSub({ kind: 'ollama', baseUrl: url });
    const events = await collectEvents(
      ollamaProvider.send(makeReq({ modelId: 'tiny', estimatedTokens: 500 }), makeCtx(sub)),
    );
    assertSingleTerminalLast(events);
    expect(events).toEqual([
      { type: 'text', delta: 'ok' },
      { type: 'done', reason: 'complete' },
    ]);
    expect(chatBodies[0]?.options).toEqual({ num_ctx: 4596 });

    // Closed port -> ECONNREFUSED -> server-not-running with ollama serve hint.
    const deadProbe = await startServer(() => {});
    const deadUrl = deadProbe.url;
    await new Promise<void>((resolve) => deadProbe.server.close(() => resolve()));
    servers.pop();

    const probe = await ollamaProvider.probe(makeCtx(makeSub({ kind: 'ollama', baseUrl: deadUrl })));
    expect(probe.ok).toBe(false);
    expect(probe.error?.code).toBe('server-not-running');
    expect(probe.error?.fix?.command).toBe('ollama serve');

    const errEvents = await collectEvents(
      ollamaProvider.send(makeReq(), makeCtx(makeSub({ kind: 'ollama', baseUrl: deadUrl }))),
    );
    assertSingleTerminalLast(errEvents);
    expect(errEvents[0]?.type).toBe('error');
    if (errEvents[0]?.type === 'error') {
      expect(errEvents[0].error.code).toBe('server-not-running');
    }
  });
});

describe('openaiProvider', () => {
  it('normalizes baseUrl paths and lists models', async () => {
    const seenPaths: string[] = [];
    const seenAuth: Array<string | undefined> = [];

    const { url } = await startServer((req, res) => {
      seenPaths.push(req.url ?? '');
      seenAuth.push(req.headers.authorization);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'gpt-4o', owned_by: 'openai' }] }));
    });

    const ctx1 = makeCtx(
      makeSub({ kind: 'openai-http', baseUrl: `${url}/`, apiKeySecretId: 'k1' }),
      { secrets: { k1: 'sk-test-1234567890123456' } },
    );
    const models1 = await openaiProvider.listModels(ctx1);
    expect(models1).toEqual([{ id: 'gpt-4o', label: 'gpt-4o', description: 'openai' }]);

    const ctx2 = makeCtx(makeSub({ kind: 'openai-http', baseUrl: `${url}/custom/v2/` }));
    await openaiProvider.listModels(ctx2);

    expect(seenPaths).toEqual(['/v1/models', '/custom/v2/models']);
    expect(seenAuth).toEqual(['Bearer sk-test-1234567890123456', undefined]);
  });

  it('streams reasoning_content, content, usage, finish_reason length, and [DONE]', async () => {
    const { url } = await startServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: {"choices":[{"delta":{"reasoning_content":"step 1"}}]}\n\n');
      res.write('data: {"choices":[{"delta":{"content":"hello "}}]}\n\n');
      res.write('data: {"choices":[{"delta":{"content":"world"},"finish_reason":"length"}]}\n\n');
      res.write('data: {"choices":[],"usage":{"prompt_tokens":12,"completion_tokens":8}}\n\n');
      res.write('data: [DONE]\n\n');
      res.end();
    });

    const sub = makeSub({ kind: 'openai-http', baseUrl: url });
    const events = await collectEvents(openaiProvider.send(makeReq(), makeCtx(sub)));
    assertSingleTerminalLast(events);
    expect(events).toEqual([
      { type: 'reasoning', delta: 'step 1' },
      { type: 'text', delta: 'hello ' },
      { type: 'text', delta: 'world' },
      { type: 'usage', usage: { inputTokens: 12, outputTokens: 8 } },
      { type: 'done', reason: 'truncated' },
    ]);
  });

  it('retries once without stream_options on HTTP 400 or 422 before first event', async () => {
    for (const statusCode of [400, 422]) {
      const payloads: Array<Record<string, unknown>> = [];
      const { url } = await startServer(async (req, res) => {
        const parsed = JSON.parse(await readBody(req)) as Record<string, unknown>;
        payloads.push(parsed);
        if ('stream_options' in parsed) {
          res.writeHead(statusCode, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'Unknown field stream_options' } }));
          return;
        }
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('data: {"choices":[{"delta":{"content":"retried"}}]}\n\n');
        res.write('data: [DONE]\n\n');
        res.end();
      });

      const sub = makeSub({ kind: 'openai-http', baseUrl: url });
      const events = await collectEvents(openaiProvider.send(makeReq(), makeCtx(sub)));
      assertSingleTerminalLast(events);
      expect(events).toEqual([
        { type: 'text', delta: 'retried' },
        { type: 'done', reason: 'complete' },
      ]);
      expect(payloads).toHaveLength(2);
      expect(payloads[0]?.stream_options).toEqual({ include_usage: true });
      expect('stream_options' in (payloads[1] ?? {})).toBe(false);
    }
  });
});

describe('anthropicProvider', () => {
  it('strips trailing /v1, falls back to manualModels on 404, and handles probe', async () => {
    const seenHeaders: Array<http.IncomingHttpHeaders> = [];
    const seenPaths: string[] = [];

    const { url } = await startServer((req, res) => {
      seenHeaders.push(req.headers);
      seenPaths.push(req.url ?? '');
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { type: 'not_found_error', message: 'Not found' } }));
    });

    const manual: C.ModelInfo[] = [{ id: 'claude-sonnet-4', label: 'Claude Sonnet 4' }];
    const sub = makeSub({
      kind: 'anthropic-http',
      baseUrl: `${url}/v1/`,
      apiKeySecretId: 'anth-key',
      manualModels: manual,
    });
    const ctx = makeCtx(sub, { secrets: { 'anth-key': 'sk-ant-test-1234567890' } });

    const models = await anthropicProvider.listModels(ctx);
    expect(models).toEqual(manual);

    const probe = await anthropicProvider.probe(ctx);
    expect(probe.ok).toBe(true);
    expect(seenPaths).toEqual(['/v1/models', '/v1/models']);
    expect(seenHeaders[0]?.['x-api-key']).toBe('sk-ant-test-1234567890');
    expect(seenHeaders[0]?.['anthropic-version']).toBe('2023-06-01');
  });

  it('sends max_tokens 8192 and parses SSE deltas, usage, and max_tokens truncation', async () => {
    let sentBody: Record<string, unknown> | undefined;
    let seenPath = '';

    const { url } = await startServer(async (req, res) => {
      seenPath = req.url ?? '';
      sentBody = JSON.parse(await readBody(req)) as Record<string, unknown>;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(
        'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":55,"cache_read_input_tokens":10}}}\n\n',
      );
      res.write(
        'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"thinking_delta","thinking":"ponder"}}\n\n',
      );
      res.write(
        'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"answer"}}\n\n',
      );
      res.write(
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"max_tokens"},"usage":{"output_tokens":8192}}\n\n',
      );
      res.write('event: message_stop\ndata: {"type":"message_stop"}\n\n');
      res.end();
    });

    const sub = makeSub({ kind: 'anthropic-http', baseUrl: `${url}/v1` });
    const events = await collectEvents(anthropicProvider.send(makeReq(), makeCtx(sub)));
    assertSingleTerminalLast(events);

    expect(seenPath).toBe('/v1/messages');
    expect(sentBody?.max_tokens).toBe(8192);
    expect(sentBody?.system).toBe('Be concise.');
    expect(events).toEqual([
      { type: 'usage', usage: { inputTokens: 55, cachedTokens: 10 } },
      { type: 'reasoning', delta: 'ponder' },
      { type: 'text', delta: 'answer' },
      { type: 'usage', usage: { inputTokens: 55, outputTokens: 8192, cachedTokens: 10 } },
      { type: 'done', reason: 'truncated' },
    ]);
  });
});

describe('pictures', () => {
  const images: C.RequestImage[] = [{ label: 'Image 1 (a.png)', mime: 'image/png', data: 'AAAA' }];
  const turns: C.ChatRequest['turns'] = [{ role: 'user', content: 'Hi' }, { role: 'assistant', content: 'Yes?' }, { role: 'user', content: 'What is it?' }];

  it.each([
    ['openai-http', openaiProvider, [{ type: 'text', text: 'Image 1 (a.png):' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }, { type: 'text', text: 'What is it?' }], undefined],
    ['anthropic-http', anthropicProvider, [{ type: 'text', text: 'Image 1 (a.png):' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } }, { type: 'text', text: 'What is it?' }], undefined],
    ['ollama', ollamaProvider, 'What is it?', ['AAAA']],
  ] as const)('go with the last turn of %s', async (kind, provider, content, onMessage) => {
    const bodies: { messages: { content: unknown; images?: unknown }[] }[] = [];
    const { url } = await startServer((req, res) => {
      void readBody(req).then((body) => {
        if (body.includes('"messages"')) bodies.push(JSON.parse(body));
        res.end('{}');
      });
    });
    await collectEvents(provider.send(makeReq({ images, turns }), makeCtx(makeSub({ kind, baseUrl: url }))));
    const { messages } = bodies[0]!;
    expect(messages.at(-1)!.content).toEqual(content);
    expect(messages.at(-1)!.images).toEqual(onMessage);
    expect(messages.at(-2)!.content).toBe('Yes?');
    expect(messages.at(-3)!.content).toBe('Hi');
  });
});

describe('HTTP 200 empty responses and plain JSON errors', () => {
  it.each([
    ['openai-http', openaiProvider],
    ['anthropic-http', anthropicProvider],
    ['ollama', ollamaProvider],
  ] as const)('%s returns bad-output on empty HTTP 200 body', async (kind, provider) => {
    const { url } = await startServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end();
    });

    const events = await collectEvents(provider.send(makeReq(), makeCtx(makeSub({ kind, baseUrl: url }))));
    assertSingleTerminalLast(events);
    expect(events).toHaveLength(1);
    expect(events[0]?.type).toBe('error');
    if (events[0]?.type === 'error') {
      expect(events[0].error.code).toBe('bad-output');
      expect(events[0].error.message).toBe(`${kind} returned no usable output.`);
    }
  });

  it.each([
    ['openai-http', openaiProvider, 'data: [DONE]\n\n'],
    ['anthropic-http', anthropicProvider, 'event: message_start\ndata: {"type":"message_start","message":{}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n'],
    ['ollama', ollamaProvider, JSON.stringify({ message: { role: 'assistant', content: '' }, done: true }) + '\n'],
  ] as const)('%s returns bad-output when stream completes with no text', async (kind, provider, body) => {
    const { url } = await startServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(body);
    });

    const events = await collectEvents(provider.send(makeReq(), makeCtx(makeSub({ kind, baseUrl: url }))));
    assertSingleTerminalLast(events);
    expect(events[0]?.type).toBe('error');
    if (events[0]?.type === 'error') {
      expect(events[0].error.code).toBe('bad-output');
    }
  });

  it.each([
    ['openai-http', openaiProvider],
    ['anthropic-http', anthropicProvider],
    ['ollama', ollamaProvider],
  ] as const)('%s classifies and redacts plain JSON error returned with HTTP 200', async (kind, provider) => {
    const secret = 'proxy-secret-token-987654';
    const { url } = await startServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          error: { message: `Internal proxy quota exceeded for key ${secret}` },
        }),
      );
    });

    const sub = makeSub({ kind, baseUrl: url, apiKeySecretId: 'sec-1' });
    const events = await collectEvents(provider.send(makeReq(), makeCtx(sub, { secrets: { 'sec-1': secret } })));
    assertSingleTerminalLast(events);
    expect(events).toHaveLength(1);
    expect(events[0]?.type).toBe('error');
    if (events[0]?.type === 'error') {
      expect(events[0].error.code).toBe('no-credits');
      expect(events[0].error.message).not.toContain(secret);
      expect(events[0].error.detail ?? '').not.toContain(secret);
      expect(events[0].error.detail ?? '').toContain('[REDACTED]');
    }
  });

  it.each([
    [
      'openai-http',
      openaiProvider,
      'data: {"choices":[{"delta":{"reasoning_content":"pondering"}}]}\n\ndata: [DONE]\n\n',
      'data: {"choices":[{"delta":{"reasoning_content":"pondering"}}]}\n\ndata: {"choices":[{"delta":{"content":"answer"}}]}\n\ndata: [DONE]\n\n',
    ],
    [
      'anthropic-http',
      anthropicProvider,
      'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"thinking_delta","thinking":"pondering"}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"thinking_delta","thinking":"pondering"}}\n\nevent: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"answer"}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n',
    ],
    [
      'ollama',
      ollamaProvider,
      JSON.stringify({ message: { role: 'assistant', thinking: 'pondering' }, done: false }) +
        '\n' +
        JSON.stringify({ message: { role: 'assistant', content: '' }, done: true }) +
        '\n',
      JSON.stringify({ message: { role: 'assistant', thinking: 'pondering' }, done: false }) +
        '\n' +
        JSON.stringify({ message: { role: 'assistant', content: 'answer' }, done: true }) +
        '\n',
    ],
  ] as const)('%s fails with bad-output on thinking-only complete stream, but succeeds when thinking precedes text', async (kind, provider, thinkingOnlyBody, thinkingThenTextBody) => {
    const server1 = await startServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(thinkingOnlyBody);
    });
    const events1 = await collectEvents(provider.send(makeReq(), makeCtx(makeSub({ kind, baseUrl: server1.url }))));
    assertSingleTerminalLast(events1);
    expect(events1[0]).toEqual({ type: 'reasoning', delta: 'pondering' });
    const last1 = events1.at(-1)!;
    expect(last1.type).toBe('error');
    if (last1.type === 'error') {
      expect(last1.error.code).toBe('bad-output');
    }

    const server2 = await startServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(thinkingThenTextBody);
    });
    const events2 = await collectEvents(provider.send(makeReq(), makeCtx(makeSub({ kind, baseUrl: server2.url }))));
    assertSingleTerminalLast(events2);
    expect(events2).toEqual([
      { type: 'reasoning', delta: 'pondering' },
      { type: 'text', delta: 'answer' },
      { type: 'done', reason: 'complete' },
    ]);
  });

  it.each([
    [
      'openai-http',
      openaiProvider,
      'data: {"choices":[{"delta":{"reasoning_content":"pondering"},"finish_reason":"length"}]}\n\ndata: [DONE]\n\n',
    ],
    [
      'anthropic-http',
      anthropicProvider,
      'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"thinking_delta","thinking":"pondering"}}\n\nevent: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"max_tokens"}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n',
    ],
    [
      'ollama',
      ollamaProvider,
      JSON.stringify({ message: { role: 'assistant', thinking: 'pondering' }, done: false }) +
        '\n' +
        JSON.stringify({ message: { role: 'assistant', content: '' }, done: true, done_reason: 'length' }) +
        '\n',
    ],
  ] as const)('%s keeps truncated and warns why it is empty when cut off by token limit without text', async (kind, provider, body) => {
    const { url } = await startServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(body);
    });

    const events = await collectEvents(provider.send(makeReq(), makeCtx(makeSub({ kind, baseUrl: url }))));
    assertSingleTerminalLast(events);
    expect(events).toEqual([
      { type: 'reasoning', delta: 'pondering' },
      { type: 'status', kind: 'warning', message: expect.stringMatching(/token limit/i) },
      { type: 'done', reason: 'truncated' },
    ]);
  });

  it('keeps cancelled HTTP 200 stream without text as cancelled', async () => {
    const controller = new AbortController();
    const { url } = await startServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: {"choices":[{"delta":{"reasoning_content":"thinking"}}]}\n\n');
    });

    const events: C.StreamEvent[] = [];
    for await (const ev of openaiProvider.send(
      makeReq(),
      makeCtx(makeSub({ kind: 'openai-http', baseUrl: url }), { signal: controller.signal }),
    )) {
      events.push(ev);
      if (ev.type === 'reasoning') {
        controller.abort();
      }
    }
    assertSingleTerminalLast(events);
    expect(events).toEqual([
      { type: 'reasoning', delta: 'thinking' },
      { type: 'done', reason: 'cancelled' },
    ]);
  });
});

import http from 'node:http';
import https from 'node:https';
import type * as C from '../../contracts';
import { classifyError, redact } from '../../core/errors';

const DEFAULT_MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const MAX_ERROR_BODY_BYTES = 64 * 1024;

export class HttpClientError extends Error {
  readonly sideAskError: C.SideAskError;
  readonly aborted: boolean;

  constructor(sideAskError: C.SideAskError, aborted = false) {
    super(sideAskError.message);
    this.name = 'HttpClientError';
    this.sideAskError = sideAskError;
    this.aborted = aborted;
  }
}

export function isLoopbackHttp(url: URL): boolean {
  if (url.protocol !== 'http:') return false;
  const host = url.hostname.toLowerCase();
  return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
}

export function resolveApiKey(ctx: C.ProviderContext): string | null {
  const id = ctx.subscription.apiKeySecretId?.trim();
  if (!id) return null;
  const value = ctx.resolveSecret(id);
  return value && value.length > 0 ? value : null;
}

export function collectSecrets(ctx: C.ProviderContext, extra: readonly string[] = []): string[] {
  const out: string[] = [];
  const apiKey = resolveApiKey(ctx);
  if (apiKey) out.push(apiKey);
  for (const envVar of ctx.subscription.env ?? []) {
    if (envVar.secretId) {
      const val = ctx.resolveSecret(envVar.secretId);
      if (val) out.push(val);
    }
  }
  for (const item of extra) {
    if (item) out.push(item);
  }
  return out;
}

export function redactError(error: C.SideAskError, secrets: readonly string[]): C.SideAskError {
  const list = [...secrets];
  const out: C.SideAskError = {
    code: error.code,
    message: redact(error.message, list),
  };
  if (error.detail !== undefined) {
    out.detail = redact(error.detail, list);
  }
  if (error.fix) {
    out.fix = {
      ...error.fix,
      label: redact(error.fix.label, list),
      ...(error.fix.command !== undefined ? { command: redact(error.fix.command, list) } : {}),
    };
  }
  return out;
}

function formatNodeError(err: unknown): string {
  if (!err || typeof err !== 'object') return String(err);
  const parts: string[] = [];
  const rec = err as { code?: unknown; message?: unknown; errors?: unknown };
  if (typeof rec.code === 'string' && rec.code) parts.push(rec.code);
  if (typeof rec.message === 'string' && rec.message) parts.push(rec.message);
  if (Array.isArray(rec.errors)) {
    for (const sub of rec.errors) {
      const subText = formatNodeError(sub);
      if (subText) parts.push(subText);
    }
  }
  return parts.join(' ');
}

export function classifyNodeNetworkError(
  kind: C.ProviderKind,
  err: unknown,
  secrets: readonly string[],
): C.SideAskError {
  const raw = redact(formatNodeError(err), [...secrets]);
  const classified = classifyError(kind, { code: null, signal: null, stderr: raw }, raw);
  if (classified.code === 'unknown') {
    return redactError(
      {
        code: 'network',
        message: `A network error occurred while contacting ${kind}. Check the URL and connection, then try again.`,
        ...(raw ? { detail: raw.slice(-1200) } : {}),
        fix: { label: 'Retry', action: 'retry' },
      },
      secrets,
    );
  }
  return redactError(classified, secrets);
}

export function classifyJsonError(
  kind: C.ProviderKind,
  message: string,
  secrets: readonly string[],
): C.SideAskError {
  const redactedMsg = redact(message, [...secrets]);
  return classifyError(kind, { code: null, signal: null, stderr: redactedMsg }, redactedMsg);
}

export function extractJsonErrorMessage(
  obj: Record<string, unknown>,
  includeTopLevelMessage = false,
): string | null {
  const err = obj.error;
  if (typeof err === 'string' && err.trim().length > 0) {
    return err;
  }
  if (err && typeof err === 'object' && !Array.isArray(err)) {
    const rec = err as Record<string, unknown>;
    if (typeof rec.message === 'string' && rec.message.trim().length > 0) {
      return rec.message;
    }
    if (typeof rec.error === 'string' && rec.error.trim().length > 0) {
      return rec.error;
    }
    if (Object.keys(rec).length > 0) {
      return JSON.stringify(rec);
    }
  }
  if (obj.type === 'error' && typeof obj.message === 'string' && obj.message.trim().length > 0) {
    return obj.message;
  }
  if (includeTopLevelMessage) {
    if (typeof obj.message === 'string' && obj.message.trim().length > 0) {
      return obj.message;
    }
    if (typeof obj.detail === 'string' && obj.detail.trim().length > 0) {
      return obj.detail;
    }
  }
  return null;
}

function extractJsonErrorFromBody(body: string): string | null {
  const trimmed = body.trim();
  if (!trimmed.startsWith('{')) return null;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return extractJsonErrorMessage(parsed as Record<string, unknown>, true);
    }
  } catch {
    // Non-JSON bodies fall through to the generic empty-output error.
  }
  return null;
}

export function classifyHttpError(
  kind: C.ProviderKind,
  status: number,
  body: string,
  secrets: readonly string[],
): C.SideAskError {
  const redactedBody = redact(body, [...secrets]);
  const summary = `HTTP ${status}: ${redactedBody}`;
  const classified = classifyError(kind, { code: null, signal: null, stderr: redactedBody }, summary);

  if (classified.code !== 'unknown') {
    return redactError(classified, secrets);
  }

  if (status === 401 || status === 403) {
    return redactError(
      {
        code: 'not-logged-in',
        message: `Authentication failed for ${kind} (HTTP ${status}). Check your API key in settings.`,
        ...(redactedBody ? { detail: redactedBody.slice(-1200) } : {}),
        fix: { label: 'Open settings', action: 'open-settings' },
      },
      secrets,
    );
  }

  if (status === 404) {
    return redactError(
      {
        code: 'model-unavailable',
        message: `${kind} endpoint or model was not found (HTTP 404).`,
        ...(redactedBody ? { detail: redactedBody.slice(-1200) } : {}),
        fix: { label: 'Open settings', action: 'open-settings' },
      },
      secrets,
    );
  }

  if (status === 408 || status === 504) {
    return redactError(
      {
        code: 'timeout',
        message: `The request to ${kind} timed out (HTTP ${status}).`,
        ...(redactedBody ? { detail: redactedBody.slice(-1200) } : {}),
        fix: { label: 'Retry', action: 'retry' },
      },
      secrets,
    );
  }

  if (status >= 500) {
    return redactError(
      {
        code: 'network',
        message: `${kind} returned a server error (HTTP ${status}).`,
        ...(redactedBody ? { detail: redactedBody.slice(-1200) } : {}),
        fix: { label: 'Retry', action: 'retry' },
      },
      secrets,
    );
  }

  return redactError(
    {
      code: 'unknown',
      message: `${kind} rejected the request (HTTP ${status}).`,
      ...(redactedBody ? { detail: redactedBody.slice(-1200) } : {}),
      fix: { label: 'Retry', action: 'retry' },
    },
    secrets,
  );
}

function parseHttpUrl(rawUrl: string, kind: C.ProviderKind, secrets: readonly string[]): URL {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new HttpClientError(
      redactError(
        {
          code: 'network',
          message: `Invalid URL for ${kind}: ${rawUrl}`,
          fix: { label: 'Open settings', action: 'open-settings' },
        },
        secrets,
      ),
    );
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new HttpClientError(
      redactError(
        {
          code: 'network',
          message: `Unsupported URL protocol "${url.protocol}" for ${kind}. Only http: and https: are supported.`,
          fix: { label: 'Open settings', action: 'open-settings' },
        },
        secrets,
      ),
    );
  }
  return url;
}

function openNodeRequest(
  url: URL,
  method: 'GET' | 'POST',
  headers: Record<string, string>,
  body: string | undefined,
): http.ClientRequest {
  const transport = url.protocol === 'https:' ? https : http;
  const finalHeaders: Record<string, string> = { ...headers };
  let bodyBuf: Buffer | undefined;
  if (body !== undefined) {
    bodyBuf = Buffer.from(body, 'utf8');
    if (!Object.keys(finalHeaders).some((k) => k.toLowerCase() === 'content-length')) {
      finalHeaders['content-length'] = String(bodyBuf.length);
    }
  }
  const req = transport.request({
    protocol: url.protocol,
    hostname: url.hostname,
    port: url.port || undefined,
    path: `${url.pathname}${url.search}`,
    method,
    headers: finalHeaders,
  });
  if (bodyBuf !== undefined) {
    req.write(bodyBuf);
  }
  req.end();
  return req;
}

export interface HttpRequestOptions {
  kind: C.ProviderKind;
  url: string;
  method?: 'GET' | 'POST';
  headers?: Record<string, string>;
  body?: string;
  signal: AbortSignal;
  timeoutMs: number;
  secrets?: readonly string[];
  maxResponseBytes?: number;
}

export interface HttpResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

export async function httpRequest(opts: HttpRequestOptions): Promise<HttpResponse> {
  const secrets = opts.secrets ?? [];
  if (opts.signal.aborted) {
    throw new HttpClientError({ code: 'unknown', message: 'Request cancelled.' }, true);
  }
  const url = parseHttpUrl(opts.url, opts.kind, secrets);
  const maxBytes = opts.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;

  return new Promise<HttpResponse>((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let req: http.ClientRequest | undefined;

    const cleanup = (): void => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      opts.signal.removeEventListener('abort', onAbort);
    };

    const fail = (err: HttpClientError): void => {
      if (settled) return;
      settled = true;
      cleanup();
      req?.destroy();
      reject(err);
    };

    const onAbort = (): void => {
      fail(new HttpClientError({ code: 'unknown', message: 'Request cancelled.' }, true));
    };

    opts.signal.addEventListener('abort', onAbort, { once: true });

    if (Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0) {
      timer = setTimeout(() => {
        fail(
          new HttpClientError(
            redactError(
              {
                code: 'timeout',
                message: `The request to ${opts.kind} timed out (${opts.timeoutMs} ms).`,
                fix: { label: 'Retry', action: 'retry' },
              },
              secrets,
            ),
          ),
        );
      }, opts.timeoutMs);
    }

    try {
      req = openNodeRequest(url, opts.method ?? 'GET', opts.headers ?? {}, opts.body);
    } catch (err) {
      fail(new HttpClientError(classifyNodeNetworkError(opts.kind, err, secrets)));
      return;
    }

    req.on('error', (err) => {
      if (opts.signal.aborted) {
        onAbort();
        return;
      }
      fail(new HttpClientError(classifyNodeNetworkError(opts.kind, err, secrets)));
    });

    req.on('response', (res) => {
      const status = res.statusCode ?? 0;
      if (status >= 300 && status < 400) {
        res.resume();
        fail(
          new HttpClientError(
            redactError(
              {
                code: 'network',
                message: `Unexpected redirect (HTTP ${status}) from ${opts.kind}. Redirects are disabled.`,
                fix: { label: 'Open settings', action: 'open-settings' },
              },
              secrets,
            ),
          ),
        );
        return;
      }

      const chunks: Buffer[] = [];
      let totalBytes = 0;

      res.on('data', (chunk: Buffer) => {
        if (settled) return;
        totalBytes += chunk.length;
        if (totalBytes > maxBytes) {
          res.resume();
          fail(
            new HttpClientError(
              redactError(
                {
                  code: 'bad-output',
                  message: `Response from ${opts.kind} exceeded ${maxBytes} bytes.`,
                  fix: { label: 'Retry', action: 'retry' },
                },
                secrets,
              ),
            ),
          );
          return;
        }
        chunks.push(chunk);
      });

      res.on('end', () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve({
          status,
          headers: res.headers,
          body: Buffer.concat(chunks, totalBytes).toString('utf8'),
        });
      });

      res.on('error', (err) => {
        if (opts.signal.aborted) {
          onAbort();
          return;
        }
        fail(new HttpClientError(classifyNodeNetworkError(opts.kind, err, secrets)));
      });
    });
  });
}

export interface HttpStreamAttempt {
  url: string;
  method?: 'GET' | 'POST';
  headers: Record<string, string>;
  body?: string;
}

export interface HttpStreamOptions extends HttpStreamAttempt {
  kind: C.ProviderKind;
  signal: AbortSignal;
  timeouts: { firstEventMs: number; idleMs: number };
  secrets?: readonly string[];
  hasSecret?: boolean;
  onChunk(chunk: Buffer): C.StreamEvent[];
  onEnd(): C.StreamEvent[];
  retryOnErrorStatus?(status: number, body: string): HttpStreamAttempt | null | undefined;
}

export async function* httpStream(opts: HttpStreamOptions): AsyncIterable<C.StreamEvent> {
  const secrets = opts.secrets ?? [];
  if (opts.signal.aborted) {
    yield { type: 'done', reason: 'cancelled' };
    return;
  }

  let parsedUrl: URL;
  try {
    parsedUrl = parseHttpUrl(opts.url, opts.kind, secrets);
  } catch (err) {
    if (err instanceof HttpClientError) {
      yield { type: 'error', error: err.sideAskError };
    } else {
      yield { type: 'error', error: classifyNodeNetworkError(opts.kind, err, secrets) };
    }
    return;
  }

  const queue: C.StreamEvent[] = [];
  let closed = false;
  let terminated = false;
  let sawFirstServerEvent = false;
  let sawText = false;
  let rawChunks: Buffer[] = [];
  let rawBytes = 0;
  let waiter: (() => void) | null = null;
  let firstEventTimer: ReturnType<typeof setTimeout> | undefined;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let currentReq: http.ClientRequest | undefined;

  const wake = (): void => {
    if (waiter) {
      const fn = waiter;
      waiter = null;
      fn();
    }
  };

  const pushEvent = (ev: C.StreamEvent): void => {
    if (terminated) return;
    queue.push(ev);
    wake();
  };

  const clearTimers = (): void => {
    if (firstEventTimer !== undefined) {
      clearTimeout(firstEventTimer);
      firstEventTimer = undefined;
    }
    if (idleTimer !== undefined) {
      clearTimeout(idleTimer);
      idleTimer = undefined;
    }
  };

  const cleanup = (): void => {
    clearTimers();
    opts.signal.removeEventListener('abort', onAbort);
    if (currentReq) {
      const req = currentReq;
      currentReq = undefined;
      req.destroy();
    }
  };

  const emitTerminal = (ev: Extract<C.StreamEvent, { type: 'done' | 'error' }>): void => {
    if (terminated) return;
    terminated = true;
    const finalEv =
      ev.type === 'error'
        ? ({ type: 'error', error: redactError(ev.error, secrets) } as const)
        : ev;
    queue.push(finalEv);
    closed = true;
    cleanup();
    wake();
  };

  const finalizeDone = (reason: 'complete' | 'cancelled' | 'truncated'): void => {
    if (terminated) return;
    if (reason === 'cancelled' || sawText) {
      emitTerminal({ type: 'done', reason });
      return;
    }
    if (reason === 'truncated') {
      // Explain why a truncated response has no text (for example when thinking used the full token budget).
      pushEvent({
        type: 'status',
        kind: 'warning',
        message: 'The model reached its token limit before writing an answer.',
      });
      emitTerminal({ type: 'done', reason: 'truncated' });
      return;
    }
    const rawBody = Buffer.concat(rawChunks, rawBytes).toString('utf8');
    const jsonErr = extractJsonErrorFromBody(rawBody);
    if (jsonErr !== null) {
      emitTerminal({
        type: 'error',
        error: classifyJsonError(opts.kind, jsonErr, secrets),
      });
      return;
    }
    emitTerminal({
      type: 'error',
      error: classifyError(opts.kind, { code: null, signal: null, stderr: '' }, `${opts.kind} returned no output`),
    });
  };

  const resetIdleTimer = (): void => {
    if (terminated) return;
    if (idleTimer !== undefined) clearTimeout(idleTimer);
    if (Number.isFinite(opts.timeouts.idleMs) && opts.timeouts.idleMs > 0) {
      idleTimer = setTimeout(() => {
        emitTerminal({
          type: 'error',
          error: {
            code: 'timeout',
            message: `Stream from ${opts.kind} was idle for ${opts.timeouts.idleMs} ms.`,
            fix: { label: 'Retry', action: 'retry' },
          },
        });
      }, opts.timeouts.idleMs);
    }
  };

  const startFirstEventTimer = (): void => {
    if (firstEventTimer !== undefined) clearTimeout(firstEventTimer);
    if (Number.isFinite(opts.timeouts.firstEventMs) && opts.timeouts.firstEventMs > 0) {
      firstEventTimer = setTimeout(() => {
        emitTerminal({
          type: 'error',
          error: {
            code: 'timeout',
            message: `Timed out waiting for first event from ${opts.kind} (${opts.timeouts.firstEventMs} ms).`,
            fix: { label: 'Retry', action: 'retry' },
          },
        });
      }, opts.timeouts.firstEventMs);
    }
  };

  const onAbort = (): void => {
    emitTerminal({ type: 'done', reason: 'cancelled' });
  };

  opts.signal.addEventListener('abort', onAbort, { once: true });

  if (opts.hasSecret && parsedUrl.protocol === 'http:' && !isLoopbackHttp(parsedUrl)) {
    pushEvent({
      type: 'status',
      kind: 'warning',
      message: 'API key is being sent over unencrypted non-loopback HTTP.',
    });
  }

  startFirstEventTimer();

  const processEvents = (events: C.StreamEvent[]): boolean => {
    for (const ev of events) {
      if (terminated) return true;
      if (!sawFirstServerEvent) {
        sawFirstServerEvent = true;
        if (firstEventTimer !== undefined) {
          clearTimeout(firstEventTimer);
          firstEventTimer = undefined;
        }
      }
      resetIdleTimer();
      if (ev.type === 'text' && ev.delta.length > 0) {
        sawText = true;
        rawChunks = [];
        rawBytes = 0;
      }
      if (ev.type === 'done') {
        finalizeDone(ev.reason);
        return true;
      }
      if (ev.type === 'error') {
        emitTerminal(ev);
        return true;
      }
      pushEvent(ev);
    }
    return false;
  };

  const startAttempt = (attempt: HttpStreamAttempt, allowRetry: boolean): void => {
    if (terminated) return;

    let attemptUrl: URL;
    try {
      attemptUrl = parseHttpUrl(attempt.url, opts.kind, secrets);
    } catch (err) {
      if (err instanceof HttpClientError) {
        emitTerminal({ type: 'error', error: err.sideAskError });
      } else {
        emitTerminal({ type: 'error', error: classifyNodeNetworkError(opts.kind, err, secrets) });
      }
      return;
    }

    let req: http.ClientRequest;
    try {
      req = openNodeRequest(attemptUrl, attempt.method ?? 'POST', attempt.headers, attempt.body);
    } catch (err) {
      emitTerminal({ type: 'error', error: classifyNodeNetworkError(opts.kind, err, secrets) });
      return;
    }
    currentReq = req;

    req.on('error', (err) => {
      if (terminated || currentReq !== req) return;
      if (opts.signal.aborted) {
        onAbort();
        return;
      }
      emitTerminal({ type: 'error', error: classifyNodeNetworkError(opts.kind, err, secrets) });
    });

    req.on('response', (res) => {
      if (terminated || currentReq !== req) {
        res.resume();
        return;
      }

      const status = res.statusCode ?? 0;

      if (status >= 300 && status < 400) {
        res.resume();
        emitTerminal({
          type: 'error',
          error: {
            code: 'network',
            message: `Unexpected redirect (HTTP ${status}) from ${opts.kind}. Redirects are disabled.`,
            fix: { label: 'Open settings', action: 'open-settings' },
          },
        });
        return;
      }

      if (status >= 400 || status < 200) {
        const errChunks: Buffer[] = [];
        let errBytes = 0;

        res.on('data', (chunk: Buffer) => {
          if (terminated || currentReq !== req) return;
          if (errBytes < MAX_ERROR_BODY_BYTES) {
            const room = MAX_ERROR_BODY_BYTES - errBytes;
            const slice = chunk.length > room ? chunk.subarray(0, room) : chunk;
            errChunks.push(slice);
            errBytes += slice.length;
          }
        });

        res.on('end', () => {
          if (terminated || currentReq !== req) return;
          if (opts.signal.aborted) {
            onAbort();
            return;
          }
          const bodyText = Buffer.concat(errChunks, errBytes).toString('utf8');
          if (allowRetry && !sawFirstServerEvent && opts.retryOnErrorStatus) {
            const nextAttempt = opts.retryOnErrorStatus(status, bodyText);
            if (nextAttempt) {
              currentReq = undefined;
              startAttempt(nextAttempt, false);
              return;
            }
          }
          emitTerminal({ type: 'error', error: classifyHttpError(opts.kind, status, bodyText, secrets) });
        });

        res.on('error', (err) => {
          if (terminated || currentReq !== req) return;
          if (opts.signal.aborted) {
            onAbort();
            return;
          }
          emitTerminal({ type: 'error', error: classifyNodeNetworkError(opts.kind, err, secrets) });
        });
        return;
      }

      let resEnded = false;
      rawChunks = [];
      rawBytes = 0;

      res.on('data', (chunk: Buffer) => {
        if (terminated || currentReq !== req) return;
        if (sawFirstServerEvent) {
          resetIdleTimer();
        }
        // Keep a bounded prefix of the raw body only until text arrives so plain JSON errors on HTTP 200 can be read.
        if (!sawText && rawBytes < MAX_ERROR_BODY_BYTES) {
          const room = MAX_ERROR_BODY_BYTES - rawBytes;
          const slice = chunk.length > room ? chunk.subarray(0, room) : chunk;
          rawChunks.push(slice);
          rawBytes += slice.length;
        }
        try {
          const events = opts.onChunk(chunk);
          processEvents(events);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          emitTerminal({
            type: 'error',
            error: classifyError(opts.kind, { code: null, signal: null, stderr: msg }, msg),
          });
        }
      });

      res.on('end', () => {
        resEnded = true;
        if (terminated || currentReq !== req) return;
        if (opts.signal.aborted) {
          onAbort();
          return;
        }
        try {
          const tail = opts.onEnd();
          if (processEvents(tail)) return;
          finalizeDone('complete');
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          emitTerminal({
            type: 'error',
            error: classifyError(opts.kind, { code: null, signal: null, stderr: msg }, msg),
          });
        }
      });

      res.on('close', () => {
        if (resEnded || terminated || currentReq !== req) return;
        if (opts.signal.aborted) {
          onAbort();
          return;
        }
        emitTerminal({
          type: 'error',
          error: {
            code: 'network',
            message: `Connection to ${opts.kind} closed unexpectedly before the stream completed.`,
            fix: { label: 'Retry', action: 'retry' },
          },
        });
      });

      res.on('error', (err) => {
        if (terminated || currentReq !== req) return;
        if (opts.signal.aborted) {
          onAbort();
          return;
        }
        emitTerminal({ type: 'error', error: classifyNodeNetworkError(opts.kind, err, secrets) });
      });
    });
  };

  startAttempt(
    {
      url: opts.url,
      method: opts.method,
      headers: opts.headers,
      body: opts.body,
    },
    true,
  );

  try {
    while (true) {
      while (queue.length > 0) {
        const next = queue.shift()!;
        yield next;
        if (next.type === 'done' || next.type === 'error') {
          return;
        }
      }
      if (closed) return;
      await new Promise<void>((resolve) => {
        waiter = resolve;
      });
    }
  } finally {
    terminated = true;
    closed = true;
    cleanup();
  }
}

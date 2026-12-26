import { accessSync, constants, statSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type * as C from '../contracts';
import { buildPath, childEnv, findBinary } from '../core/env';
import { classifyError, redact } from '../core/errors';
import { newId } from '../core/ids';
import { createLineSplitter } from '../core/lines';
import { runProcess, type RunningProcess } from './process';
import { prepareWorkDirs } from './workdir';

const DEFAULT_FIRST_EVENT_MS = 180_000;
const DEFAULT_IDLE_MS = 300_000;
export const DEFAULT_EXIT_GRACE_MS = 3_000;
const FEATURES_MS = 10_000;
const DEFAULT_MODELS_MAX_BYTES = 4 * 1024 * 1024;
const DEFAULT_PROBE_MAX_BYTES = 1024 * 1024;
const NON_JSON_TAIL_MAX_BYTES = 4 * 1024;

function isExecutableFile(candidate: string): boolean {
  try {
    if (!statSync(candidate).isFile()) return false;
    if (process.platform !== 'win32') {
      accessSync(candidate, constants.X_OK);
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

async function buildExecutionEnv(
  ctx: C.ProviderContext,
  extraEnv?: Record<string, string>,
): Promise<{ pathDirs: string[]; env: NodeJS.ProcessEnv; secretValues: string[] }> {
  const home = os.homedir();
  const nvmVersions = await readNvmVersions(home);
  const pathDirs = buildPath({
    envPath: process.env.PATH,
    home,
    platform: process.platform,
    extra: ctx.extraPathDirs,
    nvmVersions,
  });

  const secrets: Record<string, string> = {};
  const secretSet = new Set<string>();

  for (const entry of ctx.subscription.env ?? []) {
    if (entry.secretId) {
      const value = ctx.resolveSecret(entry.secretId);
      if (value !== null && value.length > 0) {
        secrets[entry.secretId] = value;
        secretSet.add(value);
      }
    }
  }

  if (ctx.subscription.apiKeySecretId) {
    const apiKey = ctx.resolveSecret(ctx.subscription.apiKeySecretId);
    if (apiKey !== null && apiKey.length > 0) {
      secretSet.add(apiKey);
    }
  }

  const env = childEnv({
    base: process.env,
    sub: ctx.subscription,
    path: pathDirs,
    secrets,
    platform: process.platform,
  });

  if (extraEnv) {
    for (const [key, value] of Object.entries(extraEnv)) {
      env[key] = value;
    }
  }

  return { pathDirs, env, secretValues: Array.from(secretSet) };
}

function resolveBinary(
  adapter: C.CliAdapter,
  sub: C.Subscription,
  pathDirs: string[],
): string | null {
  const explicit = sub.binaryPath?.trim();
  if (explicit) {
    const hasSeparator = explicit.includes('/') || explicit.includes('\\') || path.isAbsolute(explicit);
    if (hasSeparator) {
      return isExecutableFile(explicit) ? explicit : null;
    }
    return findBinary([explicit], pathDirs, isExecutableFile);
  }
  return findBinary(adapter.binaryNames, pathDirs, isExecutableFile);
}

function redactSideAskError(error: C.SideAskError, secretValues: readonly string[]): C.SideAskError {
  const list = [...secretValues];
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

function binaryMissingError(kind: C.ProviderKind, secretValues: readonly string[]): C.SideAskError {
  return redactSideAskError(
    classifyError(kind, { code: null, signal: null, stderr: 'ENOENT: binary not found' }, 'ENOENT'),
    secretValues,
  );
}

function isJsonLine(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return false;
  try {
    JSON.parse(trimmed);
    return true;
  } catch {
    return false;
  }
}

class Utf8Tail {
  private buf: Buffer = Buffer.alloc(0);
  private truncated = false;

  constructor(private readonly maxBytes: number) {}

  appendLine(line: string): void {
    if (!line) return;
    const prefix = this.buf.length > 0 ? '\n' : '';
    const addition = Buffer.from(prefix + line, 'utf8');
    if (addition.length >= this.maxBytes) {
      this.buf = addition.subarray(addition.length - this.maxBytes);
      this.truncated = true;
      return;
    }
    const combined = Buffer.concat([this.buf, addition]);
    if (combined.length > this.maxBytes) {
      this.buf = combined.subarray(combined.length - this.maxBytes);
      this.truncated = true;
    } else {
      this.buf = combined;
    }
  }

  toString(): string {
    if (this.buf.length === 0) return '';
    let out = this.buf;
    if (this.truncated) {
      let skip = 0;
      while (skip < 3 && skip < out.length && (out[skip]! & 0xc0) === 0x80) {
        skip++;
      }
      if (skip > 0) out = out.subarray(skip);
    }
    return out.toString('utf8');
  }
}

async function runBufferedCommand(opts: {
  bin: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  signal: AbortSignal;
  timeoutMs: number;
  maxBytes: number;
  secretValues: readonly string[];
}): Promise<{ stdout: string; exit: C.ExitInfo; aborted: boolean; timedOut: boolean; exceededMaxBytes: boolean }> {
  if (opts.signal.aborted) {
    return {
      stdout: '',
      exit: { code: null, signal: null, stderr: '' },
      aborted: true,
      timedOut: false,
      exceededMaxBytes: false,
    };
  }

  const proc = runProcess({
    bin: opts.bin,
    args: opts.args,
    cwd: opts.cwd,
    env: opts.env,
    stdin: '',
  });

  let aborted = false;
  let timedOut = false;
  let exceededMaxBytes = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const onAbort = (): void => {
    aborted = true;
    void proc.kill();
  };

  opts.signal.addEventListener('abort', onAbort, { once: true });

  if (Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0) {
    timer = setTimeout(() => {
      timedOut = true;
      void proc.kill();
    }, opts.timeoutMs);
  }

  const chunks: Buffer[] = [];
  let totalBytes = 0;

  try {
    for await (const chunk of proc.stdout) {
      if (aborted || timedOut) break;
      if (totalBytes + chunk.length > opts.maxBytes) {
        const room = opts.maxBytes - totalBytes;
        if (room > 0) {
          chunks.push(chunk.subarray(0, room));
          totalBytes += room;
        }
        exceededMaxBytes = true;
        await proc.kill();
        break;
      }
      chunks.push(chunk);
      totalBytes += chunk.length;
    }

    const exit = await proc.exit;
    return {
      stdout: Buffer.concat(chunks, totalBytes).toString('utf8'),
      exit: { ...exit, stderr: redact(exit.stderr, [...opts.secretValues]) },
      aborted,
      timedOut,
      exceededMaxBytes,
    };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    opts.signal.removeEventListener('abort', onAbort);
    await proc.kill().catch(() => {});
  }
}

function reconcileTextDelta(emittedText: string, delta: string, isSnapshot: boolean): string {
  if (!isSnapshot) return delta;
  if (!delta || !delta.startsWith(emittedText)) return '';
  return delta.slice(emittedText.length);
}

/**
 * Wraps a pure `CliAdapter` into a full `SubscriptionProvider`, enforcing process lifecycle,
 * workdirs, timeouts, abort cancellation, secret redaction, non-JSON fallback, and unsafe-mode kill-gates.
 */
export function createCliProvider(adapter: C.CliAdapter): C.SubscriptionProvider {
  const known = new Map<string, string[]>();                         // features, by program and its date

  const featuresOf = async (bin: string, cwd: string, env: NodeJS.ProcessEnv, signal: AbortSignal): Promise<string[]> => {
    const { featuresCall } = adapter;
    if (!featuresCall) return [];
    try {
      const key = `${bin} ${statSync(bin).mtimeMs}`;
      const found = known.get(key);
      if (found) return found;
      const { stdout, exit } = await runBufferedCommand({
        bin, args: featuresCall.args, cwd, env, signal, timeoutMs: FEATURES_MS, maxBytes: DEFAULT_PROBE_MAX_BYTES, secretValues: [],
      });
      const features = exit.code === 0 ? featuresCall.parse(stdout) : [];
      if (features.length > 0) known.set(key, features);
      return features;
    } catch {
      return [];                        // an old version that has none
    }
  };

  return {
    kind: adapter.kind,
    streams: adapter.streams,
    ...(adapter.takesImages && { takesImages: true }),
    ...(adapter.canSearch && { canSearch: true }),
    ...(adapter.canSee && {
      async canSee(modelId: string, ctx: C.ProviderContext): Promise<boolean | null> {
        try {
          return await adapter.canSee!(modelId, (await buildExecutionEnv(ctx)).env);
        } catch {
          return null;
        }
      },
    }),

    async *send(req: C.ChatRequest, ctx: C.ProviderContext): AsyncIterable<C.StreamEvent> {
      if (ctx.signal.aborted) {
        yield { type: 'done', reason: 'cancelled' };
        return;
      }

      const { pathDirs, env: baseEnv, secretValues } = await buildExecutionEnv(ctx);
      const bin = resolveBinary(adapter, ctx.subscription, pathDirs);
      if (!bin) {
        yield { type: 'error', error: binaryMissingError(adapter.kind, secretValues) };
        return;
      }

      if (ctx.signal.aborted) {
        yield { type: 'done', reason: 'cancelled' };
        return;
      }

      const dirs = await prepareWorkDirs(ctx.workRoot, ctx.subscription.id, req.requestId, adapter.cwdFiles);

      try {
        if (ctx.signal.aborted) {
          yield { type: 'done', reason: 'cancelled' };
          return;
        }

        const features = await featuresOf(bin, dirs.cwd, baseEnv, ctx.signal);
        let invocation: C.CliInvocation;
        try {
          invocation = adapter.chat(req, ctx.subscription, dirs, features);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          yield {
            type: 'error',
            error: redactSideAskError(
              classifyError(adapter.kind, { code: null, signal: null, stderr: msg }, msg),
              secretValues,
            ),
          };
          return;
        }

        const env = invocation.env ? { ...baseEnv, ...invocation.env } : baseEnv;
        const parser = adapter.parser();
        const splitter = createLineSplitter();
        const nonJsonTail = new Utf8Tail(NON_JSON_TAIL_MAX_BYTES);

        const proc: RunningProcess = runProcess({
          bin,
          args: invocation.args,
          cwd: dirs.cwd,
          env,
          stdin: invocation.stdin,
        });

        const queue: C.StreamEvent[] = [];
        let waiter: (() => void) | null = null;
        let closed = false;
        let terminating = false;
        let terminated = false;
        let settlingPending = false;
        let procSettled = false;
        let killPromise: Promise<void> | null = null;

        let sawFirstEvent = false;
        let sawTextEvent = false;
        let emittedText = '';
        const streamState: {
          pendingTerminal: Extract<C.StreamEvent, { type: 'done' | 'error' }> | null;
        } = { pendingTerminal: null };

        let firstEventTimer: ReturnType<typeof setTimeout> | undefined;
        let idleTimer: ReturnType<typeof setTimeout> | undefined;
        let exitGraceTimer: ReturnType<typeof setTimeout> | undefined;

        const firstEventMs = ctx.timeouts?.firstEventMs ?? DEFAULT_FIRST_EVENT_MS;
        const idleMs = ctx.timeouts?.idleMs ?? DEFAULT_IDLE_MS;
        const exitGraceMs = ctx.timeouts?.exitGraceMs ?? DEFAULT_EXIT_GRACE_MS;

        const wake = (): void => {
          if (waiter) {
            const fn = waiter;
            waiter = null;
            fn();
          }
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
          if (exitGraceTimer !== undefined) {
            clearTimeout(exitGraceTimer);
            exitGraceTimer = undefined;
          }
        };

        const killOnce = (): Promise<void> => {
          if (!killPromise) {
            killPromise = proc.kill().catch(() => {});
          }
          return killPromise;
        };

        const terminate = async (
          ev: Extract<C.StreamEvent, { type: 'done' | 'error' }>,
          killFirst: boolean,
        ): Promise<void> => {
          if (terminating || terminated) return;
          terminating = true;
          clearTimers();
          ctx.signal.removeEventListener('abort', onAbort);
          if (killFirst) {
            await killOnce();
          }
          terminated = true;
          const finalEv: Extract<C.StreamEvent, { type: 'done' | 'error' }> =
            ev.type === 'error'
              ? { type: 'error', error: redactSideAskError(ev.error, secretValues) }
              : ev;
          queue.push(finalEv);
          closed = true;
          wake();
        };

        const emitFallbackOrEmptyError = async (
          terminal: Extract<C.StreamEvent, { type: 'done' | 'error' }>,
          exitInfo: C.ExitInfo,
          killFirst: boolean,
        ): Promise<void> => {
          const fallback = redact(nonJsonTail.toString(), secretValues);
          if (fallback.trim().length > 0 && !isJsonLine(fallback)) {
            pushNonTerminal({ type: 'text', delta: fallback });
            await terminate(terminal, killFirst);
            return;
          }
          if (killFirst) {
            // Stop the lingering program first so exit stderr is available when classifying the empty output.
            await killOnce();
            const rawExit = await proc.exit;
            procSettled = true;
            if (terminating || terminated) return;
            exitInfo = { ...rawExit, stderr: redact(rawExit.stderr, secretValues) };
          }
          await terminate(
            {
              type: 'error',
              error: classifyError(adapter.kind, exitInfo, `${adapter.kind} returned no output`),
            },
            false,
          );
        };

        const finishPending = async (
          pending: Extract<C.StreamEvent, { type: 'done' | 'error' }>,
          exitInfo: C.ExitInfo | null,
          killFirst: boolean,
        ): Promise<void> => {
          if (terminating || terminated || settlingPending) return;
          settlingPending = true;
          if (pending.type === 'done' && pending.reason === 'complete' && !sawTextEvent) {
            await emitFallbackOrEmptyError(
              pending,
              exitInfo ?? { code: null, signal: null, stderr: '' },
              killFirst,
            );
            return;
          }
          await terminate(pending, killFirst);
        };

        const startExitGraceTimer = (): void => {
          if (terminating || terminated) return;
          // Once a terminal event arrives, stop idle tracking and give the child a short grace window to exit.
          if (idleTimer !== undefined) {
            clearTimeout(idleTimer);
            idleTimer = undefined;
          }
          if (exitGraceTimer !== undefined) return;
          if (Number.isFinite(exitGraceMs) && exitGraceMs >= 0) {
            exitGraceTimer = setTimeout(() => {
              exitGraceTimer = undefined;
              const pending = streamState.pendingTerminal;
              if (!pending || terminating || terminated) return;
              void finishPending(pending, null, true);
            }, exitGraceMs);
          }
        };

        const resetIdleTimer = (): void => {
          if (terminating || terminated) return;
          if (idleTimer !== undefined) clearTimeout(idleTimer);
          if (Number.isFinite(idleMs) && idleMs > 0) {
            idleTimer = setTimeout(() => {
              void terminate(
                {
                  type: 'error',
                  error: {
                    code: 'timeout',
                    message: `${adapter.kind} stream was idle for ${idleMs} ms.`,
                    fix: { label: 'Retry', action: 'retry' },
                  },
                },
                true,
              );
            }, idleMs);
          }
        };

        if (Number.isFinite(firstEventMs) && firstEventMs > 0) {
          firstEventTimer = setTimeout(() => {
            void terminate(
              {
                type: 'error',
                error: {
                  code: 'timeout',
                  message: `Timed out waiting for first event from ${adapter.kind} (${firstEventMs} ms).`,
                  fix: { label: 'Retry', action: 'retry' },
                },
              },
              true,
            );
          }, firstEventMs);
        }

        const onAbort = (): void => {
          void terminate({ type: 'done', reason: 'cancelled' }, true);
        };

        ctx.signal.addEventListener('abort', onAbort, { once: true });

        const pushNonTerminal = (ev: Exclude<C.StreamEvent, { type: 'done' | 'error' }>): void => {
          if (terminating || terminated) return;
          if (ev.type === 'text') {
            if (ev.delta.length === 0) return;
            const delta = reconcileTextDelta(emittedText, ev.delta, false);
            if (delta.length === 0) return;
            emittedText += delta;
            sawTextEvent = true;
            queue.push({ type: 'text', delta });
          } else {
            queue.push(ev);
          }
          wake();
        };

        const handleParsedLine = async (rawLine: string): Promise<boolean> => {
          if (terminating || terminated || streamState.pendingTerminal) return true;
          const events = parser.line(rawLine);
          if (events.length === 0) {
            if (rawLine.trim().length > 0 && !isJsonLine(rawLine)) {
              nonJsonTail.appendLine(rawLine);
            }
            return false;
          }

          for (const ev of events) {
            if (terminating || terminated) return true;
            if (!sawFirstEvent) {
              sawFirstEvent = true;
              if (firstEventTimer !== undefined) {
                clearTimeout(firstEventTimer);
                firstEventTimer = undefined;
              }
            }
            resetIdleTimer();

            if (ev.type === 'error') {
              if (ev.error.code === 'unsafe-mode') {
                await terminate(ev, true);
                return true;
              }
              streamState.pendingTerminal = ev;
              startExitGraceTimer();
              return true;
            }

            if (ev.type === 'done') {
              streamState.pendingTerminal = ev;
              startExitGraceTimer();
              return true;
            }

            pushNonTerminal(ev);
          }

          return false;
        };

        const pump = (async (): Promise<void> => {
          try {
            let stopReading = false;
            for await (const chunk of proc.stdout) {
              if (terminating || terminated || stopReading) break;
              const lines = splitter.push(chunk);
              for (const line of lines) {
                stopReading = await handleParsedLine(line);
                if (stopReading || terminating || terminated) break;
              }
              // Break right away after a terminal event so a child that leaves stdout open does not block exit.
              if (stopReading || terminating || terminated) break;
            }

            if (!terminating && !terminated && !stopReading) {
              for (const line of splitter.flush()) {
                stopReading = await handleParsedLine(line);
                if (stopReading || terminating || terminated) break;
              }
            }

            const rawExit = await proc.exit;
            procSettled = true;
            if (terminating || terminated || settlingPending) return;

            const safeExit: C.ExitInfo = {
              ...rawExit,
              stderr: redact(rawExit.stderr, secretValues),
            };

            const pending = streamState.pendingTerminal;
            if (pending) {
              await finishPending(pending, safeExit, false);
              return;
            }

            const endEvents = parser.end(safeExit);
            let terminalFromEnd: Extract<C.StreamEvent, { type: 'done' | 'error' }> | null = null;
            for (const ev of endEvents) {
              if (ev.type === 'error' || ev.type === 'done') {
                terminalFromEnd = ev;
                break;
              }
              pushNonTerminal(ev);
            }

            if (terminalFromEnd?.type === 'error') {
              await terminate(terminalFromEnd, false);
              return;
            }

            if (!sawTextEvent && safeExit.code === 0 && safeExit.signal === null) {
              await emitFallbackOrEmptyError(
                terminalFromEnd ?? { type: 'done', reason: 'complete' },
                safeExit,
                false,
              );
              return;
            }

            if (terminalFromEnd) {
              await terminate(terminalFromEnd, false);
            } else if (safeExit.code !== 0 || safeExit.signal !== null) {
              await terminate({ type: 'error', error: classifyError(adapter.kind, safeExit) }, false);
            } else {
              await terminate({ type: 'done', reason: 'complete' }, false);
            }
          } catch (err) {
            if (!terminating && !terminated && !settlingPending) {
              const msg = err instanceof Error ? err.message : String(err);
              await terminate(
                {
                  type: 'error',
                  error: classifyError(adapter.kind, { code: null, signal: null, stderr: msg }, msg),
                },
                true,
              );
            }
          }
        })();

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
          terminating = true;
          closed = true;
          clearTimers();
          ctx.signal.removeEventListener('abort', onAbort);
          if (!procSettled) {
            await killOnce();
            await proc.exit.catch(() => {});
          }
          await pump.catch(() => {});
        }
      } finally {
        await dirs.dispose();
      }
    },

    async listModels(ctx: C.ProviderContext): Promise<C.ModelInfo[]> {
      if (!adapter.modelsCall) {
        return adapter.staticModels ? [...adapter.staticModels] : [];
      }
      if (ctx.signal.aborted) {
        throw new Error(`Model listing cancelled for ${adapter.kind}.`);
      }

      const { pathDirs, env, secretValues } = await buildExecutionEnv(ctx);
      const bin = resolveBinary(adapter, ctx.subscription, pathDirs);
      if (!bin) {
        throw new Error(binaryMissingError(adapter.kind, secretValues).message);
      }

      const dirs = await prepareWorkDirs(ctx.workRoot, ctx.subscription.id, `models-${newId()}`, adapter.cwdFiles);
      try {
        const res = await runBufferedCommand({
          bin,
          args: adapter.modelsCall.args,
          cwd: dirs.cwd,
          env,
          signal: ctx.signal,
          timeoutMs: ctx.timeouts?.firstEventMs ?? DEFAULT_FIRST_EVENT_MS,
          maxBytes: adapter.modelsCall.maxBytes ?? DEFAULT_MODELS_MAX_BYTES,
          secretValues,
        });

        if (res.aborted) {
          throw new Error(`Model listing cancelled for ${adapter.kind}.`);
        }
        if (res.timedOut) {
          throw new Error(`Timed out listing models for ${adapter.kind}.`);
        }
        if (res.exceededMaxBytes) {
          throw new Error(`Model listing exceeded size limit for ${adapter.kind}.`);
        }
        if (res.exit.code !== 0) {
          const classified = classifyError(adapter.kind, {
            ...res.exit,
            stderr: redact(res.exit.stderr, secretValues),
          });
          throw new Error(classified.message);
        }

        const parsed = adapter.modelsCall.parse(res.stdout);
        if (parsed.length === 0) {
          throw new Error(`No models returned by ${adapter.kind}.`);
        }
        return parsed;
      } finally {
        await dirs.dispose();
      }
    },

    async probe(ctx: C.ProviderContext): Promise<C.ProbeResult> {
      if (ctx.signal.aborted) {
        return { ok: false, error: { code: 'unknown', message: 'Probe cancelled.' } };
      }

      const { pathDirs, env, secretValues } = await buildExecutionEnv(ctx);
      const bin = resolveBinary(adapter, ctx.subscription, pathDirs);
      if (!bin) {
        return { ok: false, error: binaryMissingError(adapter.kind, secretValues) };
      }

      const dirs = await prepareWorkDirs(ctx.workRoot, ctx.subscription.id, `probe-${newId()}`, adapter.cwdFiles);
      try {
        const res = await runBufferedCommand({
          bin,
          args: adapter.probeCall.args,
          cwd: dirs.cwd,
          env,
          signal: ctx.signal,
          timeoutMs: ctx.timeouts?.firstEventMs ?? DEFAULT_FIRST_EVENT_MS,
          maxBytes: DEFAULT_PROBE_MAX_BYTES,
          secretValues,
        });

        if (res.aborted) {
          return { ok: false, binary: bin, error: { code: 'unknown', message: 'Probe cancelled.' } };
        }
        if (res.timedOut) {
          return {
            ok: false,
            binary: bin,
            error: {
              code: 'timeout',
              message: `Timed out probing ${adapter.kind}.`,
              fix: { label: 'Retry', action: 'retry' },
            },
          };
        }

        const parsed = adapter.probeCall.parse(res.stdout, res.exit);
        return {
          ...parsed,
          binary: bin,
          ...(parsed.error ? { error: redactSideAskError(parsed.error, secretValues) } : {}),
        };
      } finally {
        await dirs.dispose();
      }
    },
  };
}

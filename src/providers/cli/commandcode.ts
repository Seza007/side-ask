import type * as C from '../../contracts';
import { commandCodeEfforts } from '../../core/efforts';
import { classifyError } from '../../core/errors';

const ANSI_RE = /\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const MODEL_LINE_RE = /^([a-z0-9][a-z0-9._:\/-]*)\s{2,}(\S.*)$/i;
const HEADER_COUNT_RE = /Available models\s*·\s*(\d+)\s+models/i;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function extractUsage(raw: unknown): C.Usage | undefined {
  if (!isRecord(raw)) return undefined;
  const inputTokens = typeof raw.inputTokens === 'number' ? raw.inputTokens : undefined;
  const outputTokens = typeof raw.outputTokens === 'number' ? raw.outputTokens : undefined;
  const cachedTokens = typeof raw.cacheReadTokens === 'number' ? raw.cacheReadTokens : undefined;
  if (inputTokens === undefined && outputTokens === undefined && cachedTokens === undefined) {
    return undefined;
  }
  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(cachedTokens !== undefined ? { cachedTokens } : {}),
  };
}

function reconcileSnapshot(emitted: string, snapshot: string): string {
  if (!snapshot) return '';
  if (!emitted) return snapshot;
  if (snapshot.length > emitted.length && snapshot.startsWith(emitted)) {
    return snapshot.slice(emitted.length);
  }
  return '';
}

function extractErrorMessage(errField: unknown, fallback: string): string {
  if (typeof errField === 'string' && errField.length > 0) return errField;
  if (isRecord(errField) && typeof errField.message === 'string' && errField.message.length > 0) {
    return errField.message;
  }
  return fallback;
}

export const commandcodeAdapter: C.CliAdapter = {
  kind: 'commandcode',
  streams: 'token',
  binaryNames: ['commandcode', 'cmd'],
  systemVia: 'prompt',
  // One turn still runs the tool that the model asks for, for example a web search. Rules that deny win in every mode.
  cwdFiles: { '.commandcode/settings.json': '{"permissions":{"deny":["*"]}}\n' },

  chat(req: C.ChatRequest, sub: C.Subscription, _dirs: C.WorkDirs): C.CliInvocation {
    const args: string[] = [
      '-p',
      '--output-format', 'json',
      '--no-session',
      '--skip-onboarding',
      '--no-auto-update',
      '--permission-mode', 'plan',
      '--safe-mode',
      '--no-skills',
      '--max-turns', '1',
      '-m', req.modelId,
    ];
    if (req.effort) {
      args.push('--effort', req.effort);
    }
    if (sub.extraArgs.length > 0) {
      args.push(...sub.extraArgs);
    }
    return { args, stdin: req.flatPromptWithSystem };
  },

  parser(): C.StreamParser {
    let emittedText = '';
    let terminalEmitted = false;

    return {
      line(raw: string): C.StreamEvent[] {
        if (terminalEmitted) return [];
        const trimmed = raw.trim();
        if (!trimmed) return [];

        let parsed: unknown;
        try {
          parsed = JSON.parse(trimmed);
        } catch {
          return [];
        }
        if (!isRecord(parsed)) return [];

        const type = parsed.type;

        if (type === 'event' && isRecord(parsed.event)) {
          const ev = parsed.event;
          const evType = ev.type;
          if (evType === 'text_delta' && typeof ev.delta === 'string' && ev.delta.length > 0) {
            emittedText += ev.delta;
            return [{ type: 'text', delta: ev.delta }];
          }
          if (evType === 'thinking_delta' && typeof ev.delta === 'string' && ev.delta.length > 0) {
            return [{ type: 'reasoning', delta: ev.delta }];
          }
          if (evType === 'run_error') {
            const msg = extractErrorMessage(ev.error, 'Command Code run error.');
            terminalEmitted = true;
            return [
              {
                type: 'error',
                error: classifyError('commandcode', { code: null, signal: null, stderr: msg }, msg),
              },
            ];
          }
          return [];
        }

        if (type === 'run_error') {
          const msg = extractErrorMessage(parsed.error, 'Command Code run error.');
          terminalEmitted = true;
          return [
            {
              type: 'error',
              error: classifyError('commandcode', { code: null, signal: null, stderr: msg }, msg),
            },
          ];
        }

        if (type === 'result') {
          const out: C.StreamEvent[] = [];
          const usage = extractUsage(parsed.usage);
          if (usage) {
            out.push({ type: 'usage', usage });
          }

          const subtype = typeof parsed.subtype === 'string' ? parsed.subtype : '';
          const stopReason = typeof parsed.stopReason === 'string' ? parsed.stopReason : '';

          // Ignore null, false, and '' on a successful result so valid output is not discarded.
          const hasError =
            parsed.error !== undefined &&
            parsed.error !== null &&
            parsed.error !== false &&
            parsed.error !== '';
          if (subtype === 'error' || hasError) {
            const msg = extractErrorMessage(parsed.error, 'Command Code returned an error.');
            terminalEmitted = true;
            out.push({
              type: 'error',
              error: classifyError('commandcode', { code: null, signal: null, stderr: msg }, msg),
            });
            return out;
          }

          if (typeof parsed.finalText === 'string' && parsed.finalText.length > 0) {
            const suffix = reconcileSnapshot(emittedText, parsed.finalText);
            if (suffix) {
              emittedText += suffix;
              out.push({ type: 'text', delta: suffix });
            }
          }

          const reason: 'complete' | 'truncated' =
            stopReason === 'max_tokens' || stopReason === 'max_turns' || subtype === 'max_turns'
              ? 'truncated'
              : 'complete';
          terminalEmitted = true;
          out.push({ type: 'done', reason });
          return out;
        }

        return [];
      },

      end(exit: C.ExitInfo): C.StreamEvent[] {
        if (terminalEmitted) return [];
        terminalEmitted = true;
        if (exit.code === 8) {
          return [
            {
              type: 'status',
              kind: 'warning',
              message: 'The model tried to use a tool and was stopped',
            },
            { type: 'done', reason: 'truncated' },
          ];
        }
        if (exit.code !== 0 || exit.signal !== null) {
          return [{ type: 'error', error: classifyError('commandcode', exit) }];
        }
        return [{ type: 'done', reason: 'complete' }];
      },
    };
  },

  modelsCall: {
    args: ['--list-models'],
    parse(stdout: string): C.ModelInfo[] {
      const clean = stdout.replace(ANSI_RE, '');
      const countMatch = HEADER_COUNT_RE.exec(clean);
      const expectedCount = countMatch ? Number(countMatch[1]) : null;

      const models: C.ModelInfo[] = [];
      for (const rawLine of clean.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line) continue;
        if (/^Decision models/i.test(line)) break;

        const match = MODEL_LINE_RE.exec(line);
        if (!match) continue;

        const id = match[1]!;
        const description = match[2]!.trim();
        if (id.endsWith(':') || /^(?:https?|cmd|docs)/i.test(id)) {
          continue;
        }

        const efforts = commandCodeEfforts(id);
        models.push({
          id,
          label: id,
          ...(description ? { description } : {}),
          ...(efforts && { efforts }),
        });
      }

      if (expectedCount !== null && models.length !== expectedCount) {
        console.warn(
          `[side-ask] Command Code listed ${expectedCount} models in header, parsed ${models.length}.`,
        );
      }

      return models;
    },
  },

  probeCall: {
    args: ['status'],
    parse(stdout: string, exit: C.ExitInfo): C.ProbeResult {
      const combined = `${stdout}\n${exit.stderr}`.trim();
      if (exit.code === 0) {
        if (/not\s+(?:logged|signed)\s+in/i.test(combined)) {
          return {
            ok: false,
            error: classifyError('commandcode', exit, combined),
          };
        }
        return { ok: true };
      }
      return {
        ok: false,
        error: classifyError('commandcode', exit, combined),
      };
    },
  },
};

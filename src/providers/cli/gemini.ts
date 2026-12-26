import type * as C from '../../contracts';
import { classifyError } from '../../core/errors';

const ANSI_RE = /\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const MODEL_HEADER_RE = /^(\S+) \((.+)\)$/;
const DESC_RE = /^\s+Description:\s+(.+)$/;
const CONTEXT_RE = /^\s+Context limit:\s+([\d,]+)\s+input tokens/i;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function extractUsage(raw: unknown): C.Usage | undefined {
  if (!isRecord(raw)) return undefined;
  const inputTokens = typeof raw.input_tokens === 'number' ? raw.input_tokens : undefined;
  const outputTokens = typeof raw.output_tokens === 'number' ? raw.output_tokens : undefined;
  const cachedTokens = typeof raw.cached === 'number' ? raw.cached : undefined;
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

export const geminiAdapter: C.CliAdapter = {
  kind: 'gemini',
  streams: 'token',
  binaryNames: ['gemini'],
  systemVia: 'prompt',

  chat(req: C.ChatRequest, sub: C.Subscription, _dirs: C.WorkDirs): C.CliInvocation {
    const args: string[] = [
      '-p', '',
      '-o', 'stream-json',
      '-m', req.modelId,
      '--approval-mode', 'plan',
      '--skip-trust',
    ];
    if (!sub.loadUserConfig) {
      args.push('-e', 'none', '--allowed-mcp-server-names', 'side-ask-none');
    }
    if (sub.extraArgs.length > 0) {
      args.push(...sub.extraArgs);
    }
    return { args, stdin: req.flatPromptWithSystem };
  },

  parser(): C.StreamParser {
    let emittedText = '';
    let pendingResultError = false;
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

        if (type === 'message') {
          if (parsed.role === 'user') return [];
          if (parsed.role === 'assistant' && typeof parsed.content === 'string' && parsed.content.length > 0) {
            if (parsed.delta === false) {
              const suffix = reconcileSnapshot(emittedText, parsed.content);
              if (!suffix) return [];
              emittedText += suffix;
              return [{ type: 'text', delta: suffix }];
            }
            emittedText += parsed.content;
            return [{ type: 'text', delta: parsed.content }];
          }
          return [];
        }

        if (type === 'error') {
          const msg =
            typeof parsed.message === 'string' && parsed.message.length > 0
              ? parsed.message
              : isRecord(parsed.error) && typeof parsed.error.message === 'string'
                ? parsed.error.message
                : 'Gemini reported an error.';
          if (parsed.severity === 'warning') {
            return [{ type: 'status', kind: 'warning', message: msg }];
          }
          terminalEmitted = true;
          return [
            {
              type: 'error',
              error: classifyError('gemini', { code: null, signal: null, stderr: msg }, msg),
            },
          ];
        }

        if (type === 'result') {
          const out: C.StreamEvent[] = [];
          const usage = extractUsage(parsed.stats);
          if (usage) {
            out.push({ type: 'usage', usage });
          }

          if (parsed.status === 'error') {
            const msg =
              typeof parsed.message === 'string' && parsed.message.length > 0
                ? parsed.message
                : isRecord(parsed.error) && typeof parsed.error.message === 'string'
                  ? parsed.error.message
                  : '';
            if (msg) {
              terminalEmitted = true;
              out.push({
                type: 'error',
                error: classifyError('gemini', { code: null, signal: null, stderr: msg }, msg),
              });
              return out;
            }
            pendingResultError = true;
            return out;
          }

          terminalEmitted = true;
          out.push({ type: 'done', reason: 'complete' });
          return out;
        }

        return [];
      },

      end(exit: C.ExitInfo): C.StreamEvent[] {
        if (terminalEmitted) return [];
        terminalEmitted = true;
        if (pendingResultError || exit.code !== 0 || exit.signal !== null) {
          return [{ type: 'error', error: classifyError('gemini', exit) }];
        }
        return [{ type: 'done', reason: 'complete' }];
      },
    };
  },

  modelsCall: {
    args: ['--list-models', '--skip-trust'],
    parse(stdout: string): C.ModelInfo[] {
      const clean = stdout.replace(ANSI_RE, '');
      const models: C.ModelInfo[] = [];
      let current: C.ModelInfo | null = null;

      for (const rawLine of clean.split(/\r?\n/)) {
        if (!rawLine.trim()) continue;

        const headerMatch = MODEL_HEADER_RE.exec(rawLine);
        if (headerMatch) {
          current = {
            id: headerMatch[1]!.trim(),
            label: headerMatch[2]!.trim(),
          };
          models.push(current);
          continue;
        }

        if (!current) continue;

        const descMatch = DESC_RE.exec(rawLine);
        if (descMatch) {
          current.description = descMatch[1]!.trim();
          continue;
        }

        const ctxMatch = CONTEXT_RE.exec(rawLine);
        if (ctxMatch) {
          const tokens = Number(ctxMatch[1]!.replace(/,/g, ''));
          if (Number.isFinite(tokens) && tokens > 0) {
            current.contextTokens = tokens;
          }
        }
      }

      return models;
    },
  },

  probeCall: {
    args: ['--list-models', '--skip-trust'],
    parse(stdout: string, exit: C.ExitInfo): C.ProbeResult {
      if (exit.code === 0) {
        return { ok: true, account: 'Installed' };
      }
      return {
        ok: false,
        error: classifyError('gemini', exit, `${stdout}\n${exit.stderr}`),
      };
    },
  },
};

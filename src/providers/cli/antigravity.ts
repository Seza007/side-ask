import type * as C from '../../contracts';
import { classifyError } from '../../core/errors';

const ANSI_RE = /\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;

const UNSAFE_MODE_ERROR: C.SideAskError = {
  code: 'unsafe-mode',
  message: 'Antigravity did not report strict toolPermission mode; aborted for safety.',
  fix: { label: 'Open settings', action: 'open-settings' },
};

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function extractUsage(raw: unknown): C.Usage | undefined {
  if (!isRecord(raw)) return undefined;
  const inputTokens = typeof raw.input_tokens === 'number' ? raw.input_tokens : undefined;
  const outputTokens = typeof raw.output_tokens === 'number' ? raw.output_tokens : undefined;
  const cachedTokens = typeof raw.cache_read_tokens === 'number' ? raw.cache_read_tokens : undefined;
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

function parseTabModels(stdout: string): C.ModelInfo[] {
  const clean = stdout.replace(ANSI_RE, '');
  const out: C.ModelInfo[] = [];
  for (const rawLine of clean.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const parts = line.split('\t');
    const id = parts[0]?.trim() ?? '';
    if (!id || !/^[a-z0-9][a-z0-9._:/-]*$/i.test(id)) continue;
    const label = parts[1]?.trim() || id;
    out.push({ id, label });
  }
  return out;
}

export const antigravityAdapter: C.CliAdapter = {
  kind: 'antigravity',
  streams: 'token',
  canSearch: true,                      // it always can: no setting takes the search away, and strict mode allows it
  binaryNames: ['agy'],
  systemVia: 'prompt',

  chat(req: C.ChatRequest, sub: C.Subscription, _dirs: C.WorkDirs): C.CliInvocation {
    const args: string[] = [
      '--no-server',
      '--input-format', 'stream-json',
      '--output-format', 'stream-json',
      '--mode', 'plan',
      '--sandbox',
      '--settings', '{"toolPermission":"strict"}',
      '--disable-slash-commands',
      '--model', req.modelId,
      ...sub.extraArgs,
    ];
    const stdin =
      JSON.stringify({
        event: 'user',
        message: { role: 'user', content: req.flatPromptWithSystem },
      }) + '\n';
    return { args, stdin };
  },

  parser(): C.StreamParser {
    let strictVerified = false;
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

        const event = parsed.event;

        if (event === 'init') {
          const mode = isRecord(parsed.init) ? parsed.init.permission_mode : undefined;
          if (mode === 'strict') {
            strictVerified = true;
            return [];
          }
          terminalEmitted = true;
          return [{ type: 'error', error: { ...UNSAFE_MODE_ERROR } }];
        }

        if (event !== 'init' && event !== 'error' && !strictVerified) {
          terminalEmitted = true;
          // A model it does not know ends the run before any mode is reported. Nothing ran, so say that instead.
          const refused = event === 'result' && isRecord(parsed.result) && !parsed.result.response ? parsed.result.error : undefined;
          if (typeof refused === 'string') {
            const error = classifyError('antigravity', { code: null, signal: null, stderr: refused }, refused);
            if (error.code === 'model-unavailable') return [{ type: 'error', error }];
          }
          return [{ type: 'error', error: { ...UNSAFE_MODE_ERROR } }];
        }

        if (event === 'step_update') {
          if (!strictVerified) {
            terminalEmitted = true;
            return [{ type: 'error', error: { ...UNSAFE_MODE_ERROR } }];
          }

          const su = isRecord(parsed.step_update) ? parsed.step_update : undefined;
          if (!su) return [];

          const out: C.StreamEvent[] = [];
          if (typeof su.thinking_delta === 'string' && su.thinking_delta.length > 0) {
            out.push({ type: 'reasoning', delta: su.thinking_delta });
          }
          if (typeof su.text_delta === 'string' && su.text_delta.length > 0) {
            emittedText += su.text_delta;
            out.push({ type: 'text', delta: su.text_delta });
          }
          const usage = extractUsage(su.usage);
          if (usage) {
            out.push({ type: 'usage', usage });
          }
          return out;
        }

        if (event === 'result') {
          if (!strictVerified) {
            terminalEmitted = true;
            return [{ type: 'error', error: { ...UNSAFE_MODE_ERROR } }];
          }

          const res = isRecord(parsed.result) ? parsed.result : undefined;
          const out: C.StreamEvent[] = [];
          const usage = extractUsage(res?.usage);
          if (usage) {
            out.push({ type: 'usage', usage });
          }

          if (res?.status !== 'SUCCESS') {
            const msg =
              typeof res?.error === 'string' && res.error.length > 0
                ? res.error
                : typeof res?.message === 'string' && res.message.length > 0
                  ? res.message
                  : `Antigravity failed with status ${String(res?.status ?? 'unknown')}`;
            terminalEmitted = true;
            out.push({
              type: 'error',
              error: classifyError('antigravity', { code: null, signal: null, stderr: msg }, msg),
            });
            return out;
          }

          if (typeof res.response === 'string' && res.response.length > 0) {
            const suffix = reconcileSnapshot(emittedText, res.response);
            if (suffix) {
              emittedText += suffix;
              out.push({ type: 'text', delta: suffix });
            }
          }

          terminalEmitted = true;
          out.push({ type: 'done', reason: 'complete' });
          return out;
        }

        if (event === 'error') {
          const errObj = isRecord(parsed.error) ? parsed.error : undefined;
          const msg =
            typeof errObj?.message === 'string' && errObj.message.length > 0
              ? errObj.message
              : typeof parsed.message === 'string' && parsed.message.length > 0
                ? parsed.message
                : JSON.stringify(parsed);
          terminalEmitted = true;
          return [
            {
              type: 'error',
              error: classifyError('antigravity', { code: null, signal: null, stderr: msg }, msg),
            },
          ];
        }

        return [];
      },

      end(exit: C.ExitInfo): C.StreamEvent[] {
        if (terminalEmitted) return [];
        terminalEmitted = true;
        if (exit.code !== 0 || exit.signal !== null) {
          return [{ type: 'error', error: classifyError('antigravity', exit) }];
        }
        if (!strictVerified) {
          return [{ type: 'error', error: { ...UNSAFE_MODE_ERROR } }];
        }
        return [{ type: 'done', reason: 'complete' }];
      },
    };
  },

  modelsCall: {
    args: ['--no-server', 'models'],
    parse: parseTabModels,
  },

  probeCall: {
    args: ['--no-server', 'models'],
    parse(stdout: string, exit: C.ExitInfo): C.ProbeResult {
      if (exit.code === 0) {
        const models = parseTabModels(stdout);
        if (models.length > 0 || stdout.trim().length > 0) {
          return { ok: true };
        }
        return {
          ok: false,
          error: classifyError('antigravity', exit, 'Antigravity returned no models.'),
        };
      }
      return {
        ok: false,
        error: classifyError('antigravity', exit, `${stdout}\n${exit.stderr}`),
      };
    },
  },
};

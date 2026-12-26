import { EFFORTS } from '../../contracts';
import type * as C from '../../contracts';
import { classifyError } from '../../core/errors';
import { anthropicContent } from '../images';

const CLAUDE_STATIC_MODELS: C.ModelInfo[] = [
  { id: 'opus', label: 'Opus', efforts: [...EFFORTS] },
  { id: 'sonnet', label: 'Sonnet', efforts: [...EFFORTS] },
  { id: 'haiku', label: 'Haiku', efforts: [...EFFORTS] },
  { id: 'fable', label: 'Fable', efforts: [...EFFORTS] },
];

function supportsEffort(modelId: string, effort: C.Effort, sub: C.Subscription): boolean {
  const candidates = [...sub.manualModels, ...sub.models, ...CLAUDE_STATIC_MODELS];
  const found = candidates.find((m) => m.id === modelId);
  if (found && found.efforts !== undefined) {
    return found.efforts.includes(effort);
  }
  return true;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function extractUsage(raw: unknown): C.Usage | undefined {
  if (!isRecord(raw)) return undefined;
  const inputTokens = typeof raw.input_tokens === 'number' ? raw.input_tokens : undefined;
  const outputTokens = typeof raw.output_tokens === 'number' ? raw.output_tokens : undefined;
  const cachedTokens =
    typeof raw.cache_read_input_tokens === 'number' ? raw.cache_read_input_tokens : undefined;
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

export const claudeAdapter: C.CliAdapter = {
  kind: 'claude',
  takesImages: true,
  canSearch: true,
  streams: 'token',
  binaryNames: ['claude'],
  systemVia: 'argv',
  staticModels: CLAUDE_STATIC_MODELS,

  chat(req: C.ChatRequest, sub: C.Subscription, _dirs: C.WorkDirs): C.CliInvocation {
    const args: string[] = [
      '-p',
      '--output-format', 'stream-json',
      '--verbose',
      '--include-partial-messages',
      ...(req.search ? ['--tools', 'WebSearch', '--allowedTools', 'WebSearch'] : ['--tools', '']),
      '--no-chrome',                    // its tools for the browser do not count as tools for the line above
      '--no-session-persistence',
    ];
    if (!sub.loadUserConfig) {
      args.push('--safe-mode', '--strict-mcp-config');
    }
    args.push('--disable-slash-commands', '--model', req.modelId, '--system-prompt', req.system);
    if (req.effort && supportsEffort(req.modelId, req.effort, sub)) {
      args.push('--effort', req.effort);
    }
    if (sub.extraArgs.length > 0) {
      args.push(...sub.extraArgs);
    }
    if (!req.images) return { args, stdin: req.flatPrompt };
    args.push('--input-format', 'stream-json');
    const message = { role: 'user', content: anthropicContent(req.images, req.flatPrompt) };
    return { args, stdin: JSON.stringify({ type: 'user', message }) + '\n' };
  },

  parser(): C.StreamParser {
    let emittedText = '';
    let assistantFallbackText = '';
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

        if (type === 'stream_event' && isRecord(parsed.event)) {
          const ev = parsed.event;
          if (ev.type === 'content_block_delta' && isRecord(ev.delta)) {
            const delta = ev.delta;
            if (delta.type === 'text_delta' && typeof delta.text === 'string' && delta.text.length > 0) {
              emittedText += delta.text;
              return [{ type: 'text', delta: delta.text }];
            }
            if (
              delta.type === 'thinking_delta' &&
              typeof delta.thinking === 'string' &&
              delta.thinking.length > 0
            ) {
              return [{ type: 'reasoning', delta: delta.thinking }];
            }
          }
          return [];
        }

        if (type === 'system' && parsed.subtype === 'status' && typeof parsed.status === 'string') {
          return [{ type: 'status', kind: 'working', message: parsed.status }];
        }

        if (type === 'assistant' && isRecord(parsed.message) && Array.isArray(parsed.message.content)) {
          let collected = '';
          for (const block of parsed.message.content) {
            if (isRecord(block) && block.type === 'text' && typeof block.text === 'string') {
              collected += block.text;
            }
          }
          if (collected) {
            assistantFallbackText = collected;
          }
          return [];
        }

        if (type === 'result') {
          const out: C.StreamEvent[] = [];
          const usage = extractUsage(parsed.usage);
          if (usage) {
            out.push({ type: 'usage', usage });
          }

          const subtype = typeof parsed.subtype === 'string' ? parsed.subtype : '';
          const isError = parsed.is_error === true || subtype.startsWith('error');
          if (isError) {
            const errMsg =
              typeof parsed.result === 'string' && parsed.result.length > 0
                ? parsed.result
                : Array.isArray(parsed.errors) && parsed.errors.length > 0
                  ? parsed.errors.map((e) => String(e)).join('; ')
                  : 'Claude returned an error.';
            terminalEmitted = true;
            out.push({
              type: 'error',
              error: classifyError('claude', { code: null, signal: null, stderr: errMsg }, errMsg),
            });
            return out;
          }

          const snapshot =
            typeof parsed.result === 'string' && parsed.result.length > 0
              ? parsed.result
              : assistantFallbackText;
          if (snapshot) {
            const suffix = reconcileSnapshot(emittedText, snapshot);
            if (suffix) {
              emittedText += suffix;
              out.push({ type: 'text', delta: suffix });
            }
          }

          const stopReason = typeof parsed.stop_reason === 'string' ? parsed.stop_reason : '';
          const reason: 'complete' | 'truncated' =
            stopReason === 'max_tokens' || subtype === 'max_tokens' ? 'truncated' : 'complete';
          terminalEmitted = true;
          out.push({ type: 'done', reason });
          return out;
        }

        return [];
      },

      end(exit: C.ExitInfo): C.StreamEvent[] {
        if (terminalEmitted) return [];
        if (exit.code !== 0 || exit.signal !== null) {
          terminalEmitted = true;
          return [{ type: 'error', error: classifyError('claude', exit) }];
        }
        const out: C.StreamEvent[] = [];
        if (!emittedText && assistantFallbackText) {
          emittedText = assistantFallbackText;
          out.push({ type: 'text', delta: assistantFallbackText });
        }
        terminalEmitted = true;
        out.push({ type: 'done', reason: 'complete' });
        return out;
      },
    };
  },

  probeCall: {
    args: ['auth', 'status'],
    parse(stdout: string, exit: C.ExitInfo): C.ProbeResult {
      const trimmed = stdout.trim();
      if (trimmed) {
        try {
          const parsed = JSON.parse(trimmed) as unknown;
          if (isRecord(parsed) && typeof parsed.loggedIn === 'boolean') {
            if (parsed.loggedIn) {
              const account =
                typeof parsed.email === 'string' && parsed.email.length > 0
                  ? parsed.email
                  : typeof parsed.orgName === 'string' && parsed.orgName.length > 0
                    ? parsed.orgName
                    : typeof parsed.authMethod === 'string' && parsed.authMethod.length > 0
                      ? parsed.authMethod
                      : undefined;
              return {
                ok: true,
                ...(account ? { account } : {}),
              };
            }
            return {
              ok: false,
              error: classifyError(
                'claude',
                exit,
                trimmed || 'Claude CLI is not logged in (loggedIn: false).',
              ),
            };
          }
        } catch {
          // Fall back to exit code when stdout is not JSON.
        }
      }

      if (exit.code === 0) {
        return { ok: true };
      }

      return {
        ok: false,
        error: classifyError('claude', exit, trimmed || exit.stderr),
      };
    },
  },
};

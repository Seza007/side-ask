import { EFFORTS } from '../../contracts';
import type * as C from '../../contracts';
import { classifyError } from '../../core/errors';
import { writeImages } from '../images';
import { tomlString } from './toml';

const MODELS_MAX_BYTES = 4 * 1024 * 1024;

/**
 * What gives the model a tool. The read-only sandbox stops writing, but not reading files of the user, and
 * the apps are those of the account. An answer needs none of them.
 */
const TOOL_FEATURES = [
  'shell_tool', 'unified_exec', 'view_image', 'browser_use', 'browser_use_external', 'computer_use', 'in_app_browser',
  'image_generation', 'tool_suggest', 'apps', 'plugins', 'multi_agent', 'goals',
];

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isEffort(v: unknown): v is C.Effort {
  return typeof v === 'string' && (EFFORTS as readonly string[]).includes(v);
}

function extractUsage(raw: unknown): C.Usage | undefined {
  if (!isRecord(raw)) return undefined;
  const inputTokens = typeof raw.input_tokens === 'number' ? raw.input_tokens : undefined;
  const outputTokens = typeof raw.output_tokens === 'number' ? raw.output_tokens : undefined;
  const cachedTokens =
    typeof raw.cached_input_tokens === 'number' ? raw.cached_input_tokens : undefined;
  if (inputTokens === undefined && outputTokens === undefined && cachedTokens === undefined) {
    return undefined;
  }
  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(cachedTokens !== undefined ? { cachedTokens } : {}),
  };
}

export const codexAdapter: C.CliAdapter = {
  kind: 'codex',
  takesImages: true,
  canSearch: true,
  streams: 'block',
  binaryNames: ['codex'],
  systemVia: 'argv',

  chat(req: C.ChatRequest, sub: C.Subscription, dirs: C.WorkDirs, features: readonly string[] = []): C.CliInvocation {
    const profileName = sub.profileName?.trim();
    const args: string[] = [
      'exec',
      '--json',
      '--ephemeral',
      '--skip-git-repo-check',
      '-s', 'read-only',
      '-C', dirs.cwd,
    ];

    if (!sub.loadUserConfig && !profileName) {
      args.push('--ignore-user-config');
    }
    if (!sub.loadUserConfig) {
      args.push('--ignore-rules');
    }
    for (const feature of TOOL_FEATURES) if (features.includes(feature)) args.push('--disable', feature);
    args.push('-c', `web_search="${req.search ? 'live' : 'disabled'}"`);

    args.push('-c', `developer_instructions=${tomlString(req.system)}`);

    if (req.effort) {
      args.push('-c', `model_reasoning_effort=${tomlString(req.effort)}`);
    }
    if (profileName) {
      args.push('-p', profileName);
    }
    if (sub.extraArgs.length > 0) {
      args.push(...sub.extraArgs);
    }

    // Every -i takes all that follows up to the next flag, so -m has to come after them.
    for (const { path } of writeImages(req.images, dirs)) args.push('-i', path);
    args.push('-m', req.modelId, '-');
    return { args, stdin: req.flatPrompt };
  },

  featuresCall: {
    args: ['features', 'list'],
    parse: (stdout) => stdout.split('\n').flatMap((line) => /^([a-z][\w.]*)\s+\S/.exec(line)?.[1] ?? []),
  },

  parser(): C.StreamParser {
    let sawAgentMessage = false;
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

        if (type === 'item.completed' && isRecord(parsed.item)) {
          const item = parsed.item;
          const itemType = item.type;
          if (itemType === 'agent_message') {
            const text = typeof item.text === 'string' ? item.text : '';
            if (text.length === 0) return [];
            const delta = sawAgentMessage ? `\n\n${text}` : text;
            sawAgentMessage = true;
            return [{ type: 'text', delta }];
          }
          if (itemType === 'reasoning') {
            const text = typeof item.text === 'string' ? item.text : '';
            return text.length > 0 ? [{ type: 'reasoning', delta: text }] : [];
          }
          if (typeof itemType === 'string' && itemType.length > 0) {
            return [{ type: 'status', kind: 'tool', message: itemType }];
          }
          return [];
        }

        if (type === 'turn.completed') {
          const out: C.StreamEvent[] = [];
          const usage = extractUsage(parsed.usage);
          if (usage) {
            out.push({ type: 'usage', usage });
          }
          terminalEmitted = true;
          out.push({ type: 'done', reason: 'complete' });
          return out;
        }

        if (type === 'turn.failed' || type === 'error') {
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
              error: classifyError('codex', { code: null, signal: null, stderr: msg }, msg),
            },
          ];
        }

        return [];
      },

      end(exit: C.ExitInfo): C.StreamEvent[] {
        if (terminalEmitted) return [];
        terminalEmitted = true;
        if (exit.code !== 0 || exit.signal !== null) {
          return [{ type: 'error', error: classifyError('codex', exit) }];
        }
        return [{ type: 'done', reason: 'complete' }];
      },
    };
  },

  modelsCall: {
    args: ['debug', 'models'],
    maxBytes: MODELS_MAX_BYTES,
    parse(stdout: string): C.ModelInfo[] {
      const trimmed = stdout.trim();
      if (!trimmed) return [];

      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        return [];
      }

      const rawList = Array.isArray(parsed)
        ? parsed
        : isRecord(parsed) && Array.isArray(parsed.models)
          ? parsed.models
          : [];

      const out: C.ModelInfo[] = [];
      for (const item of rawList) {
        if (!isRecord(item)) continue;
        if (item.visibility !== 'list') continue;

        const id =
          typeof item.slug === 'string' && item.slug.trim().length > 0
            ? item.slug.trim()
            : typeof item.id === 'string' && item.id.trim().length > 0
              ? item.id.trim()
              : '';
        if (!id) continue;

        const label =
          typeof item.display_name === 'string' && item.display_name.trim().length > 0
            ? item.display_name.trim()
            : id;

        const model: C.ModelInfo = { id, label };
        if (typeof item.description === 'string' && item.description.length > 0) {
          model.description = item.description;
        }
        if (typeof item.context_window === 'number' && item.context_window > 0) {
          model.contextTokens = Math.floor(item.context_window);
        }

        if (Array.isArray(item.supported_reasoning_levels)) {
          const efforts: C.Effort[] = [];
          for (const level of item.supported_reasoning_levels) {
            const effortVal = isRecord(level) ? level.effort : level;
            if (isEffort(effortVal) && !efforts.includes(effortVal)) {
              efforts.push(effortVal);
            }
          }
          if (efforts.length > 0) {
            model.efforts = efforts;
          }
        }

        if (isEffort(item.default_reasoning_level)) {
          if (!model.efforts || model.efforts.includes(item.default_reasoning_level)) {
            model.defaultEffort = item.default_reasoning_level;
          }
        }

        out.push(model);
      }

      return out;
    },
  },

  probeCall: {
    args: ['login', 'status'],
    parse(stdout: string, exit: C.ExitInfo): C.ProbeResult {
      const combined = `${stdout}\n${exit.stderr}`.trim();
      if (exit.code === 0) {
        if (/not\s+(?:logged|signed)\s+in|logged\s+out/i.test(combined)) {
          return {
            ok: false,
            error: classifyError('codex', exit, combined),
          };
        }
        const firstLine = stdout
          .split(/\r?\n/)
          .map((l) => l.trim())
          .find(Boolean);
        return {
          ok: true,
          ...(firstLine ? { account: firstLine } : {}),
        };
      }
      return {
        ok: false,
        error: classifyError('codex', exit, combined),
      };
    },
  },
};

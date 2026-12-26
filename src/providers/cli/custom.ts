import { chmodSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type * as C from '../../contracts';
import { classifyError } from '../../core/errors';

const ANSI_RE = /\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;

function getDotPath(obj: unknown, dotPath?: string): unknown {
  if (!dotPath) return undefined;
  let cur: unknown = obj;
  for (const key of dotPath.split('.')) {
    if (cur === null || cur === undefined || typeof cur !== 'object') {
      return undefined;
    }
    cur = (cur as Record<string, unknown>)[key];
  }
  return cur;
}

function reconcileSnapshot(emitted: string, snapshot: string): string {
  if (!snapshot) return '';
  if (!emitted) return snapshot;
  if (snapshot.length > emitted.length && snapshot.startsWith(emitted)) {
    return snapshot.slice(emitted.length);
  }
  return '';
}

function extractStringOrMessage(val: unknown): string | null {
  if (typeof val === 'string' && val.length > 0) return val;
  if (typeof val === 'object' && val !== null && !Array.isArray(val)) {
    const msg = (val as Record<string, unknown>).message;
    if (typeof msg === 'string' && msg.length > 0) return msg;
  }
  return null;
}

/**
 * Builds a `CliAdapter` from user-supplied `CustomCliConfig` using safe array-only
 * token substitution (`{{model}}`, `{{effort}}`, `{{system}}`, `{{promptFile}}`).
 */
export function customAdapter(config: C.CustomCliConfig): C.CliAdapter {
  const systemVia: 'argv' | 'prompt' = config.args.some((arg) => arg.includes('{{system}}'))
    ? 'argv'
    : 'prompt';

  const adapter: C.CliAdapter = {
    kind: 'custom-cli',
    streams: config.output === 'ndjson' ? 'token' : 'block',
    binaryNames: [],
    systemVia,

    chat(req: C.ChatRequest, sub: C.Subscription, dirs: C.WorkDirs): C.CliInvocation {
      const promptText = systemVia === 'argv' ? req.flatPrompt : req.flatPromptWithSystem;
      let promptFile = '';
      let stdin = promptText;

      if (config.promptVia === 'file') {
        promptFile = path.join(dirs.scratch, 'prompt.txt');
        writeFileSync(promptFile, promptText, { encoding: 'utf8', mode: 0o600 });
        try {
          chmodSync(promptFile, 0o600);
        } catch {
          // Best-effort permission hardening.
        }
        stdin = '';
      }

      const tokens: Record<string, string> = {
        model: req.modelId,
        effort: req.effort ?? '',
        system: req.system,
        promptFile,
      };
      const args = config.args.map((arg) =>
        arg.replace(/\{\{(model|effort|system|promptFile)\}\}/g, (_, k: string) => tokens[k] ?? ''),
      );
      if (sub.extraArgs.length > 0) {
        args.push(...sub.extraArgs);
      }

      return { args, stdin };
    },

    parser(): C.StreamParser {
      let emittedText = '';
      let firstTextLine = true;
      let terminalEmitted = false;

      if (config.output === 'text') {
        return {
          line(raw: string): C.StreamEvent[] {
            if (terminalEmitted) return [];
            const delta = firstTextLine ? raw : `\n${raw}`;
            firstTextLine = false;
            return delta.length > 0 ? [{ type: 'text', delta }] : [];
          },

          end(exit: C.ExitInfo): C.StreamEvent[] {
            if (terminalEmitted) return [];
            terminalEmitted = true;
            if (exit.code !== 0 || exit.signal !== null) {
              return [{ type: 'error', error: classifyError('custom-cli', exit) }];
            }
            return [{ type: 'done', reason: 'complete' }];
          },
        };
      }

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
          if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
            return [];
          }

          if (config.errorPath) {
            const errVal = getDotPath(parsed, config.errorPath);
            const errMsg = extractStringOrMessage(errVal);
            if (errMsg) {
              terminalEmitted = true;
              return [
                {
                  type: 'error',
                  error: classifyError('custom-cli', { code: null, signal: null, stderr: errMsg }, errMsg),
                },
              ];
            }
          }

          const out: C.StreamEvent[] = [];

          if (config.reasoningPath) {
            const reasoningVal = getDotPath(parsed, config.reasoningPath);
            if (typeof reasoningVal === 'string' && reasoningVal.length > 0) {
              out.push({ type: 'reasoning', delta: reasoningVal });
            }
          }

          const textPath = config.textPath ?? 'text';
          const textVal = getDotPath(parsed, textPath);
          if (typeof textVal === 'string' && textVal.length > 0) {
            if (config.textMode === 'snapshot') {
              const suffix = reconcileSnapshot(emittedText, textVal);
              if (suffix) {
                emittedText += suffix;
                out.push({ type: 'text', delta: suffix });
              }
            } else {
              emittedText += textVal;
              out.push({ type: 'text', delta: textVal });
            }
          }

          return out;
        },

        end(exit: C.ExitInfo): C.StreamEvent[] {
          if (terminalEmitted) return [];
          terminalEmitted = true;
          if (exit.code !== 0 || exit.signal !== null) {
            return [{ type: 'error', error: classifyError('custom-cli', exit) }];
          }
          return [{ type: 'done', reason: 'complete' }];
        },
      };
    },

    probeCall: {
      args: ['--version'],
      parse(stdout: string, exit: C.ExitInfo): C.ProbeResult {
        if (exit.code === 0) {
          const firstLine = stdout
            .replace(ANSI_RE, '')
            .split(/\r?\n/)
            .map((l) => l.trim())
            .find(Boolean);
          return {
            ok: true,
            ...(firstLine ? { version: firstLine.slice(0, 80) } : {}),
          };
        }
        return {
          ok: false,
          error: classifyError('custom-cli', exit, `${stdout}\n${exit.stderr}`),
        };
      },
    },
  };

  if (config.modelsArgs && config.modelsArgs.length > 0) {
    adapter.modelsCall = {
      args: [...config.modelsArgs],
      parse(stdout: string): C.ModelInfo[] {
        const clean = stdout.replace(ANSI_RE, '');
        const models: C.ModelInfo[] = [];
        for (const rawLine of clean.split(/\r?\n/)) {
          const line = rawLine.trim();
          if (!line) continue;
          const parts = line.split('\t');
          const id = parts[0]?.trim() ?? '';
          if (!id) continue;
          const label = parts[1]?.trim() || id;
          models.push({ id, label });
        }
        return models;
      },
    };
  }

  return adapter;
}

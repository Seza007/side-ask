import { readFile, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type * as C from '../../contracts';
import { classifyError } from '../../core/errors';
import { writeImages } from '../images';

const ANSI_RE = /\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function extractUsage(tokens: unknown): C.Usage | undefined {
  if (!isRecord(tokens)) return undefined;
  const inputTokens = typeof tokens.input === 'number' ? tokens.input : undefined;
  const outputTokens = typeof tokens.output === 'number' ? tokens.output : undefined;
  const cacheObj = isRecord(tokens.cache) ? tokens.cache : undefined;
  const cachedTokens = typeof cacheObj?.read === 'number' ? cacheObj.read : undefined;
  if (inputTokens === undefined && outputTokens === undefined && cachedTokens === undefined) {
    return undefined;
  }
  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(cachedTokens !== undefined ? { cachedTokens } : {}),
  };
}

/** It is large, and is asked about many models in a row. */
let modelList: { file: string; changed: number; data: unknown } | null = null;

async function readModelList(file: string): Promise<unknown> {
  const { mtimeMs: changed } = await stat(file);
  if (modelList?.file !== file || modelList.changed !== changed) {
    modelList = { file, changed, data: JSON.parse(await readFile(file, 'utf8')) as unknown };
  }
  return modelList.data;
}

/**
 * OpenCode has no switch for a run without tools. This agent may do nothing, so the model is not even told about
 * the shell, the files, the web or the user's MCP servers. The settings come on top of the user's own.
 */
const AGENT = 'side-ask';
const WITHOUT_TOOLS = JSON.stringify({
  agents: { [AGENT]: { description: 'Answers from the text it is given', mode: 'primary', permissions: [{ action: '*', resource: '*', effect: 'deny' }] } },
});

export const opencodeAdapter: C.CliAdapter = {
  kind: 'opencode',
  takesImages: true,

  /** OpenCode keeps a list of what models can do. It takes a picture for the others too, but only tells them that there was one. */
  async canSee(modelId: string, env: NodeJS.ProcessEnv): Promise<boolean | null> {
    const cache = env.XDG_CACHE_HOME || path.join(env.HOME || os.homedir(), '.cache');
    const list = await readModelList(path.join(cache, 'opencode', 'models.json'));
    const [, providerId = '', id = ''] = /^([^/]+)\/([^#]+)/.exec(modelId) ?? [];
    const step = (from: unknown, key: string): unknown => (isRecord(from) ? from[key] : undefined);
    const input = ['models', id, 'modalities', 'input'].reduce(step, step(list, providerId));
    return Array.isArray(input) ? input.includes('image') : null;
  },

  streams: 'block',
  binaryNames: ['opencode'],
  systemVia: 'prompt',

  chat(req: C.ChatRequest, sub: C.Subscription, dirs: C.WorkDirs): C.CliInvocation {
    const args: string[] = [
      'run',
      '--format', 'json',
      '--standalone',
      '--archived',
      '--thinking',
      '--title', 'Side-Ask',     // otherwise a second request thinks of a title
      '--agent', AGENT,
      '-m', req.modelId,
      ...sub.extraArgs,
      ...writeImages(req.images, dirs).flatMap(({ path }) => ['-f', path]),
    ];
    return { args, stdin: req.flatPromptWithSystem, env: { OPENCODE_CONFIG_CONTENT: WITHOUT_TOOLS } };
  },

  parser(): C.StreamParser {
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
        const part = isRecord(parsed.part) ? parsed.part : undefined;

        if (type === 'text' && part && typeof part.text === 'string' && part.text.length > 0) {
          return [{ type: 'text', delta: part.text }];
        }

        if (type === 'reasoning' && part && typeof part.text === 'string' && part.text.length > 0) {
          return [{ type: 'reasoning', delta: part.text }];
        }

        if (type === 'step_finish' && part) {
          const usage = extractUsage(part.tokens);
          return usage ? [{ type: 'usage', usage }] : [];
        }

        if (type === 'retry') {
          const msg =
            typeof parsed.message === 'string' && parsed.message.length > 0
              ? parsed.message
              : 'Retrying request...';
          return [{ type: 'status', kind: 'retry', message: msg }];
        }

        if (type === 'error') {
          const errObj = isRecord(parsed.error) ? parsed.error : undefined;
          const dataObj = errObj && isRecord(errObj.data) ? errObj.data : undefined;
          const msg =
            typeof errObj?.message === 'string' && errObj.message.length > 0
              ? errObj.message
              : typeof dataObj?.message === 'string' && dataObj.message.length > 0
                ? dataObj.message
                : typeof parsed.message === 'string' && parsed.message.length > 0
                  ? parsed.message
                  : JSON.stringify(parsed);
          terminalEmitted = true;
          return [
            {
              type: 'error',
              error: classifyError('opencode', { code: null, signal: null, stderr: msg }, msg),
            },
          ];
        }

        return [];
      },

      end(exit: C.ExitInfo): C.StreamEvent[] {
        if (terminalEmitted) return [];
        terminalEmitted = true;
        if (exit.code !== 0 || exit.signal !== null) {
          return [{ type: 'error', error: classifyError('opencode', exit) }];
        }
        return [{ type: 'done', reason: 'complete' }];
      },
    };
  },

  modelsCall: {
    args: ['models', '--standalone'],
    parse(stdout: string): C.ModelInfo[] {
      const clean = stdout.replace(ANSI_RE, '');
      const models: C.ModelInfo[] = [];
      for (const rawLine of clean.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || /\s/.test(line) || line.startsWith('#')) continue;
        models.push({ id: line, label: line });
      }
      return models;
    },
  },

  probeCall: {
    args: ['models', '--standalone'],
    parse(stdout: string, exit: C.ExitInfo): C.ProbeResult {
      if (exit.code === 0) {
        return { ok: true };
      }
      return {
        ok: false,
        error: classifyError('opencode', exit, `${stdout}\n${exit.stderr}`),
      };
    },
  },
};

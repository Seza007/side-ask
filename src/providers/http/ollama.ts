import type * as C from '../../contracts';
import { classifyError } from '../../core/errors';
import { createLineSplitter } from '../../core/lines';
import {
  HttpClientError,
  classifyHttpError,
  classifyJsonError,
  classifyNodeNetworkError,
  collectSecrets,
  extractJsonErrorMessage,
  httpRequest,
  httpStream,
  resolveApiKey,
} from './client';

const DEFAULT_OLLAMA_URL = 'http://127.0.0.1:11434';

interface ShownModel { contextLength?: number; canSee: boolean }

// Cache what /api/show says per normalized baseUrl + modelId so it is not queried every turn.
const shownModels = new Map<string, ShownModel>();

function normalizeOllamaBaseUrl(raw?: string): string {
  const trimmed = raw?.trim();
  const base = trimmed && trimmed.length > 0 ? trimmed : DEFAULT_OLLAMA_URL;
  return base.replace(/\/+$/, '');
}

function authHeaders(apiKey: string | null): Record<string, string> {
  return apiKey ? { authorization: `Bearer ${apiKey}` } : {};
}

function extractContextLength(data: unknown): number | undefined {
  if (!data || typeof data !== 'object') return undefined;
  const modelInfo = (data as { model_info?: unknown }).model_info;
  if (!modelInfo || typeof modelInfo !== 'object') return undefined;
  for (const [key, value] of Object.entries(modelInfo as Record<string, unknown>)) {
    if (key.endsWith('.context_length') && typeof value === 'number' && Number.isFinite(value) && value > 0) {
      return Math.floor(value);
    }
  }
  return undefined;
}

/** Old servers do not list capabilities. The model may try then. */
function hasVision(data: unknown): boolean {
  const capabilities = data && typeof data === 'object' ? (data as { capabilities?: unknown }).capabilities : undefined;
  return !Array.isArray(capabilities) || capabilities.includes('vision');
}

async function showModel(
  baseUrl: string,
  modelId: string,
  ctx: C.ProviderContext,
  secrets: readonly string[],
  apiKey: string | null,
): Promise<ShownModel | undefined> {
  const cacheKey = `${baseUrl}\u0000${modelId}`;
  const cached = shownModels.get(cacheKey);
  if (cached) return cached;

  try {
    const res = await httpRequest({
      kind: 'ollama',
      url: `${baseUrl}/api/show`,
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...authHeaders(apiKey),
      },
      body: JSON.stringify({ model: modelId }),
      signal: ctx.signal,
      timeoutMs: Math.min(ctx.timeouts.firstEventMs, 10_000),
      secrets,
    });
    if (res.status >= 200 && res.status < 300) {
      const parsed = JSON.parse(res.body) as unknown;
      const contextLength = extractContextLength(parsed);
      const shown: ShownModel = { canSee: hasVision(parsed), ...(contextLength !== undefined && { contextLength }) };
      shownModels.set(cacheKey, shown);
      return shown;
    }
  } catch {
    // Fail softly if /api/show errors so chat still works.
  }
  return undefined;
}

function formatModelDescription(details: unknown): string | undefined {
  if (!details || typeof details !== 'object') return undefined;
  const d = details as {
    family?: unknown;
    parameter_size?: unknown;
    quantization_level?: unknown;
  };
  const parts: string[] = [];
  if (typeof d.family === 'string' && d.family.trim()) parts.push(d.family.trim());
  if (typeof d.parameter_size === 'string' && d.parameter_size.trim()) parts.push(d.parameter_size.trim());
  if (typeof d.quantization_level === 'string' && d.quantization_level.trim()) {
    parts.push(d.quantization_level.trim());
  }
  return parts.length > 0 ? parts.join(' · ') : undefined;
}

export const ollamaProvider: C.SubscriptionProvider = {
  kind: 'ollama',
  takesImages: true,
  streams: 'token',

  async canSee(modelId: string, ctx: C.ProviderContext): Promise<boolean> {
    const shown = await showModel(normalizeOllamaBaseUrl(ctx.subscription.baseUrl), modelId, ctx, collectSecrets(ctx), resolveApiKey(ctx));
    return shown?.canSee ?? true;
  },

  async *send(req: C.ChatRequest, ctx: C.ProviderContext): AsyncIterable<C.StreamEvent> {
    if (ctx.signal.aborted) {
      yield { type: 'done', reason: 'cancelled' };
      return;
    }

    const baseUrl = normalizeOllamaBaseUrl(ctx.subscription.baseUrl);
    const apiKey = resolveApiKey(ctx);
    const secrets = collectSecrets(ctx);

    const modelLimit = (await showModel(baseUrl, req.modelId, ctx, secrets, apiKey))?.contextLength;
    if (ctx.signal.aborted) {
      yield { type: 'done', reason: 'cancelled' };
      return;
    }

    const requestedCtx = Math.max(1, Math.floor(req.estimatedTokens) + 4096);
    const numCtx = modelLimit !== undefined ? Math.min(modelLimit, requestedCtx) : requestedCtx;

    const messages: Array<{ role: string; content: string; images?: string[] }> = [];
    if (req.system) {
      messages.push({ role: 'system', content: req.system });
    }
    for (const turn of req.turns) {
      messages.push({ role: turn.role, content: turn.content });
    }
    const last = messages.at(-1);
    if (last && req.images) last.images = req.images.map(({ data }) => data);

    const splitter = createLineSplitter();

    const handleLine = (rawLine: string): C.StreamEvent[] => {
      const line = rawLine.trim();
      if (!line) return [];
      let obj: Record<string, unknown>;
      try {
        const parsed = JSON.parse(line);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return [
            {
              type: 'error',
              error: classifyError('ollama', { code: null, signal: null, stderr: line }, 'Invalid JSON from Ollama'),
            },
          ];
        }
        obj = parsed as Record<string, unknown>;
      } catch {
        return [
          {
            type: 'error',
            error: classifyError('ollama', { code: null, signal: null, stderr: line }, 'Invalid JSON from Ollama'),
          },
        ];
      }

      const errMsg = extractJsonErrorMessage(obj);
      if (errMsg !== null) {
        return [
          {
            type: 'error',
            error: classifyJsonError('ollama', errMsg, secrets),
          },
        ];
      }

      const events: C.StreamEvent[] = [];
      const msg = obj.message;
      if (msg && typeof msg === 'object') {
        const m = msg as { content?: unknown; thinking?: unknown };
        if (typeof m.thinking === 'string' && m.thinking.length > 0) {
          events.push({ type: 'reasoning', delta: m.thinking });
        }
        if (typeof m.content === 'string' && m.content.length > 0) {
          events.push({ type: 'text', delta: m.content });
        }
      }

      if (obj.done === true) {
        const promptEval = typeof obj.prompt_eval_count === 'number' ? obj.prompt_eval_count : undefined;
        const evalCount = typeof obj.eval_count === 'number' ? obj.eval_count : undefined;
        if (promptEval !== undefined || evalCount !== undefined) {
          events.push({
            type: 'usage',
            usage: {
              ...(promptEval !== undefined ? { inputTokens: promptEval } : {}),
              ...(evalCount !== undefined ? { outputTokens: evalCount } : {}),
            },
          });
        }
        const reason = obj.done_reason === 'length' ? 'truncated' : 'complete';
        events.push({ type: 'done', reason });
      }

      return events;
    };

    yield* httpStream({
      kind: 'ollama',
      url: `${baseUrl}/api/chat`,
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...authHeaders(apiKey),
      },
      body: JSON.stringify({
        model: req.modelId,
        stream: true,
        messages,
        options: { num_ctx: numCtx },
      }),
      signal: ctx.signal,
      timeouts: ctx.timeouts,
      secrets,
      hasSecret: apiKey !== null,
      onChunk(chunk) {
        const out: C.StreamEvent[] = [];
        for (const line of splitter.push(chunk)) {
          out.push(...handleLine(line));
        }
        return out;
      },
      onEnd() {
        const out: C.StreamEvent[] = [];
        for (const line of splitter.flush()) {
          out.push(...handleLine(line));
        }
        return out;
      },
    });
  },

  async listModels(ctx: C.ProviderContext): Promise<C.ModelInfo[]> {
    const baseUrl = normalizeOllamaBaseUrl(ctx.subscription.baseUrl);
    const apiKey = resolveApiKey(ctx);
    const secrets = collectSecrets(ctx);

    const res = await httpRequest({
      kind: 'ollama',
      url: `${baseUrl}/api/tags`,
      method: 'GET',
      headers: authHeaders(apiKey),
      signal: ctx.signal,
      timeoutMs: ctx.timeouts.firstEventMs,
      secrets,
    });

    if (res.status < 200 || res.status >= 300) {
      throw new HttpClientError(classifyHttpError('ollama', res.status, res.body, secrets));
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(res.body);
    } catch {
      throw new HttpClientError(
        classifyError('ollama', { code: null, signal: null, stderr: res.body }, 'Invalid JSON from /api/tags'),
      );
    }

    const modelsRaw =
      parsed && typeof parsed === 'object' && Array.isArray((parsed as { models?: unknown }).models)
        ? ((parsed as { models: unknown[] }).models)
        : [];

    const out: C.ModelInfo[] = [];
    for (const item of modelsRaw) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as { name?: unknown; model?: unknown; details?: unknown };
      const id =
        typeof rec.name === 'string' && rec.name.trim()
          ? rec.name.trim()
          : typeof rec.model === 'string' && rec.model.trim()
            ? rec.model.trim()
            : '';
      if (!id) continue;
      const description = formatModelDescription(rec.details);
      out.push({
        id,
        label: id,
        ...(description ? { description } : {}),
      });
    }
    return out;
  },

  async probe(ctx: C.ProviderContext): Promise<C.ProbeResult> {
    const baseUrl = normalizeOllamaBaseUrl(ctx.subscription.baseUrl);
    const apiKey = resolveApiKey(ctx);
    const secrets = collectSecrets(ctx);

    try {
      const tagsRes = await httpRequest({
        kind: 'ollama',
        url: `${baseUrl}/api/tags`,
        method: 'GET',
        headers: authHeaders(apiKey),
        signal: ctx.signal,
        timeoutMs: ctx.timeouts.firstEventMs,
        secrets,
      });

      if (tagsRes.status < 200 || tagsRes.status >= 300) {
        return {
          ok: false,
          error: classifyHttpError('ollama', tagsRes.status, tagsRes.body, secrets),
        };
      }

      let version: string | undefined;
      try {
        const verRes = await httpRequest({
          kind: 'ollama',
          url: `${baseUrl}/api/version`,
          method: 'GET',
          headers: authHeaders(apiKey),
          signal: ctx.signal,
          timeoutMs: Math.min(ctx.timeouts.firstEventMs, 5000),
          secrets,
        });
        if (verRes.status >= 200 && verRes.status < 300) {
          const parsed = JSON.parse(verRes.body) as { version?: unknown };
          if (typeof parsed?.version === 'string' && parsed.version.trim()) {
            version = parsed.version.trim();
          }
        }
      } catch {
        // Optional version check; ignore errors.
      }

      return version ? { ok: true, version } : { ok: true };
    } catch (err) {
      if (err instanceof HttpClientError) {
        return { ok: false, error: err.sideAskError };
      }
      return { ok: false, error: classifyNodeNetworkError('ollama', err, secrets) };
    }
  },
};

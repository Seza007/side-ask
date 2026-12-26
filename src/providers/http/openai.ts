import type * as C from '../../contracts';
import { classifyError } from '../../core/errors';
import { createSseDecoder } from '../../core/lines';
import {
  HttpClientError,
  classifyHttpError,
  classifyNodeNetworkError,
  collectSecrets,
  httpRequest,
  httpStream,
  resolveApiKey,
} from './client';

const DEFAULT_OPENAI_BASE_URL = 'https://api.openai.com/v1';

function normalizeOpenAiBaseUrl(raw?: string): string {
  const trimmed = raw?.trim();
  if (!trimmed) return DEFAULT_OPENAI_BASE_URL;
  const noTrailing = trimmed.replace(/\/+$/, '');
  try {
    const parsed = new URL(noTrailing);
    if (parsed.pathname === '/' || parsed.pathname === '') {
      return `${noTrailing}/v1`;
    }
    return noTrailing;
  } catch {
    return noTrailing;
  }
}

function authHeaders(apiKey: string | null): Record<string, string> {
  return apiKey ? { authorization: `Bearer ${apiKey}` } : {};
}

export const openaiProvider: C.SubscriptionProvider = {
  kind: 'openai-http',
  takesImages: true,
  streams: 'token',

  async *send(req: C.ChatRequest, ctx: C.ProviderContext): AsyncIterable<C.StreamEvent> {
    if (ctx.signal.aborted) {
      yield { type: 'done', reason: 'cancelled' };
      return;
    }

    const baseUrl = normalizeOpenAiBaseUrl(ctx.subscription.baseUrl);
    const apiKey = resolveApiKey(ctx);
    const secrets = collectSecrets(ctx);

    const messages: Array<{ role: string; content: string | object[] }> = [];
    if (req.system) {
      messages.push({ role: 'system', content: req.system });
    }
    for (const turn of req.turns) {
      messages.push({ role: turn.role, content: turn.content });
    }
    const last = messages.at(-1);
    if (last && req.images) {
      last.content = [
        ...req.images.flatMap(({ label, mime, data }) => [
          { type: 'text', text: `${label}:` },
          { type: 'image_url', image_url: { url: `data:${mime};base64,${data}` } },
        ]),
        { type: 'text', text: last.content },
      ];
    }

    const url = `${baseUrl}/chat/completions`;
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      ...authHeaders(apiKey),
    };

    const basePayload = {
      model: req.modelId,
      stream: true,
      messages,
    };

    const decoder = createSseDecoder();
    let finishReason: string | undefined;

    const handleData = (rawData: string): C.StreamEvent[] => {
      const trimmed = rawData.trim();
      if (!trimmed) return [];
      if (trimmed === '[DONE]') {
        return [{ type: 'done', reason: finishReason === 'length' ? 'truncated' : 'complete' }];
      }

      let obj: Record<string, unknown>;
      try {
        const parsed = JSON.parse(trimmed);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return [];
        }
        obj = parsed as Record<string, unknown>;
      } catch {
        return [
          {
            type: 'error',
            error: classifyError('openai-http', { code: null, signal: null, stderr: trimmed }, 'Invalid JSON in SSE'),
          },
        ];
      }

      if (obj.error && typeof obj.error === 'object') {
        const errMsg = (obj.error as { message?: unknown }).message;
        const text = typeof errMsg === 'string' ? errMsg : JSON.stringify(obj.error);
        return [
          {
            type: 'error',
            error: classifyError('openai-http', { code: null, signal: null, stderr: text }, text),
          },
        ];
      }

      const events: C.StreamEvent[] = [];

      const choices = Array.isArray(obj.choices) ? obj.choices : [];
      const first = choices[0];
      if (first && typeof first === 'object') {
        const choice = first as {
          delta?: unknown;
          finish_reason?: unknown;
        };
        if (choice.delta && typeof choice.delta === 'object') {
          const delta = choice.delta as {
            content?: unknown;
            reasoning_content?: unknown;
            reasoning?: unknown;
          };
          const reasoning =
            typeof delta.reasoning_content === 'string' && delta.reasoning_content.length > 0
              ? delta.reasoning_content
              : typeof delta.reasoning === 'string' && delta.reasoning.length > 0
                ? delta.reasoning
                : undefined;
          if (reasoning !== undefined) {
            events.push({ type: 'reasoning', delta: reasoning });
          }
          if (typeof delta.content === 'string' && delta.content.length > 0) {
            events.push({ type: 'text', delta: delta.content });
          }
        }
        if (typeof choice.finish_reason === 'string' && choice.finish_reason.length > 0) {
          finishReason = choice.finish_reason;
        }
      }

      if (obj.usage && typeof obj.usage === 'object') {
        const u = obj.usage as {
          prompt_tokens?: unknown;
          completion_tokens?: unknown;
          prompt_tokens_details?: { cached_tokens?: unknown };
        };
        const inputTokens = typeof u.prompt_tokens === 'number' ? u.prompt_tokens : undefined;
        const outputTokens = typeof u.completion_tokens === 'number' ? u.completion_tokens : undefined;
        const cachedTokens =
          typeof u.prompt_tokens_details?.cached_tokens === 'number'
            ? u.prompt_tokens_details.cached_tokens
            : undefined;
        if (inputTokens !== undefined || outputTokens !== undefined || cachedTokens !== undefined) {
          events.push({
            type: 'usage',
            usage: {
              ...(inputTokens !== undefined ? { inputTokens } : {}),
              ...(outputTokens !== undefined ? { outputTokens } : {}),
              ...(cachedTokens !== undefined ? { cachedTokens } : {}),
            },
          });
        }
      }

      return events;
    };

    yield* httpStream({
      kind: 'openai-http',
      url,
      method: 'POST',
      headers,
      body: JSON.stringify({
        ...basePayload,
        stream_options: { include_usage: true },
      }),
      signal: ctx.signal,
      timeouts: ctx.timeouts,
      secrets,
      hasSecret: apiKey !== null,
      retryOnErrorStatus(status) {
        if (status === 400 || status === 422) {
          return {
            url,
            method: 'POST',
            headers,
            body: JSON.stringify(basePayload),
          };
        }
        return null;
      },
      onChunk(chunk) {
        const out: C.StreamEvent[] = [];
        for (const ev of decoder.push(chunk)) {
          out.push(...handleData(ev.data));
        }
        return out;
      },
      onEnd() {
        const out: C.StreamEvent[] = [];
        for (const ev of decoder.flush()) {
          out.push(...handleData(ev.data));
        }
        if (!out.some((e) => e.type === 'done' || e.type === 'error')) {
          out.push({ type: 'done', reason: finishReason === 'length' ? 'truncated' : 'complete' });
        }
        return out;
      },
    });
  },

  async listModels(ctx: C.ProviderContext): Promise<C.ModelInfo[]> {
    const baseUrl = normalizeOpenAiBaseUrl(ctx.subscription.baseUrl);
    const apiKey = resolveApiKey(ctx);
    const secrets = collectSecrets(ctx);

    const res = await httpRequest({
      kind: 'openai-http',
      url: `${baseUrl}/models`,
      method: 'GET',
      headers: authHeaders(apiKey),
      signal: ctx.signal,
      timeoutMs: ctx.timeouts.firstEventMs,
      secrets,
    });

    if (res.status < 200 || res.status >= 300) {
      throw new HttpClientError(classifyHttpError('openai-http', res.status, res.body, secrets));
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(res.body);
    } catch {
      throw new HttpClientError(
        classifyError('openai-http', { code: null, signal: null, stderr: res.body }, 'Invalid JSON from /models'),
      );
    }

    const items =
      parsed && typeof parsed === 'object' && Array.isArray((parsed as { data?: unknown }).data)
        ? (parsed as { data: unknown[] }).data
        : [];

    const out: C.ModelInfo[] = [];
    for (const item of items) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as { id?: unknown; owned_by?: unknown; context_length?: unknown };
      const id = typeof rec.id === 'string' ? rec.id.trim() : '';
      if (!id) continue;
      const info: C.ModelInfo = { id, label: id };
      if (typeof rec.owned_by === 'string' && rec.owned_by.trim()) {
        info.description = rec.owned_by.trim();
      }
      if (typeof rec.context_length === 'number' && Number.isFinite(rec.context_length) && rec.context_length > 0) {
        info.contextTokens = Math.floor(rec.context_length);
      }
      out.push(info);
    }
    return out;
  },

  async probe(ctx: C.ProviderContext): Promise<C.ProbeResult> {
    const baseUrl = normalizeOpenAiBaseUrl(ctx.subscription.baseUrl);
    const apiKey = resolveApiKey(ctx);
    const secrets = collectSecrets(ctx);

    try {
      const res = await httpRequest({
        kind: 'openai-http',
        url: `${baseUrl}/models`,
        method: 'GET',
        headers: authHeaders(apiKey),
        signal: ctx.signal,
        timeoutMs: ctx.timeouts.firstEventMs,
        secrets,
      });

      if (res.status >= 200 && res.status < 300) {
        return { ok: true };
      }
      return {
        ok: false,
        error: classifyHttpError('openai-http', res.status, res.body, secrets),
      };
    } catch (err) {
      if (err instanceof HttpClientError) {
        return { ok: false, error: err.sideAskError };
      }
      return { ok: false, error: classifyNodeNetworkError('openai-http', err, secrets) };
    }
  },
};

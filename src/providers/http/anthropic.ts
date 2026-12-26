import type * as C from '../../contracts';
import { classifyError } from '../../core/errors';
import { createSseDecoder, type SseEvent } from '../../core/lines';
import { anthropicContent } from '../images';
import {
  HttpClientError,
  classifyHttpError,
  classifyNodeNetworkError,
  collectSecrets,
  httpRequest,
  httpStream,
  resolveApiKey,
} from './client';

const DEFAULT_ANTHROPIC_BASE_URL = 'https://api.anthropic.com';
const ANTHROPIC_VERSION = '2023-06-01';
const DEFAULT_MAX_TOKENS = 8192;

function normalizeAnthropicBaseUrl(raw?: string): string {
  const trimmed = raw?.trim();
  if (!trimmed) return DEFAULT_ANTHROPIC_BASE_URL;
  return trimmed.replace(/\/+$/, '').replace(/\/v1$/i, '');
}

function buildHeaders(apiKey: string | null, includeJsonContentType = false): Record<string, string> {
  const headers: Record<string, string> = {
    'anthropic-version': ANTHROPIC_VERSION,
  };
  if (includeJsonContentType) {
    headers['content-type'] = 'application/json';
  }
  if (apiKey) {
    headers['x-api-key'] = apiKey;
  }
  return headers;
}

export const anthropicProvider: C.SubscriptionProvider = {
  kind: 'anthropic-http',
  takesImages: true,
  streams: 'token',

  async *send(req: C.ChatRequest, ctx: C.ProviderContext): AsyncIterable<C.StreamEvent> {
    if (ctx.signal.aborted) {
      yield { type: 'done', reason: 'cancelled' };
      return;
    }

    const baseUrl = normalizeAnthropicBaseUrl(ctx.subscription.baseUrl);
    const apiKey = resolveApiKey(ctx);
    const secrets = collectSecrets(ctx);

    const decoder = createSseDecoder();
    let stopReason: string | undefined;
    let trackedInputTokens: number | undefined;
    let trackedCachedTokens: number | undefined;

    const handleSseEvent = (sse: SseEvent): C.StreamEvent[] => {
      const trimmed = sse.data.trim();
      if (!trimmed) return [];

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
            error: classifyError(
              'anthropic-http',
              { code: null, signal: null, stderr: trimmed },
              'Invalid JSON in Anthropic SSE',
            ),
          },
        ];
      }

      const eventType = sse.event || (typeof obj.type === 'string' ? obj.type : undefined);

      if (eventType === 'error') {
        const errObj = obj.error && typeof obj.error === 'object' ? (obj.error as { message?: unknown }) : undefined;
        const msg = typeof errObj?.message === 'string' ? errObj.message : JSON.stringify(obj);
        return [
          {
            type: 'error',
            error: classifyError('anthropic-http', { code: null, signal: null, stderr: msg }, msg),
          },
        ];
      }

      if (eventType === 'message_start') {
        const message = obj.message && typeof obj.message === 'object' ? (obj.message as { usage?: unknown }) : undefined;
        const usage =
          message?.usage && typeof message.usage === 'object'
            ? (message.usage as {
                input_tokens?: unknown;
                output_tokens?: unknown;
                cache_read_input_tokens?: unknown;
              })
            : undefined;
        if (usage) {
          if (typeof usage.input_tokens === 'number') trackedInputTokens = usage.input_tokens;
          if (typeof usage.cache_read_input_tokens === 'number') trackedCachedTokens = usage.cache_read_input_tokens;
          const outputTokens = typeof usage.output_tokens === 'number' ? usage.output_tokens : undefined;
          if (trackedInputTokens !== undefined || outputTokens !== undefined || trackedCachedTokens !== undefined) {
            return [
              {
                type: 'usage',
                usage: {
                  ...(trackedInputTokens !== undefined ? { inputTokens: trackedInputTokens } : {}),
                  ...(outputTokens !== undefined ? { outputTokens } : {}),
                  ...(trackedCachedTokens !== undefined ? { cachedTokens: trackedCachedTokens } : {}),
                },
              },
            ];
          }
        }
        return [];
      }

      if (eventType === 'content_block_delta') {
        const delta = obj.delta && typeof obj.delta === 'object' ? (obj.delta as Record<string, unknown>) : undefined;
        if (!delta) return [];
        if (delta.type === 'text_delta' && typeof delta.text === 'string' && delta.text.length > 0) {
          return [{ type: 'text', delta: delta.text }];
        }
        if (delta.type === 'thinking_delta' && typeof delta.thinking === 'string' && delta.thinking.length > 0) {
          return [{ type: 'reasoning', delta: delta.thinking }];
        }
        return [];
      }

      if (eventType === 'message_delta') {
        const delta = obj.delta && typeof obj.delta === 'object' ? (obj.delta as { stop_reason?: unknown }) : undefined;
        if (typeof delta?.stop_reason === 'string' && delta.stop_reason.length > 0) {
          stopReason = delta.stop_reason;
        }
        const usage =
          obj.usage && typeof obj.usage === 'object'
            ? (obj.usage as {
                input_tokens?: unknown;
                output_tokens?: unknown;
                cache_read_input_tokens?: unknown;
              })
            : undefined;
        if (usage) {
          const inputTokens =
            typeof usage.input_tokens === 'number' ? usage.input_tokens : trackedInputTokens;
          const cachedTokens =
            typeof usage.cache_read_input_tokens === 'number'
              ? usage.cache_read_input_tokens
              : trackedCachedTokens;
          const outputTokens = typeof usage.output_tokens === 'number' ? usage.output_tokens : undefined;
          if (inputTokens !== undefined || outputTokens !== undefined || cachedTokens !== undefined) {
            return [
              {
                type: 'usage',
                usage: {
                  ...(inputTokens !== undefined ? { inputTokens } : {}),
                  ...(outputTokens !== undefined ? { outputTokens } : {}),
                  ...(cachedTokens !== undefined ? { cachedTokens } : {}),
                },
              },
            ];
          }
        }
        return [];
      }

      if (eventType === 'message_stop') {
        return [{ type: 'done', reason: stopReason === 'max_tokens' ? 'truncated' : 'complete' }];
      }

      return [];
    };

    yield* httpStream({
      kind: 'anthropic-http',
      url: `${baseUrl}/v1/messages`,
      method: 'POST',
      headers: buildHeaders(apiKey, true),
      body: JSON.stringify({
        model: req.modelId,
        max_tokens: DEFAULT_MAX_TOKENS,
        stream: true,
        ...(req.system ? { system: req.system } : {}),
        messages: req.turns.map((t, n) => ({
          role: t.role,
          content: req.images && n === req.turns.length - 1 ? anthropicContent(req.images, t.content) : t.content,
        })),
      }),
      signal: ctx.signal,
      timeouts: ctx.timeouts,
      secrets,
      hasSecret: apiKey !== null,
      onChunk(chunk) {
        const out: C.StreamEvent[] = [];
        for (const sse of decoder.push(chunk)) {
          out.push(...handleSseEvent(sse));
        }
        return out;
      },
      onEnd() {
        const out: C.StreamEvent[] = [];
        for (const sse of decoder.flush()) {
          out.push(...handleSseEvent(sse));
        }
        if (!out.some((e) => e.type === 'done' || e.type === 'error')) {
          out.push({ type: 'done', reason: stopReason === 'max_tokens' ? 'truncated' : 'complete' });
        }
        return out;
      },
    });
  },

  async listModels(ctx: C.ProviderContext): Promise<C.ModelInfo[]> {
    const baseUrl = normalizeAnthropicBaseUrl(ctx.subscription.baseUrl);
    const apiKey = resolveApiKey(ctx);
    const secrets = collectSecrets(ctx);

    const res = await httpRequest({
      kind: 'anthropic-http',
      url: `${baseUrl}/v1/models`,
      method: 'GET',
      headers: buildHeaders(apiKey, false),
      signal: ctx.signal,
      timeoutMs: ctx.timeouts.firstEventMs,
      secrets,
    });

    if (res.status === 404) {
      return [...(ctx.subscription.manualModels ?? [])];
    }

    if (res.status < 200 || res.status >= 300) {
      throw new HttpClientError(classifyHttpError('anthropic-http', res.status, res.body, secrets));
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(res.body);
    } catch {
      throw new HttpClientError(
        classifyError('anthropic-http', { code: null, signal: null, stderr: res.body }, 'Invalid JSON from /v1/models'),
      );
    }

    const items =
      parsed && typeof parsed === 'object' && Array.isArray((parsed as { data?: unknown }).data)
        ? (parsed as { data: unknown[] }).data
        : [];

    const out: C.ModelInfo[] = [];
    for (const item of items) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as { id?: unknown; display_name?: unknown };
      const id = typeof rec.id === 'string' ? rec.id.trim() : '';
      if (!id) continue;
      const label =
        typeof rec.display_name === 'string' && rec.display_name.trim()
          ? rec.display_name.trim()
          : id;
      out.push({ id, label });
    }
    return out;
  },

  async probe(ctx: C.ProviderContext): Promise<C.ProbeResult> {
    const baseUrl = normalizeAnthropicBaseUrl(ctx.subscription.baseUrl);
    const apiKey = resolveApiKey(ctx);
    const secrets = collectSecrets(ctx);

    try {
      const res = await httpRequest({
        kind: 'anthropic-http',
        url: `${baseUrl}/v1/models`,
        method: 'GET',
        headers: buildHeaders(apiKey, false),
        signal: ctx.signal,
        timeoutMs: ctx.timeouts.firstEventMs,
        secrets,
      });

      if (res.status >= 200 && res.status < 300) {
        return { ok: true };
      }
      if (res.status === 404) {
        return { ok: true, account: 'Connected (/v1/models unavailable; using manual models)' };
      }
      return {
        ok: false,
        error: classifyHttpError('anthropic-http', res.status, res.body, secrets),
      };
    } catch (err) {
      if (err instanceof HttpClientError) {
        return { ok: false, error: err.sideAskError };
      }
      return { ok: false, error: classifyNodeNetworkError('anthropic-http', err, secrets) };
    }
  },
};

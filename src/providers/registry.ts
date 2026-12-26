import type * as C from '../contracts';
import { createCliProvider } from './cli-provider';
import { antigravityAdapter } from './cli/antigravity';
import { claudeAdapter } from './cli/claude';
import { codexAdapter } from './cli/codex';
import { commandcodeAdapter } from './cli/commandcode';
import { customAdapter } from './cli/custom';
import { geminiAdapter } from './cli/gemini';
import { opencodeAdapter } from './cli/opencode';
import { anthropicProvider } from './http/anthropic';
import { ollamaProvider } from './http/ollama';
import { openaiProvider } from './http/openai';

function missingCustomConfigError(): C.SideAskError {
  return {
    code: 'unknown',
    message: 'Custom CLI configuration is missing.',
    fix: { label: 'Open settings', action: 'open-settings' },
  };
}

const cliProviders = new Map<C.ProviderKind, C.SubscriptionProvider>();

function getMemoizedCliProvider(kind: C.ProviderKind, adapter: C.CliAdapter): C.SubscriptionProvider {
  let provider = cliProviders.get(kind);
  if (!provider) {
    provider = createCliProvider(adapter);
    cliProviders.set(kind, provider);
  }
  return provider;
}

const customCliProvider: C.SubscriptionProvider = {
  kind: 'custom-cli',
  streams: 'token',

  async *send(req: C.ChatRequest, ctx: C.ProviderContext): AsyncIterable<C.StreamEvent> {
    if (ctx.signal.aborted) {
      yield { type: 'done', reason: 'cancelled' };
      return;
    }
    const custom = ctx.subscription.custom;
    if (!custom) {
      yield { type: 'error', error: missingCustomConfigError() };
      return;
    }
    yield* createCliProvider(customAdapter(custom)).send(req, ctx);
  },

  async listModels(ctx: C.ProviderContext): Promise<C.ModelInfo[]> {
    const custom = ctx.subscription.custom;
    if (!custom) {
      return [];
    }
    return createCliProvider(customAdapter(custom)).listModels(ctx);
  },

  async probe(ctx: C.ProviderContext): Promise<C.ProbeResult> {
    const custom = ctx.subscription.custom;
    if (!custom) {
      return { ok: false, error: missingCustomConfigError() };
    }
    return createCliProvider(customAdapter(custom)).probe(ctx);
  },
};

export function getProvider(kind: C.ProviderKind): C.SubscriptionProvider {
  switch (kind) {
    case 'claude':
      return getMemoizedCliProvider('claude', claudeAdapter);
    case 'codex':
      return getMemoizedCliProvider('codex', codexAdapter);
    case 'antigravity':
      return getMemoizedCliProvider('antigravity', antigravityAdapter);
    case 'commandcode':
      return getMemoizedCliProvider('commandcode', commandcodeAdapter);
    case 'gemini':
      return getMemoizedCliProvider('gemini', geminiAdapter);
    case 'opencode':
      return getMemoizedCliProvider('opencode', opencodeAdapter);
    case 'custom-cli':
      return customCliProvider;
    case 'ollama':
      return ollamaProvider;
    case 'openai-http':
      return openaiProvider;
    case 'anthropic-http':
      return anthropicProvider;
    default: {
      const _exhaustive: never = kind;
      throw new Error(`Unknown provider kind: ${String(_exhaustive)}`);
    }
  }
}

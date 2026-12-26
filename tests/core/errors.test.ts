import { describe, expect, it } from 'vitest';
import type * as C from '../../src/contracts';
import { classifyError, redact } from '../../src/core/errors';

function exit(overrides: Partial<C.ExitInfo> = {}): C.ExitInfo {
  return { code: null, signal: null, stderr: '', ...overrides };
}

describe('redact', () => {
  it('replaces known secrets longest first and ignores empty values', () => {
    const out = redact('token=abc123-long; short=abc123; empty=', ['abc123', 'abc123-long', '']);
    expect(out).toBe('token=[REDACTED]; short=[REDACTED]; empty=');
    expect(out).not.toContain('abc123');
  });

  it('handles secrets with regex metacharacters', () => {
    const secret = 's3cr$t.*[value]';
    expect(redact(`key=${secret} twice ${secret}`, [secret])).toBe(
      'key=[REDACTED] twice [REDACTED]',
    );
  });

  it('scrubs common token patterns without touching ordinary text', () => {
    const input = [
      'anthropic=sk-ant-abcdefghijklmnop',
      'openai=sk-abcdefghijklmnopqrst',
      'auth: Bearer abcdefghijklmnop.qrst',
      'google=AIzaSyABCDEFGHIJKLMNOPQRSTUVWX',
      'plain=hello',
    ].join(' ');
    const out = redact(input, []);
    expect(out).not.toContain('sk-ant-abcdefghijklmnop');
    expect(out).not.toContain('sk-abcdefghijklmnopqrst');
    expect(out).not.toContain('abcdefghijklmnop.qrst');
    expect(out).not.toContain('AIzaSyABCDEFGHIJKLMNOPQRSTUVWX');
    expect(out).toContain('anthropic=[REDACTED]');
    expect(out).toContain('openai=[REDACTED]');
    expect(out).toContain('Bearer [REDACTED]');
    expect(out).toContain('google=[REDACTED]');
    expect(out).toContain('plain=hello');
  });

  it('does not alter text when there is nothing to redact', () => {
    expect(redact('normal output', [])).toBe('normal output');
    expect(redact('', ['secret'])).toBe('');
  });
});

describe('classifyError', () => {
  it('maps Command Code exit codes', () => {
    const cases: [number, C.ErrorCode][] = [
      [3, 'not-logged-in'],
      [5, 'rate-limited'],
      [6, 'network'],
      [7, 'exit-nonzero'],
      [9, 'bad-output'],
      [10, 'no-credits'],
    ];
    for (const [code, expected] of cases) {
      const err = classifyError('commandcode', exit({ code }));
      expect(err.code).toBe(expected);
      expect(err.message.length).toBeGreaterThan(0);
      expect(err.fix).toBeDefined();
    }
  });

  it('maps Gemini exit code 41 and auth stderr to not-logged-in', () => {
    const fixture =
      'Please set an Auth method in your /redacted/path or specify one of the following environment variables before running: GEMINI_API_KEY, GOOGLE_GENAI_USE_VERTEXAI, GOOGLE_GENAI_USE_GCA';
    expect(classifyError('gemini', exit({ code: 41, stderr: fixture })).code).toBe('not-logged-in');
    expect(classifyError('gemini', exit({ code: 1, stderr: fixture })).code).toBe('not-logged-in');
    expect(classifyError('gemini', exit({ code: 1, stderr: 'GEMINI_API_KEY missing' })).code).toBe(
      'not-logged-in',
    );
  });

  it('classifies ENOENT and not-found as binary-missing', () => {
    expect(classifyError('claude', exit({ code: null, stderr: 'spawn claude ENOENT' })).code).toBe(
      'binary-missing',
    );
    expect(classifyError('codex', exit({ code: 127, stderr: 'codex: command not found' })).code).toBe(
      'binary-missing',
    );
    expect(classifyError('opencode', exit({ code: 127, stderr: 'sh: opencode: not found' })).code).toBe(
      'binary-missing',
    );
  });

  it('maps ECONNREFUSED to server-not-running with ollama serve only for ollama', () => {
    const err = classifyError('ollama', exit({ code: null, stderr: 'connect ECONNREFUSED 127.0.0.1:11434' }));
    expect(err.code).toBe('server-not-running');
    expect(err.fix?.command).toBe('ollama serve');
    expect(err.fix?.label).toBe('Start Ollama');

    const cliErr = classifyError('claude', exit({ code: 1, stderr: 'connect ECONNREFUSED 127.0.0.1:9999' }));
    expect(cliErr.code).toBe('server-not-running');
    expect(cliErr.fix?.command).toBeUndefined();
  });

  it('classifies auth failures', () => {
    expect(classifyError('claude', exit({ code: 1, stderr: 'HTTP 401 Unauthorized' })).code).toBe(
      'not-logged-in',
    );
    expect(classifyError('codex', exit({ code: 1, stderr: 'unauthenticated' })).code).toBe(
      'not-logged-in',
    );
    expect(
      classifyError('openai-http', exit({ code: null, stderr: 'Incorrect API key provided' })).code,
    ).toBe('not-logged-in');
    expect(
      classifyError('codex', exit({ code: 1, stderr: '{"loggedIn":false}' })).code,
    ).toBe('not-logged-in');
  });

  it('classifies rate limits, credits, context length, model availability, and timeouts', () => {
    expect(classifyError('openai-http', exit({ stderr: 'Error 429: Too Many Requests' })).code).toBe(
      'rate-limited',
    );
    expect(classifyError('claude', exit({ stderr: 'API Error: rate limit reached' })).code).toBe(
      'rate-limited',
    );
    expect(classifyError('openai-http', exit({ stderr: 'insufficient_quota' })).code).toBe(
      'no-credits',
    );
    expect(classifyError('anthropic-http', exit({ stderr: 'credit balance is too low' })).code).toBe(
      'no-credits',
    );
    expect(
      classifyError('openai-http', exit({ stderr: 'This model has a maximum context length of 4096 tokens' }))
        .code,
    ).toBe('context-too-long');
    expect(classifyError('claude', exit({ stderr: 'prompt is too long: 210000 tokens' })).code).toBe(
      'context-too-long',
    );
    expect(classifyError('claude', exit({ stderr: 'Model "foo" not found' })).code).toBe(
      'model-unavailable',
    );
    expect(classifyError('gemini', exit({ code: 1, stderr: 'unknown model: xyz' })).code).toBe(
      'model-unavailable',
    );
    expect(classifyError('claude', exit({ stderr: 'request timed out' })).code).toBe('timeout');
    expect(classifyError('codex', exit({ stderr: 'connect ETIMEDOUT' })).code).toBe('timeout');
  });

  it('classifies other network failures and generic non-zero exits', () => {
    expect(classifyError('claude', exit({ stderr: 'getaddrinfo ENOTFOUND api.example.com' })).code).toBe(
      'network',
    );
    expect(classifyError('claude', exit({ stderr: 'socket hang up' })).code).toBe('network');
    const nonzero = classifyError('claude', exit({ code: 2, stderr: 'something odd' }));
    expect(nonzero.code).toBe('exit-nonzero');
    expect(nonzero.message).toContain('code 2');
    expect(classifyError('claude', exit({ code: null, signal: 'SIGKILL' })).code).toBe('exit-nonzero');
    expect(classifyError('claude', exit({ code: 0, stderr: '' })).code).toBe('unknown');
  });

  it('uses optional message text for classification', () => {
    expect(classifyError('claude', exit({ code: 0 }), 'rate limit exceeded').code).toBe('rate-limited');
    expect(classifyError('claude', exit({ code: 0 }), 'context length exceeded').code).toBe(
      'context-too-long',
    );
  });

  it('returns a redacted stderr tail capped at 1200 characters', () => {
    const stderr = `start sk-ant-abcdefghijklmnop ${'x'.repeat(3000)}TAIL_MARKER`;
    const err = classifyError('claude', exit({ code: 1, stderr }));
    expect(err.detail).toBeDefined();
    expect(err.detail!.length).toBeLessThanOrEqual(1200);
    expect(err.detail!).toContain('TAIL_MARKER');
    expect(err.detail!).not.toContain('sk-ant-abcdefghijklmnop');
    expect(err.detail!).not.toContain('start');
  });

  it('knows the end of a free plan', () => {
    expect(classifyError('opencode', exit({}), 'Free usage limit reached. Connect a provider to keep going.').code).toBe('no-credits');
  });

  it('omits detail when stderr is empty', () => {
    const err = classifyError('claude', exit({ code: 1 }));
    expect(err.detail).toBeUndefined();
  });

  it('provides action-oriented fixes for key categories', () => {
    expect(classifyError('claude', exit({ stderr: 'model not found' })).fix).toEqual({
      label: 'Pick a model',
      action: 'pick-model',
    });
    expect(classifyError('claude', exit({ stderr: '429 rate limit' })).fix).toEqual({
      label: 'Retry',
      action: 'retry',
    });
    expect(classifyError('claude', exit({ stderr: 'ENOENT' })).fix).toEqual({
      label: 'Open settings',
      action: 'open-settings',
    });
  });
});

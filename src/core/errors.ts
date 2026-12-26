import type * as C from '../contracts';

const MAX_DETAIL_CHARS = 1200;

export function redact(s: string, secrets: string[]): string {
  let out = typeof s === 'string' ? s : '';
  const known = (secrets ?? [])
    .filter((secret): secret is string => typeof secret === 'string' && secret.length > 0);
  const unique = Array.from(new Set(known)).sort((a, b) => b.length - a.length);
  for (const secret of unique) {
    out = out.split(secret).join('[REDACTED]');
  }
  out = out.replace(/sk-ant-[A-Za-z0-9_-]{12,}/g, '[REDACTED]');
  out = out.replace(/sk-[A-Za-z0-9_-]{16,}/g, '[REDACTED]');
  out = out.replace(/Bearer\s+[A-Za-z0-9._~+/=-]{12,}/gi, 'Bearer [REDACTED]');
  out = out.replace(/AIza[A-Za-z0-9_-]{20,}/g, '[REDACTED]');
  return out;
}

export function classifyError(kind: C.ProviderKind, exit: C.ExitInfo, message?: string): C.SideAskError {
  const stderr = typeof exit?.stderr === 'string' ? exit.stderr : '';
  const msg = typeof message === 'string' ? message : '';
  const combined = `${msg}\n${stderr}`;
  const code = typeof exit?.code === 'number' ? exit.code : null;
  const signal = typeof exit?.signal === 'string' ? exit.signal : null;

  const redactedStderr = redact(stderr, []);
  const tail = redactedStderr.slice(-MAX_DETAIL_CHARS);
  const detail = tail.length > 0 ? tail : undefined;

  const make = (
    errorCode: C.ErrorCode,
    errorMessage: string,
    fix: C.SideAskError['fix'],
  ): C.SideAskError => {
    const error: C.SideAskError = { code: errorCode, message: errorMessage };
    if (fix) error.fix = fix;
    if (detail !== undefined) error.detail = detail;
    return error;
  };

  if (kind === 'commandcode') {
    switch (code) {
      case 3:
        return make(
          'not-logged-in',
          'You are not signed in to Command Code. Sign in to the Command Code CLI and try again.',
          { label: 'Open settings', action: 'open-settings' },
        );
      case 5:
        return make(
          'rate-limited',
          'Command Code is rate limiting requests. Wait a moment and try again.',
          { label: 'Retry', action: 'retry' },
        );
      case 6:
        return make(
          'network',
          'Command Code could not reach its server. Check your connection and try again.',
          { label: 'Retry', action: 'retry' },
        );
      case 7:
        return make('exit-nonzero', 'Command Code exited with an error (code 7).', {
          label: 'Retry',
          action: 'retry',
        });
      case 9:
        return make('bad-output', 'Command Code returned no usable output.', {
          label: 'Retry',
          action: 'retry',
        });
      case 10:
        return make(
          'no-credits',
          'Command Code has no remaining credits or quota. Check your plan and usage.',
          { label: 'Open settings', action: 'open-settings' },
        );
      default:
        break;
    }
  }

  if (code === 41 || /please set an auth method|gemini_api_key/i.test(combined)) {
    return make(
      'not-logged-in',
      'Gemini is not signed in. Sign in with the Gemini CLI or configure an API key, then try again.',
      { label: 'Open settings', action: 'open-settings' },
    );
  }

  if (/econnrefused|connection refused/i.test(combined)) {
    return make(
      'server-not-running',
      kind === 'ollama'
        ? 'Ollama is not running. Start it and try again.'
        : 'The local server is not running. Start it and try again.',
      kind === 'ollama'
        ? { label: 'Start Ollama', command: 'ollama serve' }
        : { label: 'Start the server' },
    );
  }

  if (/\betimedout\b|\btimed?\s*out\b|\btimeout\b/i.test(combined)) {
    return make('timeout', `The request to ${kind} timed out.`, { label: 'Retry', action: 'retry' });
  }

  if (
    /context[ _-]?(?:length|window|limit|size)|maximum context|too many tokens|token limit|context_length_exceeded|prompt is too long|input is too long|exceeds [^\n]*context|reduce the length of the messages|message[^\n]*too long for the model/i.test(
      combined,
    )
  ) {
    return make(
      'context-too-long',
      'The note and conversation are too long for the selected model. Lower the context budget or pick a model with a larger context window.',
      { label: 'Open settings', action: 'open-settings' },
    );
  }

  if (
    /\bmodel\b[^\n]*(?:not found|does not exist|not available|unavailable|unknown|invalid|not recognized|not supported|unsupported|retired|no longer available)|unknown model|no such model|model_not_found|model_unavailable|unsupported model/i.test(
      combined,
    )
  ) {
    return make(
      'model-unavailable',
      `The selected model is not available for ${kind}. Pick another model.`,
      { label: 'Pick a model', action: 'pick-model' },
    );
  }

  if (
    /quota|credits?\b|usage limit|billing|payment required|out of credits|credit balance|insufficient[_ ]quota/i.test(
      combined,
    )
  ) {
    return make(
      'no-credits',
      `${kind} has no remaining credits or quota. Check your plan and usage.`,
      { label: 'Open settings', action: 'open-settings' },
    );
  }

  if (
    /\b429\b|rate[\s_-]?limit(?:ed|ing)?|rate_limited|too many requests|throttl|overloaded|slow down/i.test(
      combined,
    )
  ) {
    return make(
      'rate-limited',
      `${kind} is rate limiting requests. Wait a moment and try again.`,
      { label: 'Retry', action: 'retry' },
    );
  }

  if (
    /\b401\b|unauthori[sz]ed|unauthenticated|not logged in|not signed in|login required|please (?:log|sign) ?in|sign in required|authentication (?:failed|required|error)|auth(?:entication)? failed|invalid (?:api )?key|api key (?:is )?(?:invalid|missing|not set|required)|incorrect api key|api_key_invalid|loggedin["']?\s*:\s*false|no auth|auth method/i.test(
      combined,
    )
  ) {
    return make(
      'not-logged-in',
      `You are not signed in to ${kind}. Sign in or configure credentials, then try again.`,
      { label: 'Open settings', action: 'open-settings' },
    );
  }

  const binaryPattern =
    /\benoent\b|no such file or directory|command not found|not recognized as an internal or external command|executable[^\n]*not found|binary[^\n]*not found|cannot find[^\n]*(?:binary|command|executable)|spawn[^\n]*enoent/i;
  const genericNotFound =
    /\bnot found\b/i.test(combined) && !/\b404\b|http\s*404|endpoint not found/i.test(combined);
  if (binaryPattern.test(combined) || genericNotFound) {
    return make(
      'binary-missing',
      `The ${kind} CLI was not found. Install it or set its binary path in Side-Ask settings.`,
      { label: 'Open settings', action: 'open-settings' },
    );
  }

  if (
    /econnreset|enotfound|eai_again|enetunreach|ehostunreach|epipe|socket hang up|getaddrinfo|network(?: error| is unreachable| failure)?|fetch failed|failed to fetch|connection reset|temporary failure in name resolution|offline|unable to resolve host/i.test(
      combined,
    )
  ) {
    return make(
      'network',
      `A network error occurred while contacting ${kind}. Check your connection and try again.`,
      { label: 'Retry', action: 'retry' },
    );
  }

  if (
    /invalid json|failed to parse|unexpected (?:token|end of json)|unparseable|no output|empty (?:output|response)|returned no output/i.test(
      combined,
    )
  ) {
    return make('bad-output', `${kind} returned no usable output.`, {
      label: 'Retry',
      action: 'retry',
    });
  }

  if ((code !== null && code !== 0) || signal !== null) {
    const suffix =
      code !== null
        ? ` (code ${code})`
        : signal !== null
          ? ` (signal ${signal})`
          : '';
    return make('exit-nonzero', `${kind} exited with an error${suffix}.`, {
      label: 'Retry',
      action: 'retry',
    });
  }

  return make('unknown', `Something went wrong while talking to ${kind}.`, {
    label: 'Retry',
    action: 'retry',
  });
}

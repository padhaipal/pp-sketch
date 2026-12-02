process.env.TEST_API_KEY = 'test-key';
process.env.LLM_TIME_CAP = '45';
// Keep the sarvam send pacer out of unit tests' way (re-enabled in the
// dedicated pacing test below).
process.env.SARVAM_LLM_MIN_SEND_INTERVAL_MS = '0';

import { callChatCompletions, runCompletionBatch } from './llm-client';
import {
  DEFAULT_TEMPERATURE_RATIO,
  LlmError,
  LlmProviderConfig,
  LlmRequest,
} from './llm.dto';

const config: LlmProviderConfig = {
  provider: 'openai',
  baseUrl: 'https://example.test/v1',
  envKey: 'TEST_API_KEY',
  temperatureMax: 2,
};

const request: LlmRequest = {
  model: 'test-model',
  messages: [{ role: 'user', content: 'hi' }],
};

// options that keep retries instant in tests
const fast = { baseBackoffMs: 1 };

function fakeResponse(opts: {
  status: number;
  json?: unknown;
  text?: string;
  retryAfter?: string;
}): Response {
  return {
    status: opts.status,
    ok: opts.status >= 200 && opts.status < 300,
    json: async () => opts.json ?? {},
    text: async () => opts.text ?? '',
    headers: {
      get: (name: string) =>
        name.toLowerCase() === 'retry-after' ? (opts.retryAfter ?? null) : null,
    },
  } as unknown as Response;
}

function okResponse(text = 'hello'): Response {
  return fakeResponse({
    status: 200,
    json: {
      choices: [{ message: { content: text } }],
      usage: { prompt_tokens: 10, completion_tokens: 5 },
    },
  });
}

const globalFetch = global.fetch;
afterEach(() => {
  global.fetch = globalFetch;
  jest.restoreAllMocks();
});

describe('callChatCompletions', () => {
  it('returns text and token usage on success', async () => {
    global.fetch = jest.fn().mockResolvedValue(okResponse('answer'));
    const result = await callChatCompletions(config, request, fast);
    expect(result.text).toBe('answer');
    expect(result.model).toBe('test-model');
    expect(result.prompt_tokens).toBe(10);
    expect(result.completion_tokens).toBe(5);
    expect(typeof result.duration_ms).toBe('number');
  });

  it('sends the auth header with the Bearer prefix by default', async () => {
    const fetchMock = jest.fn().mockResolvedValue(okResponse());
    global.fetch = fetchMock;
    await callChatCompletions(config, request, fast);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://example.test/v1/chat/completions');
    expect((init.headers as Record<string, string>).Authorization).toBe(
      'Bearer test-key',
    );
  });

  it('supports custom auth header, prefix and extraBody', async () => {
    const fetchMock = jest.fn().mockResolvedValue(okResponse());
    global.fetch = fetchMock;
    const sarvamLike: LlmProviderConfig = {
      ...config,
      provider: 'sarvam',
      authHeader: 'api-subscription-key',
      authPrefix: '',
      extraBody: { reasoning_effort: null },
    };
    await callChatCompletions(sarvamLike, request, fast);
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(
      (init.headers as Record<string, string>)['api-subscription-key'],
    ).toBe('test-key');
    const body = JSON.parse(init.body as string) as Record<string, unknown>;
    expect(body.reasoning_effort).toBeNull();
  });

  it('resolves a function extraBody against the request model', async () => {
    const fetchMock = jest.fn().mockResolvedValue(okResponse());
    global.fetch = fetchMock;
    await callChatCompletions(
      { ...config, extraBody: (model) => ({ seen_model: model }) },
      request,
      fast,
    );
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(init.body as string) as Record<string, unknown>;
    expect(body.seen_model).toBe(request.model);
  });

  it('paces consecutive sarvam sends by SARVAM_LLM_MIN_SEND_INTERVAL_MS', async () => {
    process.env.SARVAM_LLM_MIN_SEND_INTERVAL_MS = '60';
    try {
      const sendTimes: number[] = [];
      const fetchMock = jest.fn().mockImplementation(() => {
        sendTimes.push(Date.now());
        return Promise.resolve(okResponse());
      });
      global.fetch = fetchMock;
      const sarvamLike: LlmProviderConfig = { ...config, provider: 'sarvam' };
      // Fired concurrently — the send-slot queue must serialize them.
      await Promise.all([
        callChatCompletions(sarvamLike, request, fast),
        callChatCompletions(sarvamLike, request, fast),
      ]);
      expect(sendTimes).toHaveLength(2);
      // setTimeout can fire ~1ms early; assert with a small tolerance.
      expect(Math.abs(sendTimes[1] - sendTimes[0])).toBeGreaterThanOrEqual(55);
    } finally {
      process.env.SARVAM_LLM_MIN_SEND_INTERVAL_MS = '0';
    }
  });

  it('does not pace non-sarvam providers', async () => {
    process.env.SARVAM_LLM_MIN_SEND_INTERVAL_MS = '60';
    try {
      const fetchMock = jest.fn().mockResolvedValue(okResponse());
      global.fetch = fetchMock;
      const started = Date.now();
      await Promise.all([
        callChatCompletions(config, request, fast),
        callChatCompletions(config, request, fast),
      ]);
      expect(Date.now() - started).toBeLessThan(55);
    } finally {
      process.env.SARVAM_LLM_MIN_SEND_INTERVAL_MS = '0';
    }
  });

  it('passes max_tokens through and scales temperatureRatio by the provider max', async () => {
    const fetchMock = jest.fn().mockResolvedValue(okResponse());
    global.fetch = fetchMock;
    await callChatCompletions(
      config,
      { ...request, max_tokens: 100, temperatureRatio: 0.8 },
      fast,
    );
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(init.body as string) as Record<string, unknown>;
    expect(body.max_tokens).toBe(100);
    expect(body.temperature).toBeCloseTo(1.6); // 0.8 × 2
  });

  it('passes response_format through verbatim and omits it when unset', async () => {
    const fetchMock = jest.fn().mockResolvedValue(okResponse());
    global.fetch = fetchMock;
    const response_format = {
      type: 'json_schema' as const,
      json_schema: {
        name: 'verdict',
        strict: true,
        schema: {
          type: 'object',
          properties: { verdict: { type: 'boolean' } },
        },
      },
    };
    await callChatCompletions(config, { ...request, response_format }, fast);
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(init.body as string) as Record<string, unknown>;
    expect(body.response_format).toEqual(response_format);

    fetchMock.mockResolvedValue(okResponse());
    await callChatCompletions(config, request, fast);
    const [, plain] = fetchMock.mock.calls[1] as [string, RequestInit];
    expect(JSON.parse(plain.body as string)).not.toHaveProperty(
      'response_format',
    );
  });

  it('an empty completion says why: finish reason, tokens spent, refusal, what the message carried', async () => {
    const fetchMock = jest.fn().mockResolvedValue(
      fakeResponse({
        status: 200,
        json: {
          choices: [
            {
              message: { content: '', reasoning_content: 'hidden' },
              finish_reason: 'length',
            },
          ],
          usage: { prompt_tokens: 900, completion_tokens: 700 },
        },
      }),
    );
    global.fetch = fetchMock;
    await expect(callChatCompletions(config, request, fast)).rejects.toThrow(
      'returned an empty completion (finish_reason=length completion_tokens=700 message_keys=content|reasoning_content)',
    );
  });

  it('leaves temperature out entirely for a model the provider config says refuses it', async () => {
    const fetchMock = jest.fn().mockResolvedValue(okResponse());
    global.fetch = fetchMock;
    await callChatCompletions(
      { ...config, omitTemperature: (m) => m === 'no-temp' },
      { ...request, model: 'no-temp', temperatureRatio: 0.8 },
      fast,
    );
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(init.body as string) as Record<string, unknown>;
    expect(body).not.toHaveProperty('temperature');
    expect(body.model).toBe('no-temp');
  });

  it('ALWAYS sends a temperature: the mid point of the provider range by default', async () => {
    const fetchMock = jest.fn().mockResolvedValue(okResponse());
    global.fetch = fetchMock;
    await callChatCompletions(config, request, fast);
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(init.body as string) as Record<string, unknown>;
    expect(DEFAULT_TEMPERATURE_RATIO).toBe(0.5);
    expect(body.temperature).toBe(1); // 0.5 × 2
    expect(body).not.toHaveProperty('max_tokens');
  });

  it('scales against a provider whose max is 1 (Anthropic-style) and lets extraBody override', async () => {
    const fetchMock = jest.fn().mockResolvedValue(okResponse());
    global.fetch = fetchMock;
    await callChatCompletions(
      { ...config, temperatureMax: 1 },
      { ...request, temperatureRatio: 0.2 },
      fast,
    );
    let body = JSON.parse(
      (fetchMock.mock.calls[0] as [string, RequestInit])[1].body as string,
    ) as Record<string, unknown>;
    expect(body.temperature).toBeCloseTo(0.2);

    await callChatCompletions(
      { ...config, extraBody: { temperature: 1 } },
      { ...request, temperatureRatio: 0.2 },
      fast,
    );
    body = JSON.parse(
      (fetchMock.mock.calls[1] as [string, RequestInit])[1].body as string,
    ) as Record<string, unknown>;
    expect(body.temperature).toBe(1); // provider quirk by data wins
  });

  it('throws non-retriable when the API key env var is missing', async () => {
    global.fetch = jest.fn();
    const badConfig = { ...config, envKey: 'DEFINITELY_UNSET_KEY' };
    const err = await callChatCompletions(badConfig, request, fast).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(LlmError);
    expect((err as LlmError).retriable).toBe(false);
    expect((err as LlmError).message).toContain('DEFINITELY_UNSET_KEY');
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('does not retry on non-429 4xx', async () => {
    const fetchMock = jest
      .fn()
      .mockResolvedValue(fakeResponse({ status: 400, text: 'bad request' }));
    global.fetch = fetchMock;
    const err = await callChatCompletions(config, request, fast).catch(
      (e: unknown) => e,
    );
    expect((err as LlmError).retriable).toBe(false);
    expect((err as LlmError).status).toBe(400);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('retries 429 then succeeds', async () => {
    const fetchMock = jest
      .fn()
      .mockResolvedValueOnce(
        fakeResponse({ status: 429, text: 'slow down', retryAfter: '0' }),
      )
      .mockResolvedValueOnce(okResponse('second try'));
    global.fetch = fetchMock;
    const result = await callChatCompletions(config, request, fast);
    expect(result.text).toBe('second try');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('retries 5xx up to maxAttempts then throws retriable', async () => {
    const fetchMock = jest
      .fn()
      .mockResolvedValue(fakeResponse({ status: 503, text: 'down' }));
    global.fetch = fetchMock;
    const err = await callChatCompletions(config, request, {
      ...fast,
      maxAttempts: 3,
    }).catch((e: unknown) => e);
    expect((err as LlmError).retriable).toBe(true);
    expect((err as LlmError).status).toBe(503);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('normalizes network errors to retriable LlmError', async () => {
    const fetchMock = jest.fn().mockRejectedValue(new Error('socket hang up'));
    global.fetch = fetchMock;
    const err = await callChatCompletions(config, request, {
      ...fast,
      maxAttempts: 2,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LlmError);
    expect((err as LlmError).retriable).toBe(true);
    expect((err as LlmError).message).toContain('socket hang up');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('throws non-retriable on an empty completion', async () => {
    global.fetch = jest.fn().mockResolvedValue(
      fakeResponse({
        status: 200,
        json: { choices: [{ message: { content: '' } }] },
      }),
    );
    const err = await callChatCompletions(config, request, fast).catch(
      (e: unknown) => e,
    );
    expect((err as LlmError).retriable).toBe(false);
    expect((err as LlmError).message).toContain('empty completion');
  });
});

describe('runCompletionBatch', () => {
  it('returns index-aligned results and isolates per-item failures', async () => {
    const fetchMock = jest
      .fn()
      .mockImplementation(async (_url: string, init: RequestInit) => {
        const body = JSON.parse(init.body as string) as {
          messages: { content: string }[];
        };
        if (body.messages[0].content === 'fail') {
          return fakeResponse({ status: 400, text: 'nope' });
        }
        return okResponse(`echo:${body.messages[0].content}`);
      });
    global.fetch = fetchMock;

    const requests: LlmRequest[] = ['a', 'fail', 'b'].map((content) => ({
      model: 'test-model',
      messages: [{ role: 'user', content }],
    }));
    const items = await runCompletionBatch(config, requests, fast);

    expect(items).toHaveLength(3);
    expect(items[0].result?.text).toBe('echo:a');
    expect(items[1].result).toBeNull();
    expect(items[1].error?.retriable).toBe(false);
    expect(items[2].result?.text).toBe('echo:b');
  });

  it('respects the concurrency cap', async () => {
    let inFlight = 0;
    let peak = 0;
    global.fetch = jest.fn().mockImplementation(async () => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight--;
      return okResponse();
    });

    const requests: LlmRequest[] = Array.from({ length: 10 }, () => request);
    await runCompletionBatch(config, requests, { ...fast, concurrency: 2 });
    expect(peak).toBeLessThanOrEqual(2);
  });

  it('handles an empty request list', async () => {
    global.fetch = jest.fn();
    const items = await runCompletionBatch(config, [], fast);
    expect(items).toEqual([]);
    expect(global.fetch).not.toHaveBeenCalled();
  });
});

describe('callChatCompletions — per-call timeoutMs', () => {
  it('aborts the attempt after options.timeoutMs instead of LLM_TIME_CAP', async () => {
    global.fetch = jest.fn(
      (_url: unknown, init?: { signal?: AbortSignal }) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () =>
            reject(new Error('aborted')),
          );
        }),
    ) as unknown as typeof fetch;

    const started = Date.now();
    await expect(
      callChatCompletions(config, request, { timeoutMs: 20, maxAttempts: 1 }),
    ).rejects.toMatchObject({
      name: 'LlmError',
      retriable: true,
      message: expect.stringMatching(/openai timed out after 20 ms/),
    });
    // Well under the 45 s LLM_TIME_CAP the env sets for this file.
    expect(Date.now() - started).toBeLessThan(5_000);
  });
});

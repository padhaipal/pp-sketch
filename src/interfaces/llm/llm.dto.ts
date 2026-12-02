/**
 * Shared types for the LLM provider interfaces (src/interfaces/llm/<provider>).
 *
 * Mirrors the STT convention (src/interfaces/stt): one folder per third-party
 * entity. Unlike STT services, LLM services are pure API clients — they never
 * write media_metadata rows. Row creation/filtering/linking happens in
 * MediaMetaDataService so a single completion can fan out into many linked
 * entities after validation.
 */

export const VALID_LLM_PROVIDERS = [
  'openai',
  'anthropic',
  'google',
  'mistral',
  'sarvam',
] as const;
export type LlmProvider = (typeof VALID_LLM_PROVIDERS)[number];

/**
 * media_metadata.source values for LLM-generated rows. Kept distinct from the
 * provider ids only where a name would clash with an existing source:
 * 'sarvam' is already taken by the STT engine, so the LLM writes 'sarvam-llm'.
 */
export const LLM_PROVIDER_TO_MEDIA_SOURCE: Record<LlmProvider, string> = {
  openai: 'openai',
  anthropic: 'anthropic',
  google: 'google',
  mistral: 'mistral',
  sarvam: 'sarvam-llm',
};

/**
 * Env var holding each provider's API key — the same value as that
 * provider service's `config.envKey` (llm.dto.spec.ts pins the two
 * together). Lets boot-time checks (onboarding.config.ts) verify a key is
 * present without instantiating the service.
 */
export const PROVIDER_ENV_KEYS: Record<LlmProvider, string> = {
  openai: 'OPENAI_API_KEY',
  anthropic: 'ANTHROPIC_API_KEY',
  google: 'GEMINI_API_KEY',
  mistral: 'MISTRAL_API_KEY',
  sarvam: 'SARVAM_API_KEY',
};

export interface LlmMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

/**
 * Sampling temperature every call falls back to, as a fraction of the
 * provider's maximum (LlmProviderConfig.temperatureMax): the mid point.
 * Call sites that want something else set LlmRequest.temperatureRatio
 * alongside model/messages — the transport never special-cases callers.
 */
export const DEFAULT_TEMPERATURE_RATIO = 0.5;

export interface LlmRequest {
  /** Provider-native model id, e.g. "claude-fable-5" or "sarvam-105b". */
  model: string;
  messages: LlmMessage[];
  max_tokens?: number;
  /**
   * Sampling temperature as a fraction (0–1) of the provider's maximum —
   * providers disagree on the absolute scale (Anthropic 0–1, OpenAI/Sarvam
   * 0–2), so callers express intent and llm-client scales it. Defaults to
   * DEFAULT_TEMPERATURE_RATIO; the wire request ALWAYS carries a temperature.
   */
  temperatureRatio?: number;
  /**
   * OpenAI-style structured-output request, passed through verbatim when
   * set (`{type:'json_schema', json_schema:{name, schema, strict}}`). Only
   * the passage-quality gate sets it; every other caller leaves it
   * undefined and the wire request is unchanged.
   */
  response_format?: LlmResponseFormat;
}

export interface LlmResponseFormat {
  type: 'json_schema';
  json_schema: {
    name: string;
    schema: Record<string, unknown>;
    strict?: boolean;
    description?: string;
  };
}

export interface LlmResult {
  text: string;
  model: string;
  prompt_tokens: number | null;
  completion_tokens: number | null;
  duration_ms: number;
}

/**
 * All provider failures are normalized to this. `retriable` drives both the
 * in-process retry loop and the `retriable` flag surfaced to the dashboard so
 * the user knows whether "try again" is appropriate.
 */
export class LlmError extends Error {
  constructor(
    message: string,
    readonly retriable: boolean,
    readonly status?: number,
    /** Parsed Retry-After header (seconds), when the provider sent one. */
    readonly retryAfterSeconds?: number,
  ) {
    super(message);
    this.name = 'LlmError';
  }
}

/** Static per-provider wiring consumed by llm-client.ts. */
export interface LlmProviderConfig {
  provider: LlmProvider;
  /** OpenAI-compatible base URL; requests go to `${baseUrl}/chat/completions`. */
  baseUrl: string;
  /** Name of the env var holding the API key (read at call time). */
  envKey: string;
  /** Auth header name; defaults to "Authorization". */
  authHeader?: string;
  /** Auth value prefix; defaults to "Bearer ". */
  authPrefix?: string;
  /**
   * Largest `temperature` the provider accepts; LlmRequest.temperatureRatio
   * is multiplied by this before it goes on the wire.
   */
  temperatureMax: number;
  /**
   * Extra body fields merged into every request (provider quirks). A function
   * receives the request's model, for quirks that differ by model family.
   */
  extraBody?:
    | Record<string, unknown>
    | ((model: string) => Record<string, unknown>);
  /**
   * Models that refuse a `temperature` field (Anthropic's Claude 5 family
   * answers 400 "`temperature` is deprecated for this model"): true → the
   * field is left out of the request entirely.
   */
  omitTemperature?: (model: string) => boolean;
}

/** One slot of a completeBatch() result, index-aligned with the input. */
export interface LlmBatchItem {
  result: LlmResult | null;
  error?: { message: string; retriable: boolean };
}

export interface LlmCallOptions {
  /** Retry attempts for retriable failures (429/5xx/network). Default 3. */
  maxAttempts?: number;
  /** Base backoff in ms (exponential, jittered). Default 1000. Tests pass 1. */
  baseBackoffMs?: number;
  /**
   * Per-attempt timeout in ms. Default: LLM_TIME_CAP seconds (45). Latency-
   * bound callers (the onboarding classifier) pass a tight cap.
   */
  timeoutMs?: number;
}

export interface LlmBatchOptions extends LlmCallOptions {
  /** Concurrent in-flight requests. Default 8. */
  concurrency?: number;
}

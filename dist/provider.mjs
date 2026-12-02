/**
 * agy-offload :: provider
 *
 * OpenAI-compatible chat completion client, cross-platform concurrency
 * semaphore, retry/fallback orchestration and a lightweight connectivity probe.
 *
 * Uses the global fetch + AbortSignal.timeout (Node 18+/24) — no native deps.
 */

import {
  isProviderConfigured,
  redactSecrets,
  resolveApiKey,
  validateBaseUrl,
} from './config.mjs';
import { estimateTokens } from './ledger.mjs';

const DEFAULT_TIMEOUT_MS = 60000;
const DEFAULT_MAX_CONCURRENCY = 4;
const RETRY_BACKOFF_MS = 800;

/* ------------------------------------------------------------------ *
 * Semaphore
 * ------------------------------------------------------------------ */

/**
 * Promise-based counting semaphore. Pure JS, identical behaviour on
 * Windows / macOS / Linux (no POSIX primitives, no native modules).
 *
 * @param {number} limit
 * @returns {{acquire: () => Promise<() => void>, run: (fn: Function) => Promise<any>, limit: number, active: number, pending: number}}
 */
export function createSemaphore(limit = 1) {
  const max = Math.max(1, Math.floor(Number(limit) || 1));
  let active = 0;
  const waiters = [];

  function acquire() {
    return new Promise((resolve) => {
      const grant = () => {
        active += 1;
        let released = false;
        const release = () => {
          if (released) return;
          released = true;
          active -= 1;
          const next = waiters.shift();
          if (next) next();
        };
        resolve(release);
      };

      if (active < max) grant();
      else waiters.push(grant);
    });
  }

  return {
    acquire,
    async run(fn) {
      const release = await acquire();
      try {
        return await fn();
      } finally {
        release();
      }
    },
    get limit() {
      return max;
    },
    get active() {
      return active;
    },
    get pending() {
      return waiters.length;
    },
  };
}

const sharedSemaphores = new Map();

/** Process-wide semaphore per concurrency limit. */
export function getSharedSemaphore(limit = DEFAULT_MAX_CONCURRENCY) {
  const key = Math.max(1, Math.floor(Number(limit) || DEFAULT_MAX_CONCURRENCY));
  let semaphore = sharedSemaphores.get(key);
  if (!semaphore) {
    semaphore = createSemaphore(key);
    sharedSemaphores.set(key, semaphore);
  }
  return semaphore;
}

/** Test helper: forget cached semaphores. */
export function resetSharedSemaphores() {
  sharedSemaphores.clear();
}

/* ------------------------------------------------------------------ *
 * Helpers
 * ------------------------------------------------------------------ */

function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function ensureFetch() {
  if (typeof fetch !== 'function') {
    throw new Error('Global fetch is unavailable: agy-offload requires Node.js 18 or newer.');
  }
}

function toPositiveInt(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

function intOrUndefined(value) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : undefined;
}

function buildHeaders(provider, apiKey, extra) {
  const headers = { 'Content-Type': 'application/json', Accept: 'application/json' };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  const merged = extra && typeof extra === 'object' ? extra : provider?.extraHeaders;
  if (merged && typeof merged === 'object') {
    for (const [key, value] of Object.entries(merged)) {
      if (typeof value === 'string' && key.trim()) headers[key.trim()] = value;
    }
  }
  return headers;
}

function extractText(choice) {
  if (!choice || typeof choice !== 'object') return '';
  const message = choice.message;
  if (message && typeof message === 'object') {
    const content = message.content;
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
      const parts = [];
      for (const part of content) {
        if (typeof part === 'string') parts.push(part);
        else if (part && typeof part === 'object') {
          if (typeof part.text === 'string') parts.push(part.text);
          else if (typeof part.content === 'string') parts.push(part.content);
        }
      }
      if (parts.length) return parts.join('');
    }
  }
  if (typeof choice.text === 'string') return choice.text;
  return '';
}

function wrapNetworkError(err, providerName, apiKey, timeoutMs, latencyMs) {
  const name = err && err.name ? err.name : '';
  const code = (err && err.code) || (err && err.cause && err.cause.code) || '';
  const timedOut =
    name === 'TimeoutError' ||
    name === 'AbortError' ||
    code === 'ABORT_ERR' ||
    code === 'UND_ERR_CONNECT_TIMEOUT' ||
    code === 'ETIMEDOUT';

  const label = providerName || 'provider';
  const message = timedOut
    ? `${label} request timed out after ${timeoutMs}ms.`
    : `${label} network error: ${redactSecrets(err && err.message ? err.message : String(err), [apiKey])}`;

  const wrapped = new Error(message);
  wrapped.name = timedOut ? 'ProviderTimeoutError' : 'ProviderNetworkError';
  wrapped.code = timedOut ? 'TIMEOUT' : 'NETWORK';
  wrapped.retryable = true;
  wrapped.provider = label;
  wrapped.latencyMs = latencyMs;
  if (err) wrapped.cause = err;
  return wrapped;
}

/* ------------------------------------------------------------------ *
 * Chat completion
 * ------------------------------------------------------------------ */

/**
 * POST {baseUrl}/chat/completions against an OpenAI-compatible endpoint.
 *
 * @param {object} provider { name, baseUrl, apiKey, apiKeyEnv, model, maxTokens?, temperature?, extraHeaders? }
 * @param {Array<{role: string, content: string}>} messages
 * @param {object} [options] { model, timeoutMs, temperature, maxTokens, responseFormat, extraHeaders, includeRaw }
 * @returns {Promise<{text: string, promptTokens: number, completionTokens: number, totalTokens: number, model: string, latencyMs: number, provider: string, fallbackUsed: boolean}>}
 */
export async function callChatCompletion(provider, messages, options = {}) {
  ensureFetch();

  if (!provider || typeof provider !== 'object') {
    throw new Error('callChatCompletion requires a provider object.');
  }

  const baseUrl = validateBaseUrl(provider.baseUrl);
  const model = String(options.model || provider.model || '').trim();
  if (!model) {
    throw new Error(
      `No model configured for provider "${provider.name || 'primary'}". Set one via setup or AGY_OFFLOAD_MODEL.`,
    );
  }
  if (!Array.isArray(messages) || messages.length === 0) {
    throw new Error('callChatCompletion requires a non-empty messages array.');
  }

  const apiKey = resolveApiKey(provider);
  const timeoutMs = toPositiveInt(options.timeoutMs ?? provider.timeoutMs, DEFAULT_TIMEOUT_MS);

  const temperatureValue =
    options.temperature !== undefined ? Number(options.temperature) : Number(provider.temperature);
  const temperature = Number.isFinite(temperatureValue) ? temperatureValue : 0.2;

  const maxTokensValue =
    options.maxTokens !== undefined ? options.maxTokens : provider.maxTokens;
  const maxTokens = intOrUndefined(maxTokensValue);

  const body = { model, messages, temperature };
  if (maxTokens && maxTokens > 0) body.max_tokens = maxTokens;

  const responseFormat = options.responseFormat ?? provider.responseFormat;
  if (responseFormat !== undefined && responseFormat !== null && responseFormat !== '') {
    body.response_format =
      typeof responseFormat === 'string' ? { type: responseFormat } : responseFormat;
  }

  const headers = buildHeaders(provider, apiKey, options.extraHeaders);
  const url = `${baseUrl}/chat/completions`;
  const started = Date.now();

  let response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    throw wrapNetworkError(
      err,
      provider.name || 'provider',
      apiKey,
      timeoutMs,
      Date.now() - started,
    );
  }

  const latencyMs = Date.now() - started;

  if (!response.ok) {
    let detail = '';
    try {
      detail = (await response.text()).slice(0, 800);
    } catch {
      /* ignore body read failure */
    }
    const label = provider.name || 'provider';
    const httpError = new Error(
      `${label} HTTP ${response.status}${detail ? `: ${redactSecrets(detail, [apiKey])}` : ''}`,
    );
    httpError.name = 'ProviderHttpError';
    httpError.status = response.status;
    httpError.code = `HTTP_${response.status}`;
    httpError.retryable = response.status === 429 || response.status >= 500;
    httpError.provider = label;
    httpError.latencyMs = latencyMs;
    throw httpError;
  }

  let data;
  try {
    data = await response.json();
  } catch (err) {
    const parseError = new Error(
      `${provider.name || 'provider'} returned invalid JSON: ${redactSecrets(
        err && err.message ? err.message : String(err),
        [apiKey],
      )}`,
    );
    parseError.name = 'ProviderResponseError';
    parseError.code = 'BAD_JSON';
    parseError.retryable = false;
    throw parseError;
  }

  const choice = Array.isArray(data && data.choices) ? data.choices[0] : null;
  const text = extractText(choice);
  const usage = (data && data.usage) || {};

  const promptTokens = intOrUndefined(usage.prompt_tokens) ?? estimateTokens(JSON.stringify(messages));
  const completionTokens = intOrUndefined(usage.completion_tokens) ?? estimateTokens(text);
  const totalTokens = intOrUndefined(usage.total_tokens) ?? promptTokens + completionTokens;

  const result = {
    text,
    promptTokens,
    completionTokens,
    totalTokens,
    model: (data && typeof data.model === 'string' && data.model) || model,
    latencyMs,
    provider: provider.name || 'primary',
    fallbackUsed: false,
  };

  if (options.includeRaw === true) result.raw = data;

  return result;
}

/* ------------------------------------------------------------------ *
 * Fallback orchestration
 * ------------------------------------------------------------------ */

/**
 * Call the primary provider (with limited retries) and fall back automatically.
 *
 * @param {object} config loaded config ({ primary, fallback, maxConcurrency, timeoutMs })
 * @param {Array} messages
 * @param {object} [options] { retries = 1, timeoutMs, semaphore, ...callChatCompletion options }
 * @returns {Promise<object>} chat completion result with provider + fallbackUsed
 */
export async function callWithFallback(config, messages, options = {}) {
  const cfg = config && typeof config === 'object' ? config : {};
  const primary = cfg.primary;

  if (!isProviderConfigured(primary)) {
    throw new Error(
      'agy-offload is not configured: no primary provider. Run `node dist/setup.mjs` or set AGY_OFFLOAD_BASE_URL / AGY_OFFLOAD_API_KEY / AGY_OFFLOAD_MODEL.',
    );
  }

  const retries = Number.isFinite(Number(options.retries))
    ? Math.max(0, Math.floor(Number(options.retries)))
    : 1;
  const concurrency = toPositiveInt(cfg.maxConcurrency, DEFAULT_MAX_CONCURRENCY);
  const timeoutMs = toPositiveInt(options.timeoutMs ?? cfg.timeoutMs, DEFAULT_TIMEOUT_MS);
  const semaphore = options.semaphore || getSharedSemaphore(concurrency);

  const release = await semaphore.acquire();
  try {
    let primaryError = null;

    for (let attempt = 0; attempt <= retries; attempt += 1) {
      try {
        const result = await callChatCompletion(primary, messages, { ...options, timeoutMs });
        return { ...result, provider: primary.name || 'primary', fallbackUsed: false };
      } catch (err) {
        primaryError = err;
        const canRetry = Boolean(err && err.retryable === true) && attempt < retries;
        if (!canRetry) break;
        await sleep(RETRY_BACKOFF_MS * (attempt + 1));
      }
    }

    if (isProviderConfigured(cfg.fallback)) {
      try {
        const result = await callChatCompletion(cfg.fallback, messages, { ...options, timeoutMs });
        return {
          ...result,
          provider: cfg.fallback.name || 'fallback',
          fallbackUsed: true,
        };
      } catch (fallbackError) {
        const combined = new Error(
          `Primary provider failed (${primaryError ? primaryError.message : 'unknown error'}) and fallback also failed (${fallbackError ? fallbackError.message : 'unknown error'}).`,
        );
        combined.name = 'ProviderFallbackError';
        combined.code = 'FALLBACK_FAILED';
        combined.primaryError = primaryError;
        combined.fallbackError = fallbackError;
        throw combined;
      }
    }

    throw primaryError;
  } finally {
    release();
  }
}

/* ------------------------------------------------------------------ *
 * Connectivity probe
 * ------------------------------------------------------------------ */

/**
 * GET {baseUrl}/models to verify connectivity + auth.
 * Never throws for HTTP/network problems — returns a structured result so
 * setup.mjs can render a friendly message.
 *
 * @param {object} provider
 * @param {number} [timeoutMs]
 * @returns {Promise<{ok: boolean, status: number, latencyMs: number, models: string[], baseUrl: string, error?: string}>}
 */
export async function probeProvider(provider, timeoutMs = 10000) {
  ensureFetch();

  const baseUrl = validateBaseUrl(provider && provider.baseUrl);
  const apiKey = resolveApiKey(provider);
  const timeout = toPositiveInt(timeoutMs, 10000);
  const headers = buildHeaders(provider, apiKey);
  delete headers['Content-Type'];

  const started = Date.now();
  try {
    const response = await fetch(`${baseUrl}/models`, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(timeout),
    });
    const latencyMs = Date.now() - started;

    if (!response.ok) {
      let detail = '';
      try {
        detail = (await response.text()).slice(0, 400);
      } catch {
        /* ignore */
      }
      return {
        ok: false,
        status: response.status,
        latencyMs,
        models: [],
        baseUrl,
        error: redactSecrets(detail || `HTTP ${response.status}`, [apiKey]),
      };
    }

    let data = null;
    try {
      data = await response.json();
    } catch {
      /* non-JSON body is fine for a connectivity probe */
    }

    let models = [];
    if (data && Array.isArray(data.data)) {
      models = data.data
        .map((entry) => (entry && typeof entry === 'object' ? entry.id : entry))
        .filter((id) => typeof id === 'string' && id);
    } else if (data && Array.isArray(data.models)) {
      models = data.models
        .map((entry) => {
          if (typeof entry === 'string') return entry;
          if (entry && typeof entry === 'object') return entry.name || entry.model || entry.id;
          return null;
        })
        .filter((id) => typeof id === 'string' && id);
    }

    return { ok: true, status: response.status, latencyMs, models, baseUrl };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      latencyMs: Date.now() - started,
      models: [],
      baseUrl,
      error: redactSecrets(err && err.message ? err.message : String(err), [apiKey]),
    };
  }
}

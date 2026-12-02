/**
 * agy-offload :: config
 *
 * Zero-dependency configuration loader for the agy-offload core engine.
 * Handles preset discovery, base URL validation, secret redaction and
 * atomic config persistence (JSON, 0o600 on POSIX).
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const REDACTED = '[REDACTED]';

/** Well-known OpenAI-compatible providers. */
export const PROVIDER_PRESETS = Object.freeze({
  deepseek: {
    label: 'DeepSeek Official',
    baseUrl: 'https://api.deepseek.com/v1',
    model: 'deepseek-chat',
  },
  siliconflow: {
    label: 'SiliconFlow (硅基流动)',
    baseUrl: 'https://api.siliconflow.cn/v1',
    model: 'deepseek-ai/DeepSeek-V3',
  },
  openrouter: {
    label: 'OpenRouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    model: 'deepseek/deepseek-chat',
  },
  ollama: {
    label: 'Ollama (Local Free)',
    baseUrl: 'http://127.0.0.1:11434/v1',
    model: 'qwen2.5-coder:14b',
    noKeyRequired: true,
  },
  custom: {
    label: 'Custom OpenAI-Compatible',
    baseUrl: '',
    model: '',
  },
});

/** Defaults used when no config file exists yet. */
export const DEFAULT_CONFIG = Object.freeze({
  primary: null,
  fallback: null,
  maxConcurrency: 4,
  timeoutMs: 60000,
  maxFileBytes: 256000,
  maxTotalBytes: 1200000,
});

/** Hosts allowed to use plain http:// (never send keys in the clear otherwise). */
export const LOCAL_HOSTNAMES = Object.freeze(['localhost', '127.0.0.1', '[::1]']);

const ENV_KEYS = Object.freeze({
  primary: {
    baseUrl: 'AGY_OFFLOAD_BASE_URL',
    apiKey: 'AGY_OFFLOAD_API_KEY',
    model: 'AGY_OFFLOAD_MODEL',
  },
  fallback: {
    baseUrl: 'AGY_OFFLOAD_FALLBACK_BASE_URL',
    apiKey: 'AGY_OFFLOAD_FALLBACK_API_KEY',
    model: 'AGY_OFFLOAD_FALLBACK_MODEL',
  },
});

/* ------------------------------------------------------------------ *
 * Paths
 * ------------------------------------------------------------------ */

/** Resolve the config file path (env override wins). */
export function getConfigPath(customPath) {
  if (customPath) return customPath;
  const fromEnv = process.env.AGY_OFFLOAD_CONFIG;
  if (fromEnv && fromEnv.trim()) return fromEnv.trim();
  return path.join(os.homedir(), '.gemini', 'config', 'agy-offload.json');
}

/** Resolve the ledger file path (env override wins). */
export function getLedgerPath(customPath) {
  if (customPath) return customPath;
  const fromEnv = process.env.AGY_OFFLOAD_LEDGER;
  if (fromEnv && fromEnv.trim()) return fromEnv.trim();
  return path.join(os.homedir(), '.gemini', 'config', 'agy-offload-ledger.jsonl');
}

/* ------------------------------------------------------------------ *
 * Secrets
 * ------------------------------------------------------------------ */

/**
 * Mask known secret values plus common token shapes in arbitrary text.
 * Never throws; always returns a string.
 *
 * @param {unknown} text
 * @param {string[]|string} [secrets]
 * @returns {string}
 */
export function redactSecrets(text, secrets = []) {
  if (text === undefined || text === null) return '';
  let out = typeof text === 'string' ? text : String(text);

  const list = Array.isArray(secrets)
    ? secrets
    : typeof secrets === 'string'
      ? [secrets]
      : [];

  for (const candidate of list) {
    if (typeof candidate !== 'string') continue;
    const secret = candidate.trim();
    if (secret.length < 6) continue;
    out = out.split(secret).join(REDACTED);
  }

  // sk-... style API keys
  out = out.replace(/sk-[A-Za-z0-9_-]{12,}/g, REDACTED);
  // Bearer tokens
  out = out.replace(/\b(Bearer)\s+[A-Za-z0-9._~+/=-]{8,}/gi, `$1 ${REDACTED}`);

  return out;
}

/* ------------------------------------------------------------------ *
 * URL validation
 * ------------------------------------------------------------------ */

/**
 * Validate an OpenAI-compatible base URL.
 *
 * Rules:
 *  - must be an absolute, parseable URL
 *  - no embedded credentials, query string or hash
 *  - https: allowed for any host; http: only for localhost / 127.0.0.1 / [::1]
 *
 * @param {string} rawUrl
 * @returns {string} normalized URL (no trailing slash)
 */
export function validateBaseUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    throw new Error('baseUrl is required (for example https://api.deepseek.com/v1).');
  }

  const trimmed = rawUrl.trim();
  let url;
  try {
    url = new URL(trimmed);
  } catch {
    throw new Error(`Invalid baseUrl "${redactSecrets(trimmed)}": not a valid absolute URL.`);
  }

  if (url.username || url.password) {
    throw new Error(
      `Invalid baseUrl "${redactSecrets(trimmed)}": credentials must not be embedded in the URL (use apiKey / apiKeyEnv instead).`,
    );
  }
  if (url.search) {
    throw new Error(`Invalid baseUrl "${redactSecrets(trimmed)}": query strings are not supported.`);
  }
  if (url.hash) {
    throw new Error(`Invalid baseUrl "${redactSecrets(trimmed)}": URL fragments are not supported.`);
  }

  const protocol = url.protocol.toLowerCase();
  if (protocol === 'http:') {
    const host = url.hostname.toLowerCase();
    if (!LOCAL_HOSTNAMES.includes(host)) {
      throw new Error(
        `Invalid baseUrl "${redactSecrets(trimmed)}": plain http:// is only allowed for localhost, 127.0.0.1 or [::1].`,
      );
    }
  } else if (protocol !== 'https:') {
    throw new Error(
      `Invalid baseUrl "${redactSecrets(trimmed)}": unsupported protocol "${url.protocol}" (use https://, or http:// for localhost only).`,
    );
  }

  const pathname = url.pathname.replace(/\/+$/, '');
  return `${url.origin}${pathname}`;
}

/* ------------------------------------------------------------------ *
 * Small helpers
 * ------------------------------------------------------------------ */

function asString(value) {
  return typeof value === 'string' ? value : '';
}

function toPositiveInt(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

function toOptionalPositiveInt(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : undefined;
}

function toOptionalNumber(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : undefined;
}

function plainHeaders(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out = {};
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value === 'string' && key.trim()) out[key.trim()] = value;
  }
  return Object.keys(out).length ? out : undefined;
}

/**
 * Resolve the effective API key for a provider entry.
 * Direct `apiKey` wins, then `apiKeyEnv` looked up in process.env.
 */
export function resolveApiKey(provider) {
  if (!provider || typeof provider !== 'object') return '';
  const direct = asString(provider.apiKey).trim();
  if (direct) return direct;
  const envName = asString(provider.apiKeyEnv).trim();
  if (envName) {
    const fromEnv = process.env[envName];
    if (typeof fromEnv === 'string') return fromEnv.trim();
  }
  return '';
}

/** A provider is "configured" once it has a base URL. */
export function isProviderConfigured(provider) {
  return Boolean(provider && typeof provider === 'object' && asString(provider.baseUrl).trim());
}

function normalizeProvider(raw, fallbackName) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;

  const declaredName = asString(raw.name).trim();
  const presetName = asString(raw.preset).trim() || declaredName || fallbackName;
  const preset = Object.prototype.hasOwnProperty.call(PROVIDER_PRESETS, presetName)
    ? PROVIDER_PRESETS[presetName]
    : null;

  const baseUrl = asString(raw.baseUrl).trim() || (preset ? preset.baseUrl : '');
  const model = asString(raw.model).trim() || (preset ? preset.model : '');
  const apiKeyEnv = asString(raw.apiKeyEnv).trim();
  const apiKeyRaw = asString(raw.apiKey);

  const nothingSet = !baseUrl && !model && !apiKeyRaw.trim() && !apiKeyEnv;
  if (nothingSet) return null;

  const provider = {
    name: declaredName || presetName,
    label: asString(raw.label).trim() || (preset ? preset.label : ''),
    baseUrl,
    apiKey: apiKeyRaw,
    apiKeyEnv,
    model,
  };

  const maxTokens = toOptionalPositiveInt(raw.maxTokens);
  if (maxTokens !== undefined) provider.maxTokens = maxTokens;

  const temperature = toOptionalNumber(raw.temperature);
  if (temperature !== undefined) provider.temperature = temperature;

  const extraHeaders = plainHeaders(raw.extraHeaders);
  if (extraHeaders) provider.extraHeaders = extraHeaders;

  const noKeyRequired = raw.noKeyRequired ?? (preset ? preset.noKeyRequired : undefined);
  if (noKeyRequired !== undefined) provider.noKeyRequired = Boolean(noKeyRequired);

  if (preset) provider.preset = presetName;

  // Resolve the concrete key (apiKey or apiKeyEnv) for immediate use.
  provider.apiKey = resolveApiKey(provider);

  return provider;
}

function applyEnvOverrides(provider, kind) {
  const keys = ENV_KEYS[kind];
  if (!keys) return provider;

  const envBaseUrl = (process.env[keys.baseUrl] || '').trim();
  const envApiKey = (process.env[keys.apiKey] || '').trim();
  const envModel = (process.env[keys.model] || '').trim();

  if (!envBaseUrl && !envApiKey && !envModel) return provider;

  const merged = {
    ...(provider && typeof provider === 'object' ? provider : {}),
    baseUrl: envBaseUrl || (provider ? provider.baseUrl : ''),
    apiKey: envApiKey || (provider ? provider.apiKey : ''),
    model: envModel || (provider ? provider.model : ''),
  };
  if (!merged.name) merged.name = kind;

  return normalizeProvider(merged, kind);
}

function validateProviderUrls(config) {
  for (const kind of ['primary', 'fallback']) {
    const provider = config[kind];
    if (!provider) continue;
    if (!provider.baseUrl) {
      throw new Error(
        `Provider "${kind}" is missing a baseUrl. Run setup again or set ${ENV_KEYS[kind].baseUrl}.`,
      );
    }
    try {
      provider.baseUrl = validateBaseUrl(provider.baseUrl);
    } catch (err) {
      throw new Error(`Provider "${kind}": ${err.message}`);
    }
  }
  return config;
}

/* ------------------------------------------------------------------ *
 * load / save
 * ------------------------------------------------------------------ */

/**
 * Load configuration from disk, merged with env overrides.
 *
 * @param {string} [customPath]
 * @returns {object} normalized config
 */
export function loadConfig(customPath) {
  const filePath = getConfigPath(customPath);

  let raw = null;
  try {
    const text = fs.readFileSync(filePath, 'utf8');
    if (text.trim()) raw = JSON.parse(text);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      raw = null;
    } else if (err instanceof SyntaxError) {
      throw new Error(`Config file ${filePath} is not valid JSON: ${err.message}`);
    } else {
      throw new Error(`Unable to read config file ${filePath}: ${err.message}`);
    }
  }

  const disk = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const config = { ...DEFAULT_CONFIG, ...disk };

  config.maxConcurrency = toPositiveInt(config.maxConcurrency, DEFAULT_CONFIG.maxConcurrency);
  config.timeoutMs = toPositiveInt(config.timeoutMs, DEFAULT_CONFIG.timeoutMs);
  config.maxFileBytes = toPositiveInt(config.maxFileBytes, DEFAULT_CONFIG.maxFileBytes);
  config.maxTotalBytes = toPositiveInt(config.maxTotalBytes, DEFAULT_CONFIG.maxTotalBytes);

  config.primary = applyEnvOverrides(normalizeProvider(config.primary, 'primary'), 'primary');
  config.fallback = applyEnvOverrides(normalizeProvider(config.fallback, 'fallback'), 'fallback');

  return validateProviderUrls(config);
}

/**
 * Persist configuration atomically (temp file + rename), 0o600 on POSIX.
 *
 * @param {object} config
 * @param {string} [customPath]
 * @returns {string} path written
 */
export function saveConfig(config, customPath) {
  const filePath = getConfigPath(customPath);

  // Refuse to persist an obviously broken base URL.
  if (config && typeof config === 'object') {
    for (const kind of ['primary', 'fallback']) {
      const provider = config[kind];
      if (!provider || typeof provider !== 'object') continue;
      const baseUrl = asString(provider.baseUrl).trim();
      if (baseUrl) validateBaseUrl(baseUrl);
    }
  }

  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });

  const payload = `${JSON.stringify(config ?? {}, null, 2)}\n`;
  const tmpPath = path.join(
    dir,
    `.${path.basename(filePath)}.${process.pid}.${Date.now()}.tmp`,
  );

  fs.writeFileSync(tmpPath, payload, { encoding: 'utf8', mode: 0o600 });

  try {
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      /* ignore cleanup failure */
    }
    throw new Error(`Unable to write config file ${filePath}: ${err.message}`);
  }

  if (process.platform !== 'win32') {
    try {
      fs.chmodSync(filePath, 0o600);
    } catch {
      /* best effort on exotic filesystems */
    }
  }

  return filePath;
}

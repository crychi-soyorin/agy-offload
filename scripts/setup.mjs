#!/usr/bin/env node
/**
 * agy-offload :: setup
 *
 * Cross-platform configurator CLI (interactive wizard + non-interactive flags).
 * Writes ~/.gemini/config/agy-offload.json (0o600 on POSIX) via saveConfig().
 *
 * Examples:
 *   node scripts/setup.mjs
 *   node scripts/setup.mjs --preset deepseek --api-key sk-xxx
 *   node scripts/setup.mjs --preset ollama --skip-probe
 *   node scripts/setup.mjs --preset siliconflow --api-key-env SILICONFLOW_API_KEY --model deepseek-ai/DeepSeek-V3
 *   node scripts/setup.mjs --show
 */

import fs from 'node:fs';
import process from 'node:process';
import readline from 'node:readline/promises';

import {
  DEFAULT_CONFIG,
  PROVIDER_PRESETS,
  getConfigPath,
  getLedgerPath,
  redactSecrets,
  resolveApiKey,
  saveConfig,
  validateBaseUrl,
} from '../dist/config.mjs';
import { probeProvider } from '../dist/provider.mjs';

const PRESET_NAMES = Object.keys(PROVIDER_PRESETS);

const VALUE_FLAGS = new Set([
  'preset',
  'base-url',
  'api-key',
  'api-key-env',
  'model',
  'fallback-preset',
  'fallback-base-url',
  'fallback-api-key',
  'fallback-api-key-env',
  'fallback-model',
  'concurrency',
  'timeout',
  'config',
]);

const BOOLEAN_FLAGS = new Set(['skip-probe', 'show', 'help']);

/* ------------------------------------------------------------------ *
 * CLI parsing
 * ------------------------------------------------------------------ */

function parseArgs(argv) {
  const flags = {};

  for (let index = 0; index < argv.length; index += 1) {
    const raw = argv[index];
    if (!raw.startsWith('--')) {
      throw new Error(`Unexpected argument "${raw}". Options start with --.`);
    }

    let name = raw.slice(2);
    let value;

    const eq = name.indexOf('=');
    if (eq !== -1) {
      value = name.slice(eq + 1);
      name = name.slice(0, eq);
    }

    if (BOOLEAN_FLAGS.has(name)) {
      if (value !== undefined) {
        flags[name] = !/^(false|0|no)$/i.test(value.trim());
      } else {
        flags[name] = true;
      }
      continue;
    }

    if (!VALUE_FLAGS.has(name)) {
      throw new Error(`Unknown option "--${name}". Run with --help to see the supported options.`);
    }

    if (value === undefined) {
      const next = argv[index + 1];
      if (next === undefined || next.startsWith('--')) {
        throw new Error(`Option "--${name}" requires a value.`);
      }
      value = next;
      index += 1;
    }
    flags[name] = value.trim();
  }

  return flags;
}

function printHelp() {
  const presets = PRESET_NAMES.map((name) => {
    const preset = PROVIDER_PRESETS[name];
    return `    ${name.padEnd(13)} ${preset.baseUrl || '(you provide --base-url)'}  ·  ${preset.model || '(you provide --model)'}`;
  }).join('\n');

  process.stdout.write(
    [
      'agy-offload setup — configure your offload provider',
      '',
      'Usage:',
      '  node scripts/setup.mjs                       # interactive wizard',
      '  node scripts/setup.mjs --preset deepseek --api-key sk-...',
      '  node scripts/setup.mjs --show                # print current config (keys masked)',
      '',
      'Options:',
      '  --preset <name>              Provider preset (see list below)',
      '  --base-url <url>             OpenAI-compatible base URL (https, or http for localhost)',
      '  --api-key <key>              API key stored in the config file (0o600 on POSIX)',
      '  --api-key-env <ENV>          Read the API key from an environment variable instead',
      '  --model <model>              Model id, e.g. deepseek-chat',
      '  --concurrency <n>            Max parallel offload requests (default 4)',
      '  --timeout <ms>               Per-request timeout in ms (default 60000)',
      '  --fallback-preset <name>     Optional fallback provider preset',
      '  --fallback-base-url <url>    Fallback base URL',
      '  --fallback-api-key <key>     Fallback API key',
      '  --fallback-model <model>     Fallback model id',
      '  --skip-probe                 Do not call GET /models after saving',
      '  --config <path>              Use a custom config file path',
      '  --show                       Print the effective config and exit',
      '  --help                       Show this help',
      '',
      'Presets:',
      presets,
      '',
      `Config file: ${getConfigPath()}`,
      `Ledger file: ${getLedgerPath()}`,
      '',
    ].join('\n'),
  );
}

/* ------------------------------------------------------------------ *
 * Config helpers
 * ------------------------------------------------------------------ */

function maskSecret(value) {
  const text = String(value ?? '').trim();
  if (!text) return '(none)';
  if (text.length <= 8) return `${text.slice(0, 2)}${'*'.repeat(Math.max(3, text.length - 2))}`;
  return `${text.slice(0, 4)}...${text.slice(-4)} (${text.length} chars)`;
}

function printableConfig(config) {
  const view = { ...(config || {}) };
  for (const kind of ['primary', 'fallback']) {
    const provider = view[kind];
    if (!provider || typeof provider !== 'object') continue;
    view[kind] = { ...provider, apiKey: maskSecret(provider.apiKey) };
  }
  return view;
}

function readRawConfig(configPath) {
  const filePath = getConfigPath(configPath);
  try {
    const text = fs.readFileSync(filePath, 'utf8');
    if (!text.trim()) return { path: filePath, exists: true, data: {} };
    const parsed = JSON.parse(text);
    const data = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    return { path: filePath, exists: true, data };
  } catch (err) {
    if (err && err.code === 'ENOENT') return { path: filePath, exists: false, data: {} };
    if (err instanceof SyntaxError) {
      throw new Error(`Config file ${filePath} is not valid JSON (${err.message}). Fix or delete it.`);
    }
    throw new Error(`Unable to read ${filePath}: ${err.message}`);
  }
}

function presetOf(name) {
  const key = String(name || '').trim();
  if (!key) return null;
  if (!Object.prototype.hasOwnProperty.call(PROVIDER_PRESETS, key)) {
    throw new Error(`Unknown preset "${key}". Valid presets: ${PRESET_NAMES.join(', ')}.`);
  }
  return { name: key, ...PROVIDER_PRESETS[key] };
}

function normalizeExistingProvider(raw, kind) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out = {};
  for (const field of [
    'name',
    'label',
    'preset',
    'baseUrl',
    'model',
    'apiKey',
    'apiKeyEnv',
    'maxTokens',
    'temperature',
    'extraHeaders',
    'noKeyRequired',
  ]) {
    if (raw[field] !== undefined && raw[field] !== null && raw[field] !== '') out[field] = raw[field];
  }
  if (!out.name) out.name = kind;
  return Object.keys(out).length > 1 || out.baseUrl ? out : null;
}

/**
 * Merge flag values over an existing provider entry.
 * Returns null when nothing at all is configured for that slot.
 */
function mergeProvider(kind, flags, existingRaw) {
  const prefix = kind === 'fallback' ? 'fallback-' : '';
  const read = (name) => flags[`${prefix}${name}`];

  const presetName = read('preset');
  const baseUrlFlag = read('base-url');
  const apiKeyFlag = read('api-key');
  const apiKeyEnvFlag = read('api-key-env');
  const modelFlag = read('model');

  const touches =
    presetName !== undefined ||
    baseUrlFlag !== undefined ||
    apiKeyFlag !== undefined ||
    apiKeyEnvFlag !== undefined ||
    modelFlag !== undefined;

  const existing = normalizeExistingProvider(existingRaw, kind);
  if (!touches) return existing;

  const preset = presetName ? presetOf(presetName) : null;
  const base = existing || {};

  const baseUrl = baseUrlFlag || (preset ? preset.baseUrl : base.baseUrl) || '';
  const model = modelFlag || (preset ? preset.model : base.model) || '';

  if (!baseUrl) {
    throw new Error(
      `Provider "${kind}" has no baseUrl. Pass --${prefix}base-url <url> or pick a preset with --${prefix}preset.`,
    );
  }

  const provider = {
    name: base.name || (preset ? preset.name : kind),
    label: (preset && preset.label) || base.label || '',
    baseUrl,
    model,
    apiKey: apiKeyFlag !== undefined ? apiKeyFlag : base.apiKey || '',
    apiKeyEnv: apiKeyEnvFlag !== undefined ? apiKeyEnvFlag : base.apiKeyEnv || '',
  };

  if (preset) provider.preset = preset.name;
  else if (base.preset) provider.preset = base.preset;

  const noKeyRequired = base.noKeyRequired ?? (preset ? preset.noKeyRequired : undefined);
  if (noKeyRequired !== undefined) provider.noKeyRequired = Boolean(noKeyRequired);

  if (base.maxTokens !== undefined) provider.maxTokens = base.maxTokens;
  if (base.temperature !== undefined) provider.temperature = base.temperature;
  if (base.extraHeaders !== undefined) provider.extraHeaders = base.extraHeaders;

  if (!provider.label) delete provider.label;
  if (!provider.model) delete provider.model;
  if (!provider.apiKey) delete provider.apiKey;
  if (!provider.apiKeyEnv) delete provider.apiKeyEnv;

  return provider;
}

function assertUsableProvider(provider, kind) {
  if (!provider) return;
  provider.baseUrl = validateBaseUrl(provider.baseUrl);
  const key = resolveApiKey(provider);
  if (!key && provider.noKeyRequired !== true) {
    process.stderr.write(
      `! Provider "${kind}" has no API key (neither apiKey nor apiKeyEnv resolves). Local proxies are fine; hosted APIs will fail with 401.\n`,
    );
  }
}

async function probeAndReport(provider, kind, skipProbe) {
  if (!provider) return true;
  if (skipProbe) {
    process.stdout.write(`· ${kind}: probe skipped (--skip-probe)\n`);
    return true;
  }

  process.stdout.write(`· ${kind}: probing ${provider.baseUrl}/models ... `);
  let result;
  try {
    result = await probeProvider(provider, 12000);
  } catch (err) {
    process.stdout.write(`error (${redactSecrets(err.message)})\n`);
    return false;
  }

  if (result.ok) {
    process.stdout.write(`ok (${result.latencyMs}ms, ${result.models.length} model(s))\n`);
    const wanted = String(provider.model || '').trim();
    if (wanted && result.models.length && !result.models.includes(wanted)) {
      const hints = result.models
        .filter((id) => id.toLowerCase().includes(wanted.toLowerCase().split('/').pop().slice(0, 6)))
        .slice(0, 3);
      process.stdout.write(
        `  ! model "${wanted}" is not in the returned list.${hints.length ? ` Did you mean: ${hints.join(', ')}?` : ''}\n`,
      );
    }
    return true;
  }

  process.stdout.write(`failed (${result.status ? `HTTP ${result.status} ` : ''}${result.error || 'no response'})\n`);
  return false;
}

function printConfig(view, path) {
  process.stdout.write(`\nConfig file: ${path}\n`);
  process.stdout.write(`${JSON.stringify(printableConfig(view), null, 2)}\n`);
}

/* ------------------------------------------------------------------ *
 * Interactive wizard
 * ------------------------------------------------------------------ */

async function runInteractive(flags, base, configPath) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const ask = async (label, defaultValue) => {
    const suffix = defaultValue ? ` [${defaultValue}]` : '';
    const answer = (await rl.question(`? ${label}${suffix}: `)).trim();
    return answer || defaultValue || '';
  };
  const yes = (value) => /^(y|yes|1|true)$/i.test(String(value || '').trim());

  try {
    process.stdout.write('\n=== agy-offload setup ===\n\nAvailable presets:\n');
    for (const name of PRESET_NAMES) {
      const preset = PROVIDER_PRESETS[name];
      process.stdout.write(
        `  ${name.padEnd(13)} ${preset.label}\n      ${preset.baseUrl || '(custom URL)'}  ·  ${preset.model || '(custom model)'}\n`,
      );
    }
    process.stdout.write('\n');

    const existingPrimary = base.primary || {};
    const presetName = await ask(
      `Preset (${PRESET_NAMES.join('/')})`,
      existingPrimary.preset || (existingPrimary.baseUrl ? 'custom' : 'deepseek'),
    );
    const preset = presetOf(presetName);

    const baseUrl = await ask('Base URL', existingPrimary.baseUrl || preset.baseUrl || '');
    const model = await ask('Model', existingPrimary.model || preset.model || '');

    let apiKey = existingPrimary.apiKey || '';
    if (preset.noKeyRequired) {
      process.stdout.write('· This preset runs locally and needs no API key.\n');
      apiKey = '';
    } else {
      const entered = await ask(
        existingPrimary.apiKey
          ? `API key (blank keeps ${maskSecret(existingPrimary.apiKey)})`
          : 'API key (blank = read from env later)',
        '',
      );
      if (entered) apiKey = entered;
    }

    const apiKeyEnv = await ask('Or read the key from env var (optional)', existingPrimary.apiKeyEnv || '');
    const concurrencyRaw = await ask('Max parallel requests', String(base.maxConcurrency || 4));

    base.primary = {
      name: existingPrimary.name || presetName,
      label: preset.label,
      baseUrl: validateBaseUrl(baseUrl),
      model,
      apiKey,
      apiKeyEnv,
      preset: presetName,
    };
    if (preset.noKeyRequired) base.primary.noKeyRequired = true;
    if (!base.primary.apiKey) delete base.primary.apiKey;
    if (!base.primary.apiKeyEnv) delete base.primary.apiKeyEnv;
    if (!base.primary.model) delete base.primary.model;

    base.maxConcurrency = Number(concurrencyRaw) > 0 ? Math.floor(Number(concurrencyRaw)) : 4;

    const wantsFallback = yes(await ask('Configure a fallback provider? (y/N)', base.fallback ? 'y' : 'n'));
    if (wantsFallback) {
      const fallbackPresetName = await ask(
        `Fallback preset (${PRESET_NAMES.join('/')})`,
        (base.fallback && base.fallback.preset) || 'siliconflow',
      );
      const fallbackPreset = presetOf(fallbackPresetName);
      const fallbackBaseUrl = await ask(
        'Fallback base URL',
        (base.fallback && base.fallback.baseUrl) || fallbackPreset.baseUrl || '',
      );
      const fallbackModel = await ask(
        'Fallback model',
        (base.fallback && base.fallback.model) || fallbackPreset.model || '',
      );
      const fallbackKey = await ask(
        `Fallback API key${base.fallback && base.fallback.apiKey ? ` (blank keeps ${maskSecret(base.fallback.apiKey)})` : ' (optional)'}`,
        '',
      );

      base.fallback = {
        name: fallbackPresetName,
        label: fallbackPreset.label,
        baseUrl: validateBaseUrl(fallbackBaseUrl),
        model: fallbackModel,
        apiKey: fallbackKey || (base.fallback && base.fallback.apiKey) || '',
        preset: fallbackPresetName,
      };
      if (!base.fallback.apiKey) delete base.fallback.apiKey;
      if (!base.fallback.model) delete base.fallback.model;
    }

    return base;
  } finally {
    rl.close();
  }
}

/* ------------------------------------------------------------------ *
 * Main
 * ------------------------------------------------------------------ */

async function main(argv) {
  let flags;
  try {
    flags = parseArgs(argv);
  } catch (err) {
    process.stderr.write(`\n! ${err.message}\n\n`);
    printHelp();
    return 1;
  }

  if (flags.help) {
    printHelp();
    return 0;
  }

  const configPath = flags.config;

  if (flags.show) {
    try {
      const { data, path: filePath, exists } = readRawConfig(configPath);
      if (!exists) {
        process.stdout.write(`\nNo config file yet at ${filePath}.\nRun: node scripts/setup.mjs\n\n`);
        return 0;
      }
      printConfig({ ...DEFAULT_CONFIG, ...data }, filePath);
      process.stdout.write(`Ledger: ${getLedgerPath()}\n\n`);
      return 0;
    } catch (err) {
      process.stderr.write(`\n! ${err.message}\n\n`);
      return 1;
    }
  }

  let raw;
  try {
    raw = readRawConfig(configPath);
  } catch (err) {
    process.stderr.write(`\n! ${err.message}\n\n`);
    return 1;
  }

  const existing = raw.data;
  const base = {
    ...DEFAULT_CONFIG,
    ...existing,
    primary: normalizeExistingProvider(existing.primary, 'primary'),
    fallback: normalizeExistingProvider(existing.fallback, 'fallback'),
  };

  const hasProviderFlags = [
    'preset',
    'base-url',
    'api-key',
    'api-key-env',
    'model',
    'fallback-preset',
    'fallback-base-url',
    'fallback-api-key',
    'fallback-model',
  ].some((name) => flags[name] !== undefined);

  const interactive = process.stdin.isTTY === true && process.stdout.isTTY === true;

  if (!hasProviderFlags && !interactive && flags.concurrency === undefined && flags.timeout === undefined) {
    process.stderr.write(
      '\n! No options given and stdin is not a TTY, so the interactive wizard cannot run.\n\n' +
        'Use non-interactive flags, for example:\n' +
        '  node scripts/setup.mjs --preset deepseek --api-key sk-...\n' +
        '  node scripts/setup.mjs --preset ollama --skip-probe\n\n',
    );
    return 1;
  }

  let config;
  try {
    if (hasProviderFlags) {
      config = {
        ...base,
        primary: mergeProvider('primary', flags, base.primary),
        fallback: mergeProvider('fallback', flags, base.fallback),
      };
      if (flags.concurrency !== undefined) {
        const n = Number(flags.concurrency);
        if (!Number.isFinite(n) || n < 1) throw new Error('--concurrency must be a positive integer.');
        config.maxConcurrency = Math.floor(n);
      }
      if (flags.timeout !== undefined) {
        const n = Number(flags.timeout);
        if (!Number.isFinite(n) || n < 1000) throw new Error('--timeout must be at least 1000 ms.');
        config.timeoutMs = Math.floor(n);
      }
    } else {
      config = await runInteractive(flags, base, configPath);
    }

    if (!config.primary) {
      throw new Error(
        'No primary provider configured. Pass --preset <name> plus --api-key, or run interactively.',
      );
    }

    assertUsableProvider(config.primary, 'primary');
    assertUsableProvider(config.fallback, 'fallback');
  } catch (err) {
    process.stderr.write(`\n! ${redactSecrets(err.message)}\n\n`);
    return 1;
  }

  process.stdout.write('\nValidating provider connectivity\n');
  const primaryOk = await probeAndReport(config.primary, 'primary', flags['skip-probe'] === true);
  if (config.fallback) {
    await probeAndReport(config.fallback, 'fallback', flags['skip-probe'] === true);
  }

  let savedPath;
  try {
    savedPath = saveConfig(config, configPath);
  } catch (err) {
    process.stderr.write(`\n! Could not save config: ${redactSecrets(err.message)}\n\n`);
    return 1;
  }

  printConfig(config, savedPath);
  process.stdout.write(`Ledger: ${getLedgerPath()}\n`);

  process.stdout.write('\n');
  if (primaryOk) {
    process.stdout.write('✓ Setup complete — agy-offload is ready.\n');
  } else {
    process.stdout.write(
      '! Config saved, but the connectivity probe failed. Double-check the base URL, model and API key.\n',
    );
  }

  process.stdout.write(
    [
      '',
      'Next steps / 后续步骤:',
      '  1. node scripts/install.mjs        # install the plugin bundle',
      '  2. Enable "agy-offload" in Antigravity → Customizations (MCP: offload).',
      '  3. Ask: "offload a scan of src/ and show my token savings".',
      '',
    ].join('\n'),
  );

  return 0;
}

main(process.argv.slice(2))
  .then((code) => {
    process.exitCode = typeof code === 'number' ? code : 0;
  })
  .catch((err) => {
    process.stderr.write(`\n! Unexpected setup failure: ${redactSecrets(err && err.message ? err.message : String(err))}\n\n`);
    process.exitCode = 1;
  });

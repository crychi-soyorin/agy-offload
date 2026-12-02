/**
 * agy-offload :: ledger
 *
 * Append-only, METADATA-ONLY usage ledger (JSONL).
 * Prompts, file contents and API keys are never written here — only counters,
 * identifiers and error codes.
 */

import fs from 'node:fs';
import path from 'node:path';
import { getLedgerPath } from './config.mjs';

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_STRING_FIELD = 96;

/**
 * Cheap, dependency-free token estimate that behaves well for mixed
 * CJK/English source code (~3.5 chars per token).
 *
 * @param {unknown} text
 * @returns {number}
 */
export function estimateTokens(text) {
  if (text === undefined || text === null) return 0;
  const value = typeof text === 'string' ? text : String(text);
  return Math.ceil(value.length / 3.5);
}

function toCount(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.round(n);
}

function toLabel(value, fallback) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text) return fallback;
  return text.slice(0, MAX_STRING_FIELD);
}

function isDraftTool(tool) {
  return String(tool || '').toLowerCase().includes('draft');
}

/**
 * Compute how many frontier tokens were avoided by offloading.
 *
 * scan/batch: raw (or prompt) tokens that never reached the frontier
 * draft:      local prompt+completion tokens that replaced frontier drafting
 *
 * @param {string} tool
 * @param {object} values
 * @returns {number}
 */
export function computeSavedFrontierTokens(tool, values = {}) {
  const rawTokensEst = toCount(values.rawTokensEst);
  const offloadedPromptTokens = toCount(values.offloadedPromptTokens);
  const offloadedCompletionTokens = toCount(values.offloadedCompletionTokens);
  const returnedTokensEst = toCount(values.returnedTokensEst);

  if (isDraftTool(tool)) {
    return Math.max(0, offloadedPromptTokens + offloadedCompletionTokens - returnedTokensEst);
  }
  return Math.max(0, (rawTokensEst || offloadedPromptTokens || 0) - returnedTokensEst);
}

/**
 * Append one metadata record to the ledger.
 *
 * @param {object} entry
 * @param {string} [ledgerPath]
 * @returns {object} the normalized record that was written
 */
export function recordUsage(entry = {}, ledgerPath) {
  const filePath = getLedgerPath(ledgerPath);
  const source = entry && typeof entry === 'object' ? entry : {};

  const tool = toLabel(source.tool, 'unknown');
  const provider = toLabel(source.provider, 'unknown');
  const model = toLabel(source.model, '');

  const rawBytesRead = toCount(source.rawBytesRead);
  const rawTokensEst = toCount(source.rawTokensEst);
  const offloadedPromptTokens = toCount(source.offloadedPromptTokens);
  const offloadedCompletionTokens = toCount(source.offloadedCompletionTokens);
  const returnedChars = toCount(source.returnedChars);

  let returnedTokensEst = toCount(source.returnedTokensEst);
  if (!returnedTokensEst && returnedChars) {
    returnedTokensEst = Math.ceil(returnedChars / 3.5);
  }

  const savedFrontierTokensEst =
    source.savedFrontierTokensEst === undefined || source.savedFrontierTokensEst === null
      ? computeSavedFrontierTokens(tool, {
          rawTokensEst,
          offloadedPromptTokens,
          offloadedCompletionTokens,
          returnedTokensEst,
        })
      : Math.max(0, toCount(source.savedFrontierTokensEst));

  const record = {
    ts:
      typeof source.ts === 'string' && source.ts.trim()
        ? source.ts.trim()
        : new Date().toISOString(),
    tool,
    provider,
    model,
    fallbackUsed: source.fallbackUsed === true,
    ok: source.ok !== false,
    latencyMs: toCount(source.latencyMs),
    rawBytesRead,
    rawTokensEst,
    offloadedPromptTokens,
    offloadedCompletionTokens,
    returnedChars,
    returnedTokensEst,
    savedFrontierTokensEst,
  };

  const errorCode = toLabel(source.errorCode, '');
  if (errorCode) record.errorCode = errorCode;

  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.appendFileSync(filePath, `${JSON.stringify(record)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  });

  return record;
}

function emptyBucket() {
  return {
    calls: 0,
    successCalls: 0,
    failedCalls: 0,
    fallbackCalls: 0,
    rawBytesRead: 0,
    offloadedPromptTokens: 0,
    offloadedCompletionTokens: 0,
    returnedTokensEst: 0,
    savedFrontierTokensEst: 0,
  };
}

function accumulate(bucket, record) {
  bucket.calls += 1;
  if (record.ok === false) bucket.failedCalls += 1;
  else bucket.successCalls += 1;
  if (record.fallbackUsed === true) bucket.fallbackCalls += 1;
  bucket.rawBytesRead += toCount(record.rawBytesRead);
  bucket.offloadedPromptTokens += toCount(record.offloadedPromptTokens);
  bucket.offloadedCompletionTokens += toCount(record.offloadedCompletionTokens);
  bucket.returnedTokensEst += toCount(record.returnedTokensEst);
  bucket.savedFrontierTokensEst += toCount(record.savedFrontierTokensEst);
}

function slimRecord(record) {
  const slim = {
    ts: record.ts,
    tool: toLabel(record.tool, 'unknown'),
    provider: toLabel(record.provider, 'unknown'),
    fallbackUsed: record.fallbackUsed === true,
    ok: record.ok !== false,
    latencyMs: toCount(record.latencyMs),
    savedFrontierTokensEst: toCount(record.savedFrontierTokensEst),
  };
  if (record.model) slim.model = toLabel(record.model, '');
  if (record.errorCode) slim.errorCode = toLabel(record.errorCode, '');
  return slim;
}

function readRecords(filePath) {
  let text;
  try {
    text = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') return { records: [], malformedLines: 0 };
    throw new Error(`Unable to read ledger ${filePath}: ${err.message}`);
  }

  const records = [];
  let malformedLines = 0;
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        malformedLines += 1;
        continue;
      }
      records.push(parsed);
    } catch {
      malformedLines += 1;
    }
  }
  return { records, malformedLines };
}

/**
 * Aggregate ledger statistics.
 *
 * @param {{days?: number}} [options] days: 1 | 7 | 30 | 0 (all time). Default 30.
 * @param {string} [ledgerPath]
 * @returns {object}
 */
export function readLedgerStats(options = {}, ledgerPath) {
  const filePath = getLedgerPath(ledgerPath);
  const opts = options && typeof options === 'object' ? options : {};

  const rawDays = Number(opts.days);
  const days = Number.isFinite(rawDays) && rawDays >= 0 ? rawDays : 30;
  const cutoff = days > 0 ? Date.now() - days * DAY_MS : null;

  const { records, malformedLines } = readRecords(filePath);

  const filtered =
    cutoff === null
      ? records
      : records.filter((record) => {
          const ts = Date.parse(record.ts);
          return Number.isFinite(ts) && ts >= cutoff;
        });

  const stats = {
    totalCalls: 0,
    successCalls: 0,
    failedCalls: 0,
    fallbackCalls: 0,
    totalRawBytesRead: 0,
    totalOffloadedPromptTokens: 0,
    totalOffloadedCompletionTokens: 0,
    totalReturnedTokensEst: 0,
    totalSavedFrontierTokensEst: 0,
    estimatedSavingsPct: 0,
    byTool: {},
    byProvider: {},
    recentCalls: [],
  };

  for (const record of filtered) {
    stats.totalCalls += 1;
    if (record.ok === false) stats.failedCalls += 1;
    else stats.successCalls += 1;
    if (record.fallbackUsed === true) stats.fallbackCalls += 1;

    stats.totalRawBytesRead += toCount(record.rawBytesRead);
    stats.totalOffloadedPromptTokens += toCount(record.offloadedPromptTokens);
    stats.totalOffloadedCompletionTokens += toCount(record.offloadedCompletionTokens);
    stats.totalReturnedTokensEst += toCount(record.returnedTokensEst);
    stats.totalSavedFrontierTokensEst += toCount(record.savedFrontierTokensEst);

    const tool = toLabel(record.tool, 'unknown');
    if (!stats.byTool[tool]) stats.byTool[tool] = emptyBucket();
    accumulate(stats.byTool[tool], record);

    const provider = toLabel(record.provider, 'unknown');
    if (!stats.byProvider[provider]) stats.byProvider[provider] = emptyBucket();
    accumulate(stats.byProvider[provider], record);
  }

  const baseline = stats.totalSavedFrontierTokensEst + stats.totalReturnedTokensEst;
  stats.estimatedSavingsPct =
    baseline > 0
      ? Math.round((stats.totalSavedFrontierTokensEst / baseline) * 1000) / 10
      : 0;

  stats.recentCalls = filtered.slice(-5).map(slimRecord);
  stats.days = days;
  stats.malformedLines = malformedLines;

  return stats;
}

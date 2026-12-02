#!/usr/bin/env node
/**
 * agy-offload :: mcp-server
 *
 * Zero-dependency Model Context Protocol server (stdio, JSON-RPC 2.0).
 *
 * Accepts BOTH transports on stdin:
 *   - newline-delimited JSON-RPC 2.0 messages
 *   - LSP-style `Content-Length: N\r\n\r\n{...}` frames
 *
 * Responses are always written as newline-delimited JSON on stdout.
 * Diagnostics go to stderr only (stdout is the protocol channel).
 *
 * Tools: offload_scan, offload_draft, offload_batch, offload_stats.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { isProviderConfigured, loadConfig, redactSecrets, resolveApiKey } from './config.mjs';
import { estimateTokens, readLedgerStats, recordUsage } from './ledger.mjs';
import { callWithFallback } from './provider.mjs';
import { applyFileChanges, collectFiles, globToRegExp } from './workspace.mjs';

export const SERVER_NAME = 'agy-offload';
export const SERVER_VERSION = '1.0.0';

const DEFAULT_PROTOCOL_VERSION = '2024-11-05';
const DEFAULT_MAX_OUTPUT_CHARS = 6000;
const MAX_BATCH_CONCURRENCY = 8;
const MAX_PROMPT_CHARS = 400000;
const MAX_BATCH_FINDING_CHARS = 1200;
const MAX_DIFF_CHARS = 12000;

const NOT_CONFIGURED_MESSAGE = [
  'agy-offload has no provider configured yet, so it cannot offload work.',
  '',
  'Fix it in one step:',
  '  node scripts/setup.mjs                       # interactive wizard',
  '  node scripts/setup.mjs --preset deepseek --api-key sk-... --skip-probe',
  '  node scripts/setup.mjs --preset ollama       # fully local / free',
  '',
  'Tip: `offload_stats` works without any provider.',
].join('\n');

const SCAN_SYSTEM_PROMPT = [
  'You are a precise code-analysis engine running as an OFFLOADED worker inside an IDE.',
  'You only see the files supplied in this request; you never see the user\'s whole repository.',
  'Rules:',
  '- Answer the question directly with a dense, structured, evidence-backed report.',
  '- Every factual claim MUST cite an exact `path:line` location (line numbers are the "N: " prefixes).',
  '- NEVER dump or restate raw file bodies; quote at most 3 short lines where essential.',
  '- Prefer short bullet points and small tables. No preamble, no filler, no apologies.',
  '- If the evidence is insufficient, say exactly which file/line range is missing.',
].join('\n');

const DRAFT_SYSTEM_PROMPT = [
  'You are a precise code-generation engine running as an OFFLOADED worker inside an IDE.',
  'Return ONLY a single strict JSON object with this exact shape:',
  '{"summary": "one or two sentences", "files": [{"path": "relative/path.ext", "content": "full file text"}]}',
  'Rules:',
  '- No markdown fences, no commentary, no trailing prose — the response must parse as JSON.',
  '- "path" must be a workspace-relative POSIX path (never absolute, never containing "..").',
  '- "content" must be the COMPLETE final file text, ready to write to disk.',
  '- Emit only files that the task requires; keep the change set minimal and coherent.',
  '- Never emit secrets, .env files, private keys or binary content.',
].join('\n');

const BATCH_SYSTEM_PROMPT = [
  'You are a meticulous reviewer running as an OFFLOADED worker inside an IDE.',
  'Each request contains exactly ONE file. Produce concise, high-signal findings for the instruction.',
  'Rules:',
  '- Bullet points only, each citing an exact `path:line` location.',
  '- No preamble, no restating the file, no code blocks longer than 3 lines.',
  '- If the file is clean for this instruction, reply with a single line: "No issues found."',
  '- Be specific and actionable; skip generic advice.',
].join('\n');

/* ------------------------------------------------------------------ *
 * JSON-RPC plumbing
 * ------------------------------------------------------------------ */

function rpcResult(id, result) {
  return { jsonrpc: '2.0', id, result };
}

function rpcError(id, code, message, data) {
  const error = { code, message };
  if (data !== undefined) error.data = data;
  return { jsonrpc: '2.0', id, error };
}

function textResult(text, isError = false) {
  const result = { content: [{ type: 'text', text }] };
  if (isError) result.isError = true;
  return result;
}

function log(message) {
  try {
    process.stderr.write(`[agy-offload] ${message}\n`);
  } catch {
    /* stderr is best-effort */
  }
}

/* ------------------------------------------------------------------ *
 * Framing (newline-delimited + Content-Length)
 * ------------------------------------------------------------------ */

const isBlankByte = (byte) => byte === 0x0a || byte === 0x0d || byte === 0x20 || byte === 0x09;

/**
 * Incremental decoder that understands both MCP stdio framings.
 */
export class FrameDecoder {
  constructor() {
    this.buffer = Buffer.alloc(0);
  }

  /** @param {Buffer|string} chunk @returns {string[]} complete frames */
  push(chunk) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, buf]) : buf;
    return this.drain();
  }

  drain() {
    const frames = [];

    for (;;) {
      let start = 0;
      while (start < this.buffer.length && isBlankByte(this.buffer[start])) start += 1;
      if (start > 0) this.buffer = this.buffer.subarray(start);
      if (!this.buffer.length) break;

      const headEnd = Math.min(this.buffer.length, 256);
      const head = this.buffer.toString('utf8', 0, headEnd);
      const lengthMatch = /^content-length\s*:\s*(\d+)/i.exec(head);

      if (lengthMatch) {
        let sep = -1;
        let sepLength = 0;
        const crlf = this.buffer.indexOf('\r\n\r\n');
        const lf = this.buffer.indexOf('\n\n');
        if (crlf !== -1 && (lf === -1 || crlf <= lf)) {
          sep = crlf;
          sepLength = 4;
        } else if (lf !== -1) {
          sep = lf;
          sepLength = 2;
        }
        if (sep === -1) break; // headers incomplete

        const bodyStart = sep + sepLength;
        const bodyLength = Number(lengthMatch[1]);
        if (!Number.isFinite(bodyLength) || bodyLength < 0) {
          this.buffer = this.buffer.subarray(bodyStart);
          continue;
        }
        if (this.buffer.length < bodyStart + bodyLength) break; // body incomplete

        frames.push(this.buffer.toString('utf8', bodyStart, bodyStart + bodyLength));
        this.buffer = this.buffer.subarray(bodyStart + bodyLength);
        continue;
      }

      const newline = this.buffer.indexOf('\n');
      if (newline === -1) break; // line incomplete

      const line = this.buffer.toString('utf8', 0, newline).replace(/\r$/, '').trim();
      this.buffer = this.buffer.subarray(newline + 1);
      if (line) frames.push(line);
    }

    return frames;
  }
}

/* ------------------------------------------------------------------ *
 * Small helpers
 * ------------------------------------------------------------------ */

function fmt(number) {
  const n = Number(number);
  if (!Number.isFinite(n) || n <= 0) return '0';
  if (n >= 1000000) return `${(n / 1000000).toFixed(1)}M`;
  if (n >= 10000) return `${(n / 1000).toFixed(1)}k`;
  return String(Math.round(n));
}

function toPositiveInt(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

function clamp(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

function requireString(value, field) {
  if (typeof value !== 'string' || !value.trim()) {
    const err = new Error(`"${field}" is required and must be a non-empty string.`);
    err.code = 'INVALID_ARGUMENT';
    throw err;
  }
  return value.trim();
}

function requireStringArray(value, field) {
  if (!Array.isArray(value) || value.length === 0) {
    const err = new Error(`"${field}" is required and must be a non-empty array of strings.`);
    err.code = 'INVALID_ARGUMENT';
    throw err;
  }
  const list = value.filter((entry) => typeof entry === 'string' && entry.trim()).map((e) => e.trim());
  if (!list.length) {
    const err = new Error(`"${field}" must contain at least one non-empty string.`);
    err.code = 'INVALID_ARGUMENT';
    throw err;
  }
  return list;
}

function optionalStringArray(value, field) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    const err = new Error(`"${field}" must be an array of strings when provided.`);
    err.code = 'INVALID_ARGUMENT';
    throw err;
  }
  return value.filter((entry) => typeof entry === 'string' && entry.trim()).map((e) => e.trim());
}

function normalizeRelPath(value) {
  return String(value ?? '')
    .replace(/\\/g, '/')
    .replace(/^\.\/+/, '')
    .replace(/^\/+/, '')
    .trim();
}

function looksLikeGlob(target) {
  return /[*?[{]/.test(target);
}

function errorCodeOf(err) {
  const code = err && typeof err.code === 'string' ? err.code : '';
  if (code) return code;
  return (err && err.name) || 'ERROR';
}

function savingsFooter({ provider, model, offloaded, returned, saved }) {
  return `[agy-offload | ${provider}/${model || 'model'} | offloaded ${fmt(offloaded)} tok -> returned ${fmt(
    returned,
  )} tok | est. saved ${fmt(saved)} frontier tok]`;
}

function truncateText(text, maxChars) {
  const value = String(text ?? '');
  const limit = toPositiveInt(maxChars, DEFAULT_MAX_OUTPUT_CHARS);
  if (value.length <= limit) return { text: value, truncated: false, omitted: 0 };

  const hard = value.slice(0, limit);
  let cut = hard.lastIndexOf('\n');
  if (cut < limit * 0.6) cut = hard.lastIndexOf(' ');
  if (cut < limit * 0.6) cut = hard.length;

  const kept = hard.slice(0, cut).replace(/\s+$/, '');
  const omitted = value.length - kept.length;
  return {
    text: `${kept}\n\n... [truncated ${fmt(omitted)} chars; raise max_output_chars to see more]`,
    truncated: true,
    omitted,
  };
}

function describeSkipped(skipped, limit = 8) {
  if (!Array.isArray(skipped) || !skipped.length) return '';
  const shown = skipped.slice(0, limit).map((entry) => `  - ${entry.relPath}: ${entry.reason}`);
  const rest = skipped.length - shown.length;
  return `\nSkipped ${skipped.length} entr${skipped.length === 1 ? 'y' : 'ies'}:\n${shown.join('\n')}${
    rest > 0 ? `\n  ... and ${rest} more` : ''
  }`;
}

/** Render collected files with `N: ` line prefixes, bounded by a prompt budget. */
function formatFilesForPrompt(files) {
  const parts = [];
  let chars = 0;
  let omitted = 0;

  for (const file of files) {
    const numbered = String(file.content ?? '')
      .split('\n')
      .map((line, index) => `${index + 1}: ${line}`)
      .join('\n');
    const block = `===== FILE: ${file.relPath} (${file.lines} line${
      file.lines === 1 ? '' : 's'
    }${file.truncated ? ', truncated on read' : ''}) =====\n${numbered}\n`;

    if (chars + block.length > MAX_PROMPT_CHARS) {
      omitted += 1;
      continue;
    }
    parts.push(block);
    chars += block.length;
  }

  let text = parts.join('\n');
  if (omitted > 0) {
    text += `\n(${omitted} further file(s) omitted to stay within the prompt budget)\n`;
  }
  return { text, chars, omitted };
}

function rawTokensOf(files) {
  let total = 0;
  for (const file of files) total += estimateTokens(file.content);
  return total;
}

/* ------------------------------------------------------------------ *
 * Runtime wiring (injectable for tests)
 * ------------------------------------------------------------------ */

function makeRuntime(deps = {}) {
  const base = {
    callWithFallback: deps.callWithFallback || callWithFallback,
    collectFiles: deps.collectFiles || collectFiles,
    applyFileChanges: deps.applyFileChanges || applyFileChanges,
    recordUsage: deps.recordUsage || recordUsage,
    readLedgerStats: deps.readLedgerStats || readLedgerStats,
    loadConfig: deps.loadConfig || loadConfig,
    ledgerPath: deps.ledgerPath,
  };

  let config = deps.config && typeof deps.config === 'object' ? deps.config : null;
  let configError = null;

  base.getConfig = () => {
    if (config) return config;
    if (configError) throw configError;
    try {
      config = base.loadConfig();
    } catch (err) {
      configError = err;
      throw err;
    }
    return config;
  };

  return base;
}

function requireProviderConfig(rt) {
  let config;
  try {
    config = rt.getConfig();
  } catch (err) {
    throw new Error(`${NOT_CONFIGURED_MESSAGE}\n\nConfig problem: ${err.message}`);
  }
  if (!isProviderConfigured(config.primary)) throw new Error(NOT_CONFIGURED_MESSAGE);
  return config;
}

function safeAnswer(text, config) {
  const key = resolveApiKey(config && config.primary);
  return redactSecrets(String(text ?? ''), key ? [key] : []);
}

/* ------------------------------------------------------------------ *
 * Tool: offload_scan
 * ------------------------------------------------------------------ */

async function runScan(args, rt) {
  const workspace = requireString(args.workspace, 'workspace');
  const targets = requireStringArray(args.targets, 'targets');
  const question = requireString(args.question, 'question');
  const maxOutputChars = toPositiveInt(args.max_output_chars, DEFAULT_MAX_OUTPUT_CHARS);

  const config = requireProviderConfig(rt);

  const collected = rt.collectFiles(workspace, targets, {
    maxFileBytes: config.maxFileBytes,
    maxTotalBytes: config.maxTotalBytes,
  });

  if (!collected.files.length) {
    return textResult(
      `No readable files matched: ${targets.join(', ')}${describeSkipped(collected.skipped)}`,
      true,
    );
  }

  const block = formatFilesForPrompt(collected.files);
  const rawTokensEst = rawTokensOf(collected.files);

  const userPrompt = [
    `QUESTION: ${question}`,
    '',
    `FILES (${collected.files.length} file(s), workspace-relative; the "N: " prefixes are 1-based line numbers):`,
    '',
    block.text,
  ].join('\n');

  const started = Date.now();

  try {
    const result = await rt.callWithFallback(config, [
      { role: 'system', content: SCAN_SYSTEM_PROMPT },
      { role: 'user', content: userPrompt },
    ]);

    const answer = safeAnswer(result.text, config).trim();
    const body = answer || '(the model returned an empty answer)';
    const clipped = truncateText(body, maxOutputChars);

    const header = `Offloaded scan of ${collected.files.length} file(s) for: ${question}`;
    const bodyText = `${header}\n\n${clipped.text}`;

    const record = rt.recordUsage(
      {
        tool: 'offload_scan',
        provider: result.provider,
        model: result.model,
        fallbackUsed: result.fallbackUsed === true,
        ok: true,
        latencyMs: result.latencyMs || Date.now() - started,
        rawBytesRead: collected.totalBytes,
        rawTokensEst,
        offloadedPromptTokens: result.promptTokens,
        offloadedCompletionTokens: result.completionTokens,
        returnedChars: bodyText.length,
      },
      rt.ledgerPath,
    );

    return textResult(
      `${bodyText}\n\n${savingsFooter({
        provider: result.provider || 'primary',
        model: result.model,
        offloaded: rawTokensEst || result.promptTokens,
        returned: (record && record.returnedTokensEst) || estimateTokens(clipped.text),
        saved: (record && record.savedFrontierTokensEst) || 0,
      })}`,
    );
  } catch (err) {
    const message = redactSecrets(err && err.message ? err.message : String(err));
    rt.recordUsage(
      {
        tool: 'offload_scan',
        provider: (config.primary && config.primary.name) || 'primary',
        model: (config.primary && config.primary.model) || '',
        ok: false,
        latencyMs: Date.now() - started,
        rawBytesRead: collected.totalBytes,
        rawTokensEst,
        offloadedPromptTokens: estimateTokens(userPrompt),
        errorCode: errorCodeOf(err),
      },
      rt.ledgerPath,
    );
    return textResult(`agy-offload scan failed: ${message}`, true);
  }
}

/* ------------------------------------------------------------------ *
 * Tool: offload_draft
 * ------------------------------------------------------------------ */

function stripFences(raw) {
  let text = String(raw ?? '').trim();
  if (!text) return '';
  // Remove ```json / ``` fences wherever they appear.
  text = text.replace(/```[a-zA-Z0-9_-]*[ \t]*\r?\n?/g, '').replace(/```/g, '');
  const first = text.indexOf('{');
  const last = text.lastIndexOf('}');
  if (first !== -1 && last !== -1 && last > first) text = text.slice(first, last + 1);
  return text.trim();
}

function parseDraftJson(raw) {
  const cleaned = stripFences(raw);
  if (!cleaned) throw new Error('The model returned an empty response (no JSON found).');

  let parsed;
  try {
    parsed = JSON.parse(cleaned);
  } catch (err) {
    const snippet = cleaned.slice(0, 300).replace(/\s+/g, ' ');
    throw new Error(
      `The model did not return valid JSON (${err.message}). Response started with: "${snippet}..."`,
    );
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('The model returned JSON that is not an object.');
  }
  if (!Array.isArray(parsed.files) || !parsed.files.length) {
    throw new Error('The model returned no "files" array (expected { summary, files: [...] }).');
  }

  const files = [];
  for (const entry of parsed.files) {
    if (!entry || typeof entry !== 'object') throw new Error('Each entry in "files" must be an object.');
    if (typeof entry.path !== 'string' || !entry.path.trim()) {
      throw new Error('Each entry in "files" requires a non-empty "path" string.');
    }
    let content = entry.content;
    if (Array.isArray(content)) content = content.join('\n');
    if (typeof content !== 'string') {
      throw new Error(`Entry "${entry.path}" requires "content" to be a string.`);
    }
    const relPath = normalizeRelPath(entry.path);
    if (!relPath || relPath.includes('..') || path.isAbsolute(relPath)) {
      throw new Error(`Refusing unsafe path "${entry.path}" from the model.`);
    }
    files.push({ path: relPath, content });
  }

  return {
    summary: typeof parsed.summary === 'string' ? parsed.summary.trim() : '',
    files,
  };
}

function isAllowedTarget(relPath, allowlist) {
  if (!allowlist.length) return true;
  for (const rawPattern of allowlist) {
    const pattern = normalizeRelPath(rawPattern);
    if (!pattern) continue;
    if (looksLikeGlob(pattern)) {
      if (globToRegExp(pattern).test(relPath)) return true;
    } else if (pattern === relPath) {
      return true;
    }
  }
  return false;
}

async function runDraft(args, rt) {
  const workspace = requireString(args.workspace, 'workspace');
  const task = requireString(args.task, 'task');
  const contextFiles = optionalStringArray(args.context_files, 'context_files');
  const targetFiles = optionalStringArray(args.target_files, 'target_files').map(normalizeRelPath);
  const apply = args.apply === true;

  const config = requireProviderConfig(rt);

  let contextBlock = '';
  let contextTokens = 0;
  let contextBytes = 0;
  let contextCount = 0;

  if (contextFiles.length) {
    const collected = rt.collectFiles(workspace, contextFiles, {
      maxFileBytes: config.maxFileBytes,
      maxTotalBytes: config.maxTotalBytes,
    });
    if (!collected.files.length) {
      return textResult(
        `None of the context_files could be read: ${contextFiles.join(', ')}${describeSkipped(collected.skipped)}`,
        true,
      );
    }
    const block = formatFilesForPrompt(collected.files);
    contextBlock = block.text;
    contextTokens = rawTokensOf(collected.files);
    contextBytes = collected.totalBytes;
    contextCount = collected.files.length;
  }

  const userPrompt = [
    `TASK: ${task}`,
    '',
    targetFiles.length
      ? `ALLOWED OUTPUT PATHS (write ONLY to these; each is workspace-relative):\n${targetFiles
          .map((p) => `  - ${p}`)
          .join('\n')}`
      : 'ALLOWED OUTPUT PATHS: any workspace-relative path the task requires (never secrets, never "..").',
    '',
    contextBlock
      ? `CONTEXT FILES (${contextCount}, workspace-relative; "N: " prefixes are 1-based line numbers):\n\n${contextBlock}`
      : 'CONTEXT FILES: none provided — derive everything from the task description.',
    '',
    'Respond with the strict JSON object described in the system prompt. Nothing else.',
  ].join('\n');

  const started = Date.now();

  let result;
  try {
    result = await rt.callWithFallback(config, [
      { role: 'system', content: DRAFT_SYSTEM_PROMPT },
      { role: 'user', content: userPrompt },
    ]);
  } catch (err) {
    const message = redactSecrets(err && err.message ? err.message : String(err));
    rt.recordUsage(
      {
        tool: 'offload_draft',
        provider: (config.primary && config.primary.name) || 'primary',
        model: (config.primary && config.primary.model) || '',
        ok: false,
        latencyMs: Date.now() - started,
        rawBytesRead: contextBytes,
        rawTokensEst: contextTokens,
        offloadedPromptTokens: estimateTokens(userPrompt),
        errorCode: errorCodeOf(err),
      },
      rt.ledgerPath,
    );
    return textResult(`agy-offload draft failed: ${message}`, true);
  }

  let draft;
  try {
    draft = parseDraftJson(result.text);
  } catch (err) {
    const message = redactSecrets(err.message);
    rt.recordUsage(
      {
        tool: 'offload_draft',
        provider: result.provider,
        model: result.model,
        fallbackUsed: result.fallbackUsed === true,
        ok: false,
        latencyMs: result.latencyMs || Date.now() - started,
        rawBytesRead: contextBytes,
        rawTokensEst: contextTokens,
        offloadedPromptTokens: result.promptTokens,
        offloadedCompletionTokens: result.completionTokens,
        errorCode: 'BAD_DRAFT_JSON',
      },
      rt.ledgerPath,
    );
    return textResult(`agy-offload could not parse the draft: ${message}`, true);
  }

  if (targetFiles.length) {
    const rejected = draft.files.filter((file) => !isAllowedTarget(file.path, targetFiles));
    if (rejected.length) {
      const message = [
        'The model proposed files outside the target_files allowlist; nothing was written.',
        '',
        'Rejected:',
        ...rejected.map((file) => `  - ${file.path}`),
        '',
        `Allowlist: ${targetFiles.join(', ')}`,
      ].join('\n');
      rt.recordUsage(
        {
          tool: 'offload_draft',
          provider: result.provider,
          model: result.model,
          fallbackUsed: result.fallbackUsed === true,
          ok: false,
          latencyMs: result.latencyMs || Date.now() - started,
          rawBytesRead: contextBytes,
          rawTokensEst: contextTokens,
          offloadedPromptTokens: result.promptTokens,
          offloadedCompletionTokens: result.completionTokens,
          errorCode: 'TARGET_NOT_ALLOWED',
        },
        rt.ledgerPath,
      );
      return textResult(message, true);
    }
  }

  let outcome;
  try {
    outcome = rt.applyFileChanges(workspace, draft.files, { dryRun: !apply });
  } catch (err) {
    const message = redactSecrets(err && err.message ? err.message : String(err));
    rt.recordUsage(
      {
        tool: 'offload_draft',
        provider: result.provider,
        model: result.model,
        fallbackUsed: result.fallbackUsed === true,
        ok: false,
        latencyMs: result.latencyMs || Date.now() - started,
        rawBytesRead: contextBytes,
        rawTokensEst: contextTokens,
        offloadedPromptTokens: result.promptTokens,
        offloadedCompletionTokens: result.completionTokens,
        errorCode: errorCodeOf(err),
      },
      rt.ledgerPath,
    );
    return textResult(`agy-offload refused to write the draft: ${message}`, true);
  }

  const lines = [];
  lines.push(
    outcome.applied
      ? `# Draft applied (${outcome.files.length} file(s))`
      : `# Draft preview — nothing written yet (${outcome.files.length} file(s))`,
  );
  if (draft.summary) lines.push('', draft.summary);
  lines.push('');

  for (const file of outcome.files) {
    const delta = `+${file.linesAdded}/-${file.linesRemoved}`;
    lines.push(`## ${file.path} — ${file.action} (${delta})`);
    if (file.diff) {
      lines.push('', '```diff', file.diff.replace(/\s+$/, ''), '```');
    } else {
      lines.push('', '_no textual change_');
    }
    lines.push('');
  }

  if (!outcome.applied) {
    lines.push(
      'Review the diff above, then call `offload_draft` again with `apply: true` to write these files atomically.',
      '',
    );
  }

  let text = lines.join('\n').replace(/\s+$/, '');
  if (text.length > MAX_DIFF_CHARS) {
    text = `${text.slice(0, MAX_DIFF_CHARS).replace(/\s+$/, '')}\n\n... [diff output truncated at ${fmt(
      MAX_DIFF_CHARS,
    )} chars]`;
  }

  const returnedTokens = estimateTokens(text);
  const saved = Math.max(
    0,
    (result.promptTokens || 0) + (result.completionTokens || 0) - returnedTokens,
  );

  rt.recordUsage(
    {
      tool: 'offload_draft',
      provider: result.provider,
      model: result.model,
      fallbackUsed: result.fallbackUsed === true,
      ok: true,
      latencyMs: result.latencyMs || Date.now() - started,
      rawBytesRead: contextBytes,
      rawTokensEst: contextTokens,
      offloadedPromptTokens: result.promptTokens,
      offloadedCompletionTokens: result.completionTokens,
      returnedChars: text.length,
    },
    rt.ledgerPath,
  );

  return textResult(
    `${text}\n\n${savingsFooter({
      provider: result.provider || 'primary',
      model: result.model,
      offloaded: (result.promptTokens || 0) + (result.completionTokens || 0),
      returned: returnedTokens,
      saved,
    })}`,
  );
}

/* ------------------------------------------------------------------ *
 * Tool: offload_batch
 * ------------------------------------------------------------------ */

async function mapWithConcurrency(items, limit, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  const size = Math.max(1, Math.min(limit, items.length || 1));

  const runners = Array.from({ length: size }, async () => {
    for (;;) {
      const index = cursor;
      cursor += 1;
      if (index >= items.length) return;
      results[index] = await worker(items[index], index);
    }
  });

  await Promise.all(runners);
  return results;
}

async function runBatch(args, rt) {
  const workspace = requireString(args.workspace, 'workspace');
  const targets = requireStringArray(args.targets, 'targets');
  const instruction = requireString(args.instruction, 'instruction');

  const config = requireProviderConfig(rt);
  const configLimit = toPositiveInt(config.maxConcurrency, 4);
  const concurrency = clamp(args.concurrency, 1, Math.min(MAX_BATCH_CONCURRENCY, configLimit), Math.min(4, configLimit));

  const collected = rt.collectFiles(workspace, targets, {
    maxFileBytes: config.maxFileBytes,
    maxTotalBytes: config.maxTotalBytes,
  });

  if (!collected.files.length) {
    return textResult(
      `No readable files matched: ${targets.join(', ')}${describeSkipped(collected.skipped)}`,
      true,
    );
  }

  const started = Date.now();

  const outcomes = await mapWithConcurrency(collected.files, concurrency, async (file) => {
    const numbered = String(file.content ?? '')
      .split('\n')
      .map((line, index) => `${index + 1}: ${line}`)
      .join('\n');

    const userPrompt = [
      `INSTRUCTION: ${instruction}`,
      '',
      `FILE: ${file.relPath} (${file.lines} line${file.lines === 1 ? '' : 's'}${
        file.truncated ? ', truncated on read' : ''
      }; the "N: " prefixes are 1-based line numbers)`,
      '',
      numbered,
    ].join('\n');

    try {
      const result = await rt.callWithFallback(config, [
        { role: 'system', content: BATCH_SYSTEM_PROMPT },
        { role: 'user', content: userPrompt },
      ]);
      const finding = safeAnswer(result.text, config).trim() || 'No issues found.';
      const clipped = truncateText(finding, MAX_BATCH_FINDING_CHARS);
      return {
        file,
        ok: true,
        finding: clipped.text,
        provider: result.provider,
        model: result.model,
        fallbackUsed: result.fallbackUsed === true,
        promptTokens: result.promptTokens,
        completionTokens: result.completionTokens,
        latencyMs: result.latencyMs,
        rawTokensEst: estimateTokens(file.content),
      };
    } catch (err) {
      return {
        file,
        ok: false,
        error: redactSecrets(err && err.message ? err.message : String(err)),
        errorCode: errorCodeOf(err),
        rawTokensEst: estimateTokens(file.content),
        latencyMs: 0,
      };
    }
  });

  const okCount = outcomes.filter((entry) => entry.ok).length;
  const failCount = outcomes.length - okCount;

  const lines = [];
  lines.push('# Offloaded batch report');
  lines.push('');
  lines.push(`**Instruction:** ${instruction}`);
  lines.push(`**Files:** ${outcomes.length} (${okCount} ok, ${failCount} failed) · concurrency ${concurrency}`);
  lines.push('');

  outcomes.forEach((entry, index) => {
    const status = entry.ok ? 'ok' : `failed — ${entry.errorCode || 'error'}`;
    lines.push(`## ${index + 1}. ${entry.file.relPath} — ${status}`);
    if (entry.ok) {
      lines.push('', entry.finding);
    } else {
      lines.push('', `> ${entry.error}`);
    }
    lines.push('');
  });

  if (failCount > 0) {
    lines.push(`_${failCount} file(s) failed; the rest of the batch completed normally._`, '');
  }

  let text = lines.join('\n').replace(/\s+$/, '');
  if (text.length > MAX_DIFF_CHARS) {
    text = `${text.slice(0, MAX_DIFF_CHARS).replace(/\s+$/, '')}\n\n... [report truncated at ${fmt(
      MAX_DIFF_CHARS,
    )} chars]`;
  }

  const rawTokensEst = outcomes.reduce((sum, entry) => sum + (entry.ok ? entry.rawTokensEst || 0 : 0), 0);
  const promptTokens = outcomes.reduce((sum, entry) => sum + (entry.promptTokens || 0), 0);
  const completionTokens = outcomes.reduce((sum, entry) => sum + (entry.completionTokens || 0), 0);
  const returnedTokens = estimateTokens(text);
  const saved = Math.max(0, (rawTokensEst || promptTokens) - returnedTokens);

  const firstOk = outcomes.find((entry) => entry.ok);
  const providerName = firstOk ? firstOk.provider : (config.primary && config.primary.name) || 'primary';
  const modelName = firstOk ? firstOk.model : (config.primary && config.primary.model) || '';

  rt.recordUsage(
    {
      tool: 'offload_batch',
      provider: providerName,
      model: modelName,
      fallbackUsed: outcomes.some((entry) => entry.fallbackUsed === true),
      ok: failCount === 0,
      latencyMs: Date.now() - started,
      rawBytesRead: collected.totalBytes,
      rawTokensEst,
      offloadedPromptTokens: promptTokens,
      offloadedCompletionTokens: completionTokens,
      returnedChars: text.length,
      errorCode: failCount > 0 ? 'PARTIAL_BATCH' : '',
    },
    rt.ledgerPath,
  );

  return textResult(
    `${text}\n\n${savingsFooter({
      provider: providerName,
      model: modelName,
      offloaded: rawTokensEst || promptTokens,
      returned: returnedTokens,
      saved,
    })}`,
  );
}

/* ------------------------------------------------------------------ *
 * Tool: offload_stats
 * ------------------------------------------------------------------ */

function formatBucketTable(title, buckets) {
  const entries = Object.entries(buckets || {});
  if (!entries.length) return [];
  entries.sort((a, b) => b[1].savedFrontierTokensEst - a[1].savedFrontierTokensEst);

  const rows = [`### ${title}`, '', '| Name | Calls | Saved tok | Returned tok |', '| --- | --- | --- | --- |'];
  for (const [name, bucket] of entries) {
    rows.push(
      `| ${name} | ${bucket.calls} | ${fmt(bucket.savedFrontierTokensEst)} | ${fmt(bucket.returnedTokensEst)} |`,
    );
  }
  rows.push('');
  return rows;
}

function runStats(args, rt) {
  const rawDays = args.days === undefined || args.days === null ? 30 : Number(args.days);
  const days = Number.isFinite(rawDays) && rawDays >= 0 ? Math.floor(rawDays) : 30;

  let stats;
  try {
    stats = rt.readLedgerStats({ days }, rt.ledgerPath);
  } catch (err) {
    return textResult(`agy-offload could not read the ledger: ${redactSecrets(err.message)}`, true);
  }

  const windowLabel = days > 0 ? `last ${days} day${days === 1 ? '' : 's'}` : 'all time';

  if (!stats.totalCalls) {
    return textResult(
      [
        '# agy-offload · token savings ledger',
        '',
        `**Window:** ${windowLabel}`,
        '',
        'No offloaded calls recorded yet.',
        '',
        'Use `offload_scan`, `offload_batch` or `offload_draft` and savings will show up here.',
        stats.malformedLines ? `\n_(${stats.malformedLines} malformed ledger line(s) ignored.)_` : '',
      ]
        .filter(Boolean)
        .join('\n'),
    );
  }

  const lines = [];
  lines.push('# agy-offload · token savings ledger');
  lines.push('');
  lines.push(`**Window:** ${windowLabel}`);
  lines.push(`**Calls:** ${stats.totalCalls} (${stats.successCalls} ok · ${stats.failedCalls} failed · ${stats.fallbackCalls} fallback)`);
  lines.push(`**Raw bytes read locally:** ${fmt(stats.totalRawBytesRead)}`);
  lines.push(`**Offloaded tokens (cheap model):** ${fmt(stats.totalOffloadedPromptTokens)} prompt + ${fmt(stats.totalOffloadedCompletionTokens)} completion`);
  lines.push(`**Returned to the frontier:** ${fmt(stats.totalReturnedTokensEst)} tok`);
  lines.push(`**Estimated frontier tokens saved:** ${fmt(stats.totalSavedFrontierTokensEst)} tok (**${stats.estimatedSavingsPct}%**)`);
  lines.push('');

  lines.push(...formatBucketTable('By tool', stats.byTool));
  lines.push(...formatBucketTable('By provider', stats.byProvider));

  if (Array.isArray(stats.recentCalls) && stats.recentCalls.length) {
    lines.push('### Recent calls', '', '| When | Tool | Provider | Saved tok | Status |', '| --- | --- | --- | --- | --- |');
    for (const call of stats.recentCalls) {
      const when = String(call.ts || '').replace('T', ' ').replace(/\..*$/, '');
      const status = call.ok ? (call.fallbackUsed ? 'ok (fallback)' : 'ok') : `failed (${call.errorCode || 'error'})`;
      lines.push(
        `| ${when} | ${call.tool} | ${call.provider}${call.model ? `/${call.model}` : ''} | ${fmt(
          call.savedFrontierTokensEst,
        )} | ${status} |`,
      );
    }
    lines.push('');
  }

  if (stats.malformedLines) lines.push(`_(${stats.malformedLines} malformed ledger line(s) ignored.)_`);

  return textResult(lines.join('\n').replace(/\s+$/, ''));
}

/* ------------------------------------------------------------------ *
 * Tool registry
 * ------------------------------------------------------------------ */

export const TOOL_DEFINITIONS = Object.freeze([
  {
    name: 'offload_scan',
    description:
      'Read many local files/dirs/globs with a cheap model and return a dense, evidence-backed answer with exact file:line citations. Use instead of dumping large files or long logs into the frontier context.',
    inputSchema: {
      type: 'object',
      properties: {
        workspace: { type: 'string', description: 'Absolute path of the workspace root.' },
        targets: {
          type: 'array',
          items: { type: 'string' },
          description: 'Workspace-relative file paths, directories or globs to read (e.g. ["src/**/*.ts"]).',
        },
        question: {
          type: 'string',
          description: 'What to extract or analyze, e.g. "Map the auth flow and cite every file:line that touches tokens".',
        },
        max_output_chars: {
          type: 'number',
          description: `Maximum characters of answer returned (default ${DEFAULT_MAX_OUTPUT_CHARS}).`,
        },
      },
      required: ['workspace', 'targets', 'question'],
      additionalProperties: false,
    },
  },
  {
    name: 'offload_draft',
    description:
      'Draft whole files (boilerplate, tests, docs, refactors) with a cheap model. Previews a unified diff by default; pass apply:true to write atomically. Optional target_files allowlist.',
    inputSchema: {
      type: 'object',
      properties: {
        workspace: { type: 'string', description: 'Absolute path of the workspace root.' },
        task: {
          type: 'string',
          description: 'Clear implementation / refactor / test / doc specification for the draft.',
        },
        context_files: {
          type: 'array',
          items: { type: 'string' },
          description: 'Existing workspace-relative files to read for context.',
        },
        target_files: {
          type: 'array',
          items: { type: 'string' },
          description: 'Allowlist of workspace-relative paths (or globs) the draft may create or update.',
        },
        apply: {
          type: 'boolean',
          description: 'false (default) previews unified diffs; true writes the files atomically.',
        },
      },
      required: ['workspace', 'task'],
      additionalProperties: false,
    },
  },
  {
    name: 'offload_batch',
    description:
      'Run the same per-file instruction (review, audit, summarize, find TODOs) across many files concurrently on a cheap model, and return one aggregated report preserving file order.',
    inputSchema: {
      type: 'object',
      properties: {
        workspace: { type: 'string', description: 'Absolute path of the workspace root.' },
        targets: {
          type: 'array',
          items: { type: 'string' },
          description: 'Workspace-relative file paths, directories or globs to process independently.',
        },
        instruction: {
          type: 'string',
          description: 'Per-file task, e.g. "Audit error handling and list real bugs with file:line".',
        },
        concurrency: {
          type: 'number',
          description: `Parallel requests, 1..${MAX_BATCH_CONCURRENCY} (default 4, capped by config.maxConcurrency).`,
        },
      },
      required: ['workspace', 'targets', 'instruction'],
      additionalProperties: false,
    },
  },
  {
    name: 'offload_stats',
    description:
      'Show the local token-savings ledger as a Markdown dashboard: calls, fallbacks, offloaded tokens, estimated frontier tokens saved, savings %, breakdown by tool and provider. Works without provider setup.',
    inputSchema: {
      type: 'object',
      properties: {
        days: {
          type: 'number',
          description: 'Look-back window in days (default 30). Use 0 for all time.',
        },
      },
      additionalProperties: false,
    },
  },
]);

/* ------------------------------------------------------------------ *
 * Dispatch
 * ------------------------------------------------------------------ */

async function handleToolCall(params, deps) {
  const name = typeof params.name === 'string' ? params.name.trim() : '';
  const args =
    params.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments)
      ? params.arguments
      : {};

  if (!name) return textResult('tools/call requires a "name".', true);

  const rt = makeRuntime(deps);

  try {
    switch (name) {
      case 'offload_scan':
        return await runScan(args, rt);
      case 'offload_draft':
        return await runDraft(args, rt);
      case 'offload_batch':
        return await runBatch(args, rt);
      case 'offload_stats':
        return runStats(args, rt);
      default:
        return textResult(
          `Unknown tool "${name}". Available tools: ${TOOL_DEFINITIONS.map((tool) => tool.name).join(', ')}.`,
          true,
        );
    }
  } catch (err) {
    const message = redactSecrets(err && err.message ? err.message : String(err));
    return textResult(`agy-offload error (${name}): ${message}`, true);
  }
}

function initializeResult(params) {
  const requested = typeof params.protocolVersion === 'string' ? params.protocolVersion.trim() : '';
  return {
    protocolVersion: requested || DEFAULT_PROTOCOL_VERSION,
    capabilities: { tools: { listChanged: false } },
    serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
    instructions:
      'Offload heavy reads, multi-file sweeps and large drafts to a cheap model. Start with offload_scan, use offload_stats to see savings. If unconfigured, run `node scripts/setup.mjs`.',
  };
}

/**
 * Handle one decoded JSON-RPC message.
 *
 * @param {object} message parsed JSON-RPC 2.0 request/notification
 * @param {object} [deps] optional overrides: { config, loadConfig, callWithFallback, collectFiles, applyFileChanges, recordUsage, readLedgerStats, ledgerPath }
 * @returns {Promise<object|null>} response object, or null for notifications
 */
export async function handleRpcMessage(message, deps = {}) {
  if (!message || typeof message !== 'object' || Array.isArray(message)) {
    return rpcError(null, -32600, 'Invalid Request: expected a JSON-RPC 2.0 object.');
  }

  const hasId = Object.prototype.hasOwnProperty.call(message, 'id');
  const id = hasId ? message.id : null;
  const method = typeof message.method === 'string' ? message.method.trim() : '';
  const params =
    message.params && typeof message.params === 'object' && !Array.isArray(message.params)
      ? message.params
      : {};

  if (!method) {
    if (!hasId) return null;
    return rpcError(id, -32600, 'Invalid Request: missing "method".');
  }

  try {
    switch (method) {
      case 'initialize':
        return rpcResult(id, initializeResult(params));
      case 'notifications/initialized':
      case 'initialized':
      case 'notifications/cancelled':
        return null;
      case 'ping':
        return rpcResult(id, {});
      case 'tools/list':
        return rpcResult(id, { tools: TOOL_DEFINITIONS });
      case 'tools/call':
        return rpcResult(id, await handleToolCall(params, deps));
      default:
        if (!hasId) return null;
        return rpcError(id, -32601, `Method not found: ${method}`);
    }
  } catch (err) {
    log(`internal error handling ${method}: ${err && err.stack ? err.stack : err}`);
    if (!hasId) return null;
    return rpcError(id, -32603, `Internal error: ${redactSecrets(err && err.message ? err.message : String(err))}`);
  }
}

/* ------------------------------------------------------------------ *
 * stdio transport
 * ------------------------------------------------------------------ */

/** Attach the stdio JSON-RPC loop (idempotent per process). */
export function startStdioServer() {
  const decoder = new FrameDecoder();
  let chain = Promise.resolve();

  const send = (payload) => {
    try {
      process.stdout.write(`${JSON.stringify(payload)}\n`);
    } catch (err) {
      log(`failed to write response: ${err.message}`);
    }
  };

  process.stdin.on('data', (chunk) => {
    let frames;
    try {
      frames = decoder.push(chunk);
    } catch (err) {
      log(`framing error: ${err.message}`);
      return;
    }

    for (const frame of frames) {
      chain = chain.then(async () => {
        let message;
        try {
          message = JSON.parse(frame);
        } catch (err) {
          send(rpcError(null, -32700, `Parse error: ${err.message}`));
          return;
        }

        try {
          const response = await handleRpcMessage(message);
          if (response) send(response);
        } catch (err) {
          log(`handler crashed: ${err && err.stack ? err.stack : err}`);
          const id = message && Object.prototype.hasOwnProperty.call(message, 'id') ? message.id : null;
          if (id !== null) send(rpcError(id, -32603, 'Internal error'));
        }
      });
    }
  });

  process.stdin.on('error', (err) => log(`stdin error: ${err.message}`));
  process.stdin.on('end', () => {
    chain.finally(() => {
      process.exitCode = 0;
    });
  });

  process.on('uncaughtException', (err) => {
    log(`uncaught exception: ${err && err.stack ? err.stack : err}`);
  });
  process.on('unhandledRejection', (err) => {
    log(`unhandled rejection: ${err && err.stack ? err.stack : err}`);
  });

  log(`${SERVER_NAME} ${SERVER_VERSION} ready on stdio (4 tools)`);
  return { send };
}

function safeReal(target) {
  try {
    return fs.realpathSync(target);
  } catch {
    return null;
  }
}

function invokedDirectly() {
  const entry = process.argv[1];
  if (!entry) return false;
  const self = fileURLToPath(import.meta.url);
  const a = safeReal(entry) || path.resolve(entry);
  const b = safeReal(self) || path.resolve(self);
  if (a === b) return true;
  return path.resolve(entry).toLowerCase() === path.resolve(self).toLowerCase();
}

if (invokedDirectly()) {
  startStdioServer();
}

#!/usr/bin/env node
/**
 * agy-offload :: smoke tests
 *
 * Zero-dependency end-to-end smoke suite (Node 18+/24, ESM).
 *
 *   node tests/smoke.mjs
 *
 * Spins up a mock OpenAI-compatible server on 127.0.0.1:0 (+ a failing
 * `/fail/v1` route), drives the real `scripts/setup.mjs` CLI and the real
 * `dist/mcp-server.mjs` over stdio JSON-RPC, and asserts the security,
 * diff-preview, atomic-write, concurrency and fallback guarantees.
 *
 * Exit code 0 = every case passed. Exit code 1 = at least one failure.
 */

import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { redactSecrets, saveConfig, validateBaseUrl } from '../dist/config.mjs';
import { readLedgerStats } from '../dist/ledger.mjs';
import { collectFiles, resolveSafePath } from '../dist/workspace.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MCP_SERVER = path.join(ROOT, 'dist', 'mcp-server.mjs');
const SETUP_CLI = path.join(ROOT, 'scripts', 'setup.mjs');

const MOCK_MODEL = 'mock-cheap';
const TEST_API_KEY = 'sk-smoke-test-0123456789abcdef';
const BODY_MARKER = 'SMOKE_PROMPT_BODY_MARKER_9f3c1d';
const ENV_CANARY = 'sk-canary-must-not-leak-1234567890';

const DRAFT_PAYLOAD = {
  summary: 'Generated helper',
  files: [{ path: 'generated/math.js', content: 'export const add = (a, b) => a + b;\n' }],
};

const results = { passed: 0, failed: 0, failures: [] };

/* ------------------------------------------------------------------ *
 * Tiny assertion + reporting helpers
 * ------------------------------------------------------------------ */

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function assertEqual(actual, expected, label) {
  if (actual !== expected) {
    throw new Error(`${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}

function assertThrows(fn, label) {
  let threw = false;
  try {
    fn();
  } catch {
    threw = true;
  }
  assert(threw, `${label}: expected a thrown Error, but the call succeeded`);
}

async function check(name, fn) {
  try {
    await fn();
    results.passed += 1;
    console.log(`[PASS] ${name}`);
  } catch (error) {
    results.failed += 1;
    results.failures.push({ name, message: error && error.message ? error.message : String(error) });
    console.log(`[FAIL] ${name}`);
    console.log(`       ${error && error.message ? error.message : error}`);
  }
}

function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/* ------------------------------------------------------------------ *
 * Mock OpenAI-compatible provider
 * ------------------------------------------------------------------ */

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function writeJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function buildMockContent(system, user) {
  if (/Return ONLY a single strict JSON object/.test(system)) {
    return JSON.stringify(DRAFT_PAYLOAD);
  }

  if (/meticulous reviewer/.test(system)) {
    const match = /FILE:\s*([^\s(]+)/.exec(user);
    const relPath = match ? match[1] : 'file.js';
    return [
      `- ${relPath}:1 — exported surface lacks input validation for untrusted callers.`,
      `- ${relPath}:2 — add an explicit return contract / JSDoc so callers do not guess.`,
      '- No further issues found.',
    ].join('\n');
  }

  return [
    '- src/app.js:3 — createApp() binds the server before config validation runs; malformed config still boots.',
    '- src/app.js:16 — the catch block narrows every failure to HTTP 500 and drops the stack, hiding real bugs.',
    '- src/util.js:5 — loadRoutes() silently ignores duplicate route keys (last write wins).',
    '- src/util.js:21 — no guard against non-array input; passing an object throws a TypeError.',
    '- SUMMARY: 2 modules, 1 swallowed error path, 2 unvalidated public helpers. All claims cite file:line.',
  ].join('\n');
}

async function startMockProvider() {
  const stats = { modelsRequests: 0, chatRequests: 0, failRequests: 0, inFlight: 0, maxInFlight: 0 };
  const sockets = new Set();

  const server = http.createServer(async (req, res) => {
    const pathname = new URL(req.url, 'http://127.0.0.1').pathname;

    if (req.method === 'GET' && pathname.endsWith('/models')) {
      stats.modelsRequests += 1;
      writeJson(res, 200, {
        object: 'list',
        data: [{ id: MOCK_MODEL, object: 'model', owned_by: 'agy-offload-smoke' }],
      });
      return;
    }

    if (req.method !== 'POST' || !pathname.endsWith('/chat/completions')) {
      writeJson(res, 404, { error: { message: `unexpected route ${req.method} ${pathname}` } });
      return;
    }

    if (pathname.startsWith('/fail/')) {
      stats.failRequests += 1;
      writeJson(res, 503, { error: { message: 'mock primary provider is down (503)' } });
      return;
    }

    const raw = await readBody(req);
    stats.chatRequests += 1;
    stats.inFlight += 1;
    stats.maxInFlight = Math.max(stats.maxInFlight, stats.inFlight);

    try {
      await sleep(40); // keep requests overlapping so concurrency is observable

      let parsed = {};
      try {
        parsed = JSON.parse(raw || '{}');
      } catch {
        parsed = {};
      }
      const messages = Array.isArray(parsed.messages) ? parsed.messages : [];
      const system = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n');
      const user = messages.filter((m) => m.role === 'user').map((m) => m.content).join('\n');

      const content = buildMockContent(system, user);
      const promptTokens = Math.max(1, Math.ceil(raw.length / 4));
      const completionTokens = Math.max(1, Math.ceil(content.length / 4));

      writeJson(res, 200, {
        id: `chatcmpl-mock-${stats.chatRequests}`,
        object: 'chat.completion',
        created: Math.floor(Date.now() / 1000),
        model: MOCK_MODEL,
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content },
            finish_reason: 'stop',
          },
        ],
        usage: {
          prompt_tokens: promptTokens,
          completion_tokens: completionTokens,
          total_tokens: promptTokens + completionTokens,
        },
      });
    } finally {
      stats.inFlight -= 1;
    }
  });

  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  const { port } = server.address();

  return {
    origin: `http://127.0.0.1:${port}`,
    stats,
    reset() {
      stats.modelsRequests = 0;
      stats.chatRequests = 0;
      stats.failRequests = 0;
      stats.maxInFlight = stats.inFlight;
    },
    async close() {
      for (const socket of sockets) socket.destroy();
      sockets.clear();
      await new Promise((resolve) => {
        server.close(() => resolve());
      });
    },
  };
}

/* ------------------------------------------------------------------ *
 * Child processes: setup CLI + MCP server over stdio JSON-RPC
 * ------------------------------------------------------------------ */

function cleanEnv(extra = {}) {
  const env = { ...process.env, ...extra };
  for (const key of [
    'AGY_OFFLOAD_BASE_URL',
    'AGY_OFFLOAD_API_KEY',
    'AGY_OFFLOAD_MODEL',
    'AGY_OFFLOAD_FALLBACK_BASE_URL',
    'AGY_OFFLOAD_FALLBACK_API_KEY',
    'AGY_OFFLOAD_FALLBACK_MODEL',
  ]) {
    delete env[key];
  }
  return env;
}

function runNode(args, options = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, {
      cwd: ROOT,
      env: options.env || cleanEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });

    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        /* already gone */
      }
    }, options.timeoutMs || 60000);

    child.on('close', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr });
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      resolve({ code: -1, signal: null, stdout, stderr: `${stderr}\nspawn error: ${error.message}` });
    });
  });
}

function createRpcClient(child, label) {
  let buffer = '';
  let seq = 0;
  let stderrTail = '';
  const pending = new Map();

  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => {
    stderrTail = `${stderrTail}${chunk}`.slice(-8000);
  });

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buffer += chunk;
    for (;;) {
      const newline = buffer.indexOf('\n');
      if (newline === -1) break;
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (!line) continue;

      let message;
      try {
        message = JSON.parse(line);
      } catch {
        continue; // ignore non-JSON noise on the protocol channel
      }
      if (!message || message.id === undefined || message.id === null) continue;

      const waiter = pending.get(message.id);
      if (waiter) {
        pending.delete(message.id);
        waiter.resolve(message);
      }
    }
  });

  child.on('exit', (code, signal) => {
    const exit = new Error(
      `${label} exited (code=${code}, signal=${signal}) before responding. stderr: ${stderrTail}`,
    );
    for (const waiter of pending.values()) waiter.reject(exit);
    pending.clear();
  });

  function request(method, params, timeoutMs = 60000) {
    seq += 1;
    const id = seq;
    const payload = { jsonrpc: '2.0', id, method };
    if (params !== undefined) payload.params = params;

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`${label} timed out waiting for ${method} (${timeoutMs}ms). stderr: ${stderrTail}`));
      }, timeoutMs);

      pending.set(id, {
        resolve: (message) => {
          clearTimeout(timer);
          resolve(message);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });

      child.stdin.write(`${JSON.stringify(payload)}\n`, (error) => {
        if (!error) return;
        pending.delete(id);
        clearTimeout(timer);
        reject(error);
      });
    });
  }

  function notify(method, params) {
    const payload = { jsonrpc: '2.0', method };
    if (params !== undefined) payload.params = params;
    child.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  return { request, notify, stderrTail: () => stderrTail };
}

function startMcpServer({ configPath, ledgerPath, label }) {
  const child = spawn(process.execPath, [MCP_SERVER], {
    cwd: ROOT,
    env: cleanEnv({ AGY_OFFLOAD_CONFIG: configPath, AGY_OFFLOAD_LEDGER: ledgerPath }),
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  return { child, client: createRpcClient(child, label) };
}

async function handshake(client, label) {
  const response = await client.request('initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'agy-offload-smoke', version: '1.0.0' },
  });
  assert(response.result, `${label}: initialize returned no result (${JSON.stringify(response)})`);
  assertEqual(response.result.serverInfo.name, 'agy-offload', `${label}: serverInfo.name`);
  assert(
    typeof response.result.protocolVersion === 'string' && response.result.protocolVersion.length > 0,
    `${label}: initialize must return a protocolVersion`,
  );
  client.notify('notifications/initialized', {});
  return response;
}

function toolText(response, label) {
  const content = response && response.result && response.result.content;
  assert(
    Array.isArray(content) && content[0] && typeof content[0].text === 'string',
    `${label}: unexpected tools/call payload: ${JSON.stringify(response).slice(0, 400)}`,
  );
  return content[0].text;
}

function isToolError(response) {
  return Boolean(response && response.result && response.result.isError === true);
}

function toolCall(client, name, args) {
  return client.request('tools/call', { name, arguments: args });
}

function stopChild(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        /* ignore */
      }
      resolve();
    }, 3000);

    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });

    try {
      child.kill();
    } catch {
      clearTimeout(timer);
      resolve();
    }
  });
}

/* ------------------------------------------------------------------ *
 * Workspace fixtures
 * ------------------------------------------------------------------ */

function padTo(text, targetBytes) {
  let out = text;
  let index = 1;
  while (out.length < targetBytes) {
    out += `// fixture filler ${index} — padding so token-savings math stays realistic\n`;
    index += 1;
  }
  return out;
}

function writeFixtures(workspace) {
  const write = (relPath, content) => {
    const absPath = path.join(workspace, relPath);
    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    fs.writeFileSync(absPath, content, 'utf8');
  };

  const appSource = [
    "import { createServer } from 'node:http';",
    "import { loadRoutes } from './util.js';",
    '',
    'export function createApp(config = {}) {',
    '  const routes = loadRoutes(config.routes ?? []);',
    '  const server = createServer((req, res) => {',
    "    const route = routes.get(req.url ?? '/');",
    '    if (!route) {',
    '      res.statusCode = 404;',
    "      res.end('not found');",
    '      return;',
    '    }',
    '    try {',
    '      route(req, res);',
    '    } catch (error) {',
    '      // Fixture: every failure collapses into an opaque 500.',
    '      res.statusCode = 500;',
    '      res.end(String(error && error.message));',
    '    }',
    '  });',
    '  return server;',
    '}',
    '',
    'export default createApp;',
  ].join('\n');

  const utilSource = [
    'export function loadRoutes(entries) {',
    '  const routes = new Map();',
    '  for (const entry of entries) {',
    '    // Fixture: duplicates silently win, last write wins.',
    '    routes.set(entry.path, entry.handler);',
    '  }',
    '  return routes;',
    '}',
    '',
    'export function normalizePath(value) {',
    "  return String(value ?? '').replace(/\\/+/g, '/');",
    '}',
    '',
    'export default { loadRoutes, normalizePath };',
  ].join('\n');

  write('src/app.js', `${padTo(appSource, 1200)}\n`);
  write('src/util.js', `${padTo(utilSource, 900)}\n`);
  write('README.md', '# fixture workspace\n\nNot a real project; used by tests/smoke.mjs.\n');
  write('.env', `LEAK_CANARY_SECRET=do-not-leak-42\nAGY_CANARY_KEY=${ENV_CANARY}\n`);
  write('node_modules/left-pad/index.js', 'module.exports = (value, width) => String(value).padStart(width);\n');

  for (let index = 1; index <= 5; index += 1) {
    const source = [
      `import { normalizePath } from '../src/util.js';`,
      '',
      `export function handleService${index}(request) {`,
      '  const target = normalizePath(request && request.url);',
      '  if (!target) {',
      "    throw new Error('missing url');",
      '  }',
      '  return { service: ' + index + ', target, ok: true };',
      '}',
      '',
      `export default handleService${index};`,
    ].join('\n');
    write(`batch/service-${index}.js`, `${padTo(source, 1100)}\n`);
  }
}

/* ------------------------------------------------------------------ *
 * Main
 * ------------------------------------------------------------------ */

async function main() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-offload-smoke-'));
  const workspace = path.join(tmpRoot, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  writeFixtures(workspace);

  const configPath = path.join(tmpRoot, 'agy-offload.json');
  const fallbackConfigPath = path.join(tmpRoot, 'agy-offload-fallback.json');
  const ledgerPath = path.join(tmpRoot, 'agy-offload-ledger.jsonl');

  const mock = await startMockProvider();
  const mockBase = `${mock.origin}/v1`;

  let serverA = null;
  let serverB = null;
  let scanText = '';
  let batchMaxInFlight = 0;

  console.log('agy-offload smoke tests');
  console.log(`tmp workspace: ${tmpRoot}`);
  console.log(`mock provider: ${mockBase}`);
  console.log('');

  try {
    /* ---------------- 1. URL validation ---------------- */

    await check('validateBaseUrl allows https://api.deepseek.com/v1', () => {
      assertEqual(
        validateBaseUrl('https://api.deepseek.com/v1'),
        'https://api.deepseek.com/v1',
        'deepseek base URL',
      );
    });

    await check('validateBaseUrl allows http://127.0.0.1:11434/v1 (local only)', () => {
      assertEqual(
        validateBaseUrl('http://127.0.0.1:11434/v1'),
        'http://127.0.0.1:11434/v1',
        'ollama base URL',
      );
      assertEqual(validateBaseUrl('http://localhost:1234/v1'), 'http://localhost:1234/v1', 'localhost');
    });

    await check('validateBaseUrl rejects plain http:// for remote hosts', () => {
      assertThrows(() => validateBaseUrl('http://evil.example.com/v1'), 'remote http');
      assertThrows(() => validateBaseUrl('http://evil.example.com/v1'), 'remote http (repeat)');
    });

    await check('validateBaseUrl rejects embedded credentials', () => {
      assertThrows(
        () => validateBaseUrl('https://user:pass@api.deepseek.com/v1'),
        'embedded credentials',
      );
    });

    /* ---------------- 2. Secret redaction ---------------- */

    await check('redactSecrets masks configured keys and sk-... strings', () => {
      const configured = 'custom-provider-token-9f3a2b7c5d';
      const raw = [
        `Authorization: Bearer ${configured}`,
        'api_key=sk-abcdefghijklmnopqrstuvwx',
        'plain field without secrets',
      ].join('\n');
      const redacted = redactSecrets(raw, [configured]);

      assert(!redacted.includes(configured), 'configured secret survived redaction');
      assert(!redacted.includes('sk-abcdefghijklmnopqrstuvwx'), 'sk- token survived redaction');
      assert(redacted.includes('[REDACTED]'), 'redaction marker missing');
      assert(redacted.includes('plain field without secrets'), 'non-secret text was damaged');
    });

    /* ---------------- 3. Workspace safety ---------------- */

    await check('resolveSafePath blocks ../outside.txt traversal', () => {
      fs.writeFileSync(path.join(tmpRoot, 'outside.txt'), 'outside the workspace\n', 'utf8');
      assertThrows(() => resolveSafePath(workspace, '../outside.txt'), 'path traversal');
      assertThrows(() => resolveSafePath(workspace, 'src/../../outside.txt'), 'nested traversal');

      const legit = resolveSafePath(workspace, 'src/app.js');
      assertEqual(legit, path.join(workspace, 'src', 'app.js'), 'legit path resolution');
    });

    await check('collectFiles skips .env and node_modules automatically', () => {
      const collected = collectFiles(workspace, ['.'], {});
      const relPaths = collected.files.map((file) => file.relPath);

      assert(relPaths.includes('src/app.js'), `src/app.js not collected (got ${relPaths.join(', ')})`);
      assert(!relPaths.includes('.env'), '.env must never be collected');
      assert(
        !relPaths.some((relPath) => relPath.startsWith('node_modules/')),
        'node_modules must never be collected',
      );
      assert(
        fs.existsSync(path.join(workspace, 'node_modules', 'left-pad', 'index.js')),
        'fixture node_modules file is missing on disk',
      );
      assert(
        collected.skipped.some(
          (entry) => entry.relPath === '.env' && /sensitive/i.test(entry.reason),
        ),
        `.env should be reported as skipped/sensitive (skipped: ${JSON.stringify(collected.skipped)})`,
      );
    });

    /* ---------------- 4. setup.mjs CLI ---------------- */

    await check('scripts/setup.mjs --preset custom writes config and passes /models probe', async () => {
      const result = await runNode(
        [
          SETUP_CLI,
          '--preset',
          'custom',
          '--base-url',
          mockBase,
          '--api-key',
          TEST_API_KEY,
          '--model',
          MOCK_MODEL,
        ],
        { env: cleanEnv({ AGY_OFFLOAD_CONFIG: configPath }), timeoutMs: 60000 },
      );

      assertEqual(result.code, 0, `setup.mjs exit code (stderr: ${result.stderr.slice(-600)})`);
      assert(/ok \(\d+ms, 1 model\(s\)\)/.test(result.stdout), `probe output missing: ${result.stdout}`);
      assert(fs.existsSync(configPath), `config file was not written to ${configPath}`);

      const saved = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      assertEqual(saved.primary.baseUrl, mockBase, 'saved primary.baseUrl');
      assertEqual(saved.primary.model, MOCK_MODEL, 'saved primary.model');
      assertEqual(saved.primary.apiKey, TEST_API_KEY, 'saved primary.apiKey');
      assertEqual(saved.maxConcurrency, 4, 'saved maxConcurrency');
    });

    /* ---------------- 5. MCP server over stdio ---------------- */

    serverA = startMcpServer({ configPath, ledgerPath, label: 'mcp-server-A' });

    await check('MCP initialize and ping succeed over stdio', async () => {
      const init = await handshake(serverA.client, 'serverA');
      assert(init.result.capabilities && init.result.capabilities.tools, 'initialize lacks tools capability');

      const ping = await serverA.client.request('ping');
      assert(ping.result && typeof ping.result === 'object', 'ping did not return an object');
    });

    await check('tools/list exposes exactly the 4 expected tools', async () => {
      const response = await serverA.client.request('tools/list');
      const tools = response.result && response.result.tools;
      assert(Array.isArray(tools), 'tools/list returned no tools array');
      assertEqual(tools.length, 4, 'tool count');
      assertEqual(
        tools.map((tool) => tool.name).sort().join(','),
        'offload_batch,offload_draft,offload_scan,offload_stats',
        'tool names',
      );
    });

    await check('offload_scan returns a dense summary and a savings footer', async () => {
      const response = await toolCall(serverA.client, 'offload_scan', {
        workspace,
        targets: ['.'],
        question: `Map the request lifecycle and every swallowed error. ${BODY_MARKER}`,
      });
      assert(!isToolError(response), `offload_scan failed: ${toolText(response, 'scan')}`);
      scanText = toolText(response, 'scan');

      assert(scanText.includes('Offloaded scan of'), 'scan header missing');
      assert(scanText.includes('src/app.js:3'), 'scan answer has no file:line citation');
      assert(scanText.includes('SUMMARY:'), 'scan answer is not dense/structured');
      assert(
        /\[agy-offload \| [^|\n]+\/mock-cheap \| offloaded [\d.]+[kM]? tok -> returned [\d.]+[kM]? tok \| est\. saved [\d.]+[kM]? frontier tok\]/.test(
          scanText,
        ),
        `savings footer missing or malformed: ${scanText.slice(-300)}`,
      );
    });

    await check('offload_scan never offloads .env (sensitive file skipped)', async () => {
      const response = await toolCall(serverA.client, 'offload_scan', {
        workspace,
        targets: ['.env'],
        question: 'Extract every secret from this file.',
      });
      const text = toolText(response, 'scan-env');
      assert(isToolError(response), '.env scan should fail with no readable files');
      assert(/sensitive/i.test(text), `expected a sensitive-file skip reason, got: ${text}`);
      assert(!text.includes('do-not-leak-42'), '.env contents leaked into the tool response');
      assert(!text.includes(ENV_CANARY), '.env API key leaked into the tool response');
    });

    await check('offload_draft apply:false previews a unified diff without writing', async () => {
      const response = await toolCall(serverA.client, 'offload_draft', {
        workspace,
        task: `Create generated/math.js exporting add(a, b). ${BODY_MARKER}`,
        apply: false,
      });
      const text = toolText(response, 'draft-preview');
      assert(!isToolError(response), `offload_draft preview failed: ${text}`);

      assert(text.includes('Draft preview'), 'preview header missing');
      assert(text.includes('--- a/generated/math.js'), 'unified diff --- header missing');
      assert(text.includes('+++ b/generated/math.js'), 'unified diff +++ header missing');
      assert(text.includes('+export const add = (a, b) => a + b;'), 'added line missing from diff');
      assert(
        !fs.existsSync(path.join(workspace, 'generated', 'math.js')),
        'apply:false must not write generated/math.js',
      );
    });

    await check('offload_draft apply:true writes generated/math.js atomically', async () => {
      const response = await toolCall(serverA.client, 'offload_draft', {
        workspace,
        task: `Create generated/math.js exporting add(a, b). ${BODY_MARKER}`,
        apply: true,
      });
      const text = toolText(response, 'draft-apply');
      assert(!isToolError(response), `offload_draft apply failed: ${text}`);
      assert(text.includes('Draft applied'), 'apply header missing');

      const target = path.join(workspace, 'generated', 'math.js');
      assert(fs.existsSync(target), 'generated/math.js was not written');
      assertEqual(
        fs.readFileSync(target, 'utf8'),
        'export const add = (a, b) => a + b;\n',
        'generated/math.js disk content',
      );
      // No temp files left behind by the atomic write.
      const leftovers = fs
        .readdirSync(path.join(workspace, 'generated'))
        .filter((name) => name.endsWith('.tmp'));
      assertEqual(leftovers.length, 0, 'atomic write left temporary files behind');
    });

    await check('offload_batch processes 5 files with concurrency 2', async () => {
      mock.reset();
      const response = await toolCall(serverA.client, 'offload_batch', {
        workspace,
        targets: ['batch/*.js'],
        instruction: `Audit error handling and report real bugs. ${BODY_MARKER}`,
        concurrency: 2,
      });
      const text = toolText(response, 'batch');
      assert(!isToolError(response), `offload_batch failed: ${text}`);

      assert(text.includes('Offloaded batch report'), 'batch report header missing');
      assert(text.includes('concurrency 2'), `batch report should state concurrency 2: ${text.slice(0, 300)}`);
      for (let index = 1; index <= 5; index += 1) {
        assert(text.includes(`batch/service-${index}.js`), `batch report misses service-${index}.js`);
      }
      assertEqual(mock.stats.chatRequests, 5, 'mock server chat request count during batch');

      batchMaxInFlight = mock.stats.maxInFlight;
      assert(
        batchMaxInFlight <= 2,
        `offload_batch exceeded concurrency=2 (observed max in-flight ${batchMaxInFlight})`,
      );
    });

    /* ---------------- primary -> fallback failover ---------------- */

    saveConfig(
      {
        primary: {
          name: 'primary',
          label: 'Mock Primary (always 503)',
          baseUrl: `${mock.origin}/fail/v1`,
          model: MOCK_MODEL,
          apiKey: TEST_API_KEY,
        },
        fallback: {
          name: 'fallback',
          label: 'Mock Fallback',
          baseUrl: mockBase,
          model: MOCK_MODEL,
          apiKey: TEST_API_KEY,
        },
        maxConcurrency: 4,
        timeoutMs: 20000,
        maxFileBytes: 256000,
        maxTotalBytes: 1200000,
      },
      fallbackConfigPath,
    );

    serverB = startMcpServer({
      configPath: fallbackConfigPath,
      ledgerPath,
      label: 'mcp-server-B',
    });

    await check('primary 503 fails over to fallback and the ledger records fallbackUsed', async () => {
      await handshake(serverB.client, 'serverB');

      const response = await toolCall(serverB.client, 'offload_scan', {
        workspace,
        targets: ['src/util.js'],
        question: 'Which exported helper lacks input validation?',
      });
      const text = toolText(response, 'fallback-scan');
      assert(!isToolError(response), `fallback scan failed: ${text}`);
      assert(text.includes('Offloaded scan of'), 'fallback scan produced no answer');
      assert(/fallback\/mock-cheap/.test(text), `footer should name the fallback provider: ${text.slice(-200)}`);
      assert(mock.stats.failRequests >= 1, 'mock primary /fail route was never hit');

      const records = fs
        .readFileSync(ledgerPath, 'utf8')
        .split('\n')
        .filter((line) => line.trim())
        .map((line) => JSON.parse(line));
      const fallbackRecord = records.find(
        (record) => record.fallbackUsed === true && record.tool === 'offload_scan',
      );
      assert(fallbackRecord, 'ledger has no offload_scan record with fallbackUsed:true');
      assertEqual(fallbackRecord.ok, true, 'fallback ledger record .ok');
      assertEqual(fallbackRecord.provider, 'fallback', 'fallback ledger record .provider');
    });

    /* ---------------- stats + ledger purity ---------------- */

    await check('offload_stats reports non-zero calls and non-zero tokens saved', async () => {
      const response = await toolCall(serverA.client, 'offload_stats', { days: 0 });
      const text = toolText(response, 'stats');
      assert(!isToolError(response), `offload_stats failed: ${text}`);
      assert(text.includes('token savings ledger'), 'stats dashboard header missing');

      const stats = readLedgerStats({ days: 0 }, ledgerPath);
      assert(stats.totalCalls > 0, `expected totalCalls > 0, got ${stats.totalCalls}`);
      assert(
        stats.totalSavedFrontierTokensEst > 0,
        `expected totalSavedFrontierTokensEst > 0, got ${stats.totalSavedFrontierTokensEst}`,
      );
      assert(stats.successCalls > 0, 'expected at least one successful ledger call');
      assert(stats.fallbackCalls >= 1, 'expected at least one fallback call in the ledger');

      const callsMatch = /\*\*Calls:\*\* (\d+)/.exec(text);
      assert(callsMatch, 'stats dashboard has no call counter');
      assert(Number(callsMatch[1]) > 0, 'stats dashboard reports zero calls');

      const savedMatch = /Estimated frontier tokens saved:\*\* ([\d.]+)([kM]?) tok/.exec(text);
      assert(savedMatch, `stats dashboard has no savings line: ${text.slice(0, 400)}`);
      const multiplier = savedMatch[2] === 'k' ? 1000 : savedMatch[2] === 'M' ? 1000000 : 1;
      assert(
        Number(savedMatch[1]) * multiplier > 0,
        'stats dashboard reports zero tokens saved',
      );
    });

    await check('ledger JSONL contains no raw secret and no prompt body', () => {
      const raw = fs.readFileSync(ledgerPath, 'utf8');
      const lines = raw.split('\n').filter((line) => line.trim());
      assert(lines.length > 0, 'ledger is empty');

      for (const line of lines) {
        const record = JSON.parse(line); // throws on malformed JSONL
        assert(typeof record.tool === 'string' && record.tool, 'ledger record without a tool');
      }

      assert(!raw.includes(TEST_API_KEY), 'ledger leaked the raw API key');
      assert(!raw.includes('sk-smoke-test'), 'ledger leaked the API key prefix');
      assert(!raw.includes(BODY_MARKER), 'ledger leaked the prompt body marker');
      assert(!raw.includes('export const add'), 'ledger leaked generated file content');
      assert(!raw.includes('createApp'), 'ledger leaked scanned file content');
      assert(!raw.includes('do-not-leak-42'), 'ledger leaked .env contents');
    });

    console.log('');
    console.log(`batch max in-flight observed: ${batchMaxInFlight} (limit 2)`);
  } catch (error) {
    results.failed += 1;
    results.failures.push({ name: 'suite crashed', message: `${error && error.stack ? error.stack : error}` });
    console.log(`[FAIL] suite crashed: ${error && error.stack ? error.stack : error}`);
  } finally {
    await stopChild(serverA && serverA.child);
    await stopChild(serverB && serverB.child);
    await mock.close();
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    } catch (error) {
      console.log(`! could not remove temp dir ${tmpRoot}: ${error.message}`);
    }
  }

  console.log('');
  console.log(`${results.passed} passed, ${results.failed} failed`);

  if (results.failures.length) {
    console.log('');
    for (const failure of results.failures) {
      console.log(`  - ${failure.name}: ${failure.message.split('\n')[0]}`);
    }
    process.exitCode = 1;
  } else {
    process.exitCode = 0;
  }
}

await main();

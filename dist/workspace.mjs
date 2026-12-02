/**
 * agy-offload :: workspace
 *
 * Security-first workspace helpers: path containment, zero-dependency file
 * collection with glob support, lightweight unified diffs and two-phase
 * atomic file application with rollback.
 */

import fs from 'node:fs';
import path from 'node:path';

/** Directories that are never worth reading (noise + secrets + build output). */
export const DEFAULT_SKIP_DIRS = Object.freeze([
  'node_modules',
  '.git',
  'dist',
  'build',
  '.next',
  '__pycache__',
  '.venv',
  'vendor',
]);

/** Filenames / basename globs that must never be read or overwritten blindly. */
export const DEFAULT_SENSITIVE_GLOBS = Object.freeze([
  '.env',
  '.env.*',
  '*.pem',
  '*.key',
  '*id_rsa*',
  '*id_ed25519*',
]);

const MAX_DIFF_CELLS = 1000000;
const DEFAULT_CONTEXT = 3;

/* ------------------------------------------------------------------ *
 * Small helpers
 * ------------------------------------------------------------------ */

function toPosix(p) {
  return String(p ?? '').replace(/\\/g, '/').replace(/^\.\//, '');
}

function positiveInt(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

function isInside(root, target) {
  const rel = path.relative(root, target);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function safeRealpath(target) {
  try {
    return fs.realpathSync.native ? fs.realpathSync.native(target) : fs.realpathSync(target);
  } catch {
    return null;
  }
}

function nearestExisting(target) {
  let current = target;
  for (;;) {
    try {
      fs.lstatSync(current);
      return current;
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return null;
      current = parent;
    }
  }
}

/* ------------------------------------------------------------------ *
 * Glob -> RegExp
 * ------------------------------------------------------------------ */

const escapeChar = (char) => (/[.*+?^${}()|[\]\\]/.test(char) ? `\\${char}` : char);

const escapeLiteral = (text) => String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Convert a simple glob (`src/**\/*.ts`, `*.md`, `**\/*.py`, `{a,b}`) into a
 * RegExp anchored on the whole POSIX-style relative path. Zero dependencies.
 *
 * @param {string} pattern
 * @returns {RegExp}
 */
export function globToRegExp(pattern) {
  let p = toPosix(pattern);
  if (p.startsWith('/')) p = p.slice(1);

  let source = '';
  for (let i = 0; i < p.length; i += 1) {
    const char = p[i];

    if (char === '*') {
      if (p[i + 1] === '*') {
        i += 1;
        if (p[i + 1] === '/') {
          i += 1;
          source += '(?:[^/]+/)*';
        } else {
          source += '.*';
        }
      } else {
        source += '[^/]*';
      }
    } else if (char === '?') {
      source += '[^/]';
    } else if (char === '[') {
      const close = p.indexOf(']', i + 1);
      if (close === -1) {
        source += '\\[';
      } else {
        let cls = p.slice(i + 1, close);
        if (cls.startsWith('!')) cls = `^${cls.slice(1)}`;
        source += `[${cls.replace(/\\/g, '\\\\')}]`;
        i = close;
      }
    } else if (char === '{') {
      const close = p.indexOf('}', i + 1);
      if (close === -1) {
        source += '\\{';
      } else {
        const options = p
          .slice(i + 1, close)
          .split(',')
          .map((option) => escapeLiteral(option));
        source += `(?:${options.join('|')})`;
        i = close;
      }
    } else {
      source += escapeChar(char);
    }
  }

  return new RegExp(`^${source}$`);
}

const globCache = new Map();

function cachedGlob(pattern) {
  const key = String(pattern);
  let regex = globCache.get(key);
  if (!regex) {
    regex = globToRegExp(key);
    globCache.set(key, regex);
  }
  return regex;
}

function looksLikeGlob(target) {
  return /[*?[{]/.test(target);
}

/**
 * True when a workspace-relative path looks like a sensitive file
 * (.env, *.pem, *.key, private SSH keys, ...).
 */
export function isSensitivePath(relPath, patterns = DEFAULT_SENSITIVE_GLOBS) {
  const base = toPosix(relPath).split('/').pop() || '';
  if (!base) return false;
  return patterns.some((pattern) => cachedGlob(pattern).test(base));
}

/* ------------------------------------------------------------------ *
 * Path containment
 * ------------------------------------------------------------------ */

/**
 * Resolve a user-supplied path inside `workspaceDir`, refusing escapes
 * (`..` traversal) and symlinks that point outside the workspace.
 *
 * @param {string} workspaceDir
 * @param {string} relOrAbsPath
 * @returns {string} absolute, contained path
 */
export function resolveSafePath(workspaceDir, relOrAbsPath) {
  if (typeof workspaceDir !== 'string' || !workspaceDir.trim()) {
    throw new Error('workspaceDir is required.');
  }
  if (typeof relOrAbsPath !== 'string' || !relOrAbsPath.trim()) {
    throw new Error('A non-empty path is required.');
  }
  if (relOrAbsPath.includes('\0')) {
    throw new Error(`Invalid path "${relOrAbsPath}": contains a NUL byte.`);
  }

  const root = path.resolve(workspaceDir);
  const target = path.resolve(root, relOrAbsPath);

  if (!isInside(root, target)) {
    throw new Error(
      `Refusing to access "${relOrAbsPath}": path escapes the workspace (${root}).`,
    );
  }

  // Symlink containment: compare real paths of the workspace root and the
  // nearest existing ancestor of the target (works for not-yet-created files).
  const realRoot = safeRealpath(root);
  if (realRoot) {
    const existing = nearestExisting(target);
    if (existing) {
      const realExisting = safeRealpath(existing);
      if (realExisting && !isInside(realRoot, realExisting)) {
        throw new Error(
          `Refusing to access "${relOrAbsPath}": symlink escapes the workspace (${realExisting}).`,
        );
      }
    }
  }

  return target;
}

/* ------------------------------------------------------------------ *
 * Collection
 * ------------------------------------------------------------------ */

/**
 * Collect workspace files matching explicit paths, directories or globs.
 *
 * @param {string} workspaceDir
 * @param {string[]|string} targets
 * @param {object} [options]
 * @returns {{files: Array<{relPath: string, content: string, bytes: number, lines: number, truncated: boolean}>, skipped: Array<{relPath: string, reason: string}>, totalBytes: number}}
 */
export function collectFiles(workspaceDir, targets, options = {}) {
  const root = path.resolve(workspaceDir);
  if (!fs.existsSync(root)) {
    throw new Error(`Workspace directory does not exist: ${root}`);
  }

  const opts = options && typeof options === 'object' ? options : {};
  const maxFileBytes = positiveInt(opts.maxFileBytes, 256000);
  const maxTotalBytes = positiveInt(opts.maxTotalBytes, 1200000);
  const maxFiles = positiveInt(opts.maxFiles, 500);
  const includeHidden = opts.includeHidden !== false;
  const skipDirs = new Set(
    (Array.isArray(opts.skipDirs) && opts.skipDirs.length ? opts.skipDirs : DEFAULT_SKIP_DIRS).map(
      (dir) => String(dir).toLowerCase(),
    ),
  );
  const sensitivePatterns = Array.isArray(opts.sensitivePatterns)
    ? opts.sensitivePatterns
    : DEFAULT_SENSITIVE_GLOBS;

  const requested = Array.isArray(targets)
    ? targets.filter((target) => typeof target === 'string' && target.trim())
    : typeof targets === 'string' && targets.trim()
      ? [targets]
      : [];
  const list = requested.length ? requested : ['.'];

  const files = [];
  const skipped = [];
  const seen = new Set();
  let totalBytes = 0;

  function addFile(absPath, relPathHint) {
    if (seen.has(absPath)) return;
    const relPath = toPosix(relPathHint || path.relative(root, absPath));

    if (files.length >= maxFiles) {
      skipped.push({ relPath, reason: `max file count (${maxFiles}) reached` });
      return;
    }
    if (isSensitivePath(relPath, sensitivePatterns)) {
      skipped.push({ relPath, reason: 'sensitive file (never offloaded)' });
      return;
    }

    let stats;
    try {
      stats = fs.statSync(absPath);
    } catch (err) {
      skipped.push({ relPath, reason: `unreadable (${(err && err.code) || 'error'})` });
      return;
    }
    if (!stats.isFile()) {
      skipped.push({ relPath, reason: 'not a regular file' });
      return;
    }

    seen.add(absPath);

    if (stats.size === 0) {
      files.push({ relPath, content: '', bytes: 0, lines: 0, truncated: false });
      return;
    }

    const remaining = maxTotalBytes - totalBytes;
    if (remaining <= 0) {
      skipped.push({
        relPath,
        reason: `total byte budget (${maxTotalBytes} bytes) exhausted`,
      });
      return;
    }

    const limit = Math.min(stats.size, maxFileBytes, remaining);
    let buffer;
    try {
      const fd = fs.openSync(absPath, 'r');
      try {
        const chunk = Buffer.allocUnsafe(limit);
        const read = fs.readSync(fd, chunk, 0, limit, 0);
        buffer = chunk.subarray(0, read);
      } finally {
        fs.closeSync(fd);
      }
    } catch (err) {
      skipped.push({ relPath, reason: `unreadable (${(err && err.code) || 'error'})` });
      return;
    }

    if (buffer.includes(0)) {
      skipped.push({ relPath, reason: 'binary file' });
      return;
    }

    const content = buffer.toString('utf8');
    const truncated = limit < stats.size;
    totalBytes += buffer.length;

    files.push({
      relPath,
      content,
      bytes: stats.size,
      lines: content ? content.split('\n').length : 0,
      truncated,
    });
  }

  function walk(absDir, relDir, matcher) {
    let entries;
    try {
      entries = fs.readdirSync(absDir, { withFileTypes: true });
    } catch (err) {
      skipped.push({
        relPath: relDir || '.',
        reason: `unreadable directory (${(err && err.code) || 'error'})`,
      });
      return;
    }

    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      const abs = path.join(absDir, entry.name);
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name;

      if (entry.isSymbolicLink()) {
        skipped.push({ relPath: rel, reason: 'symlink skipped' });
        continue;
      }

      if (entry.isDirectory()) {
        if (skipDirs.has(entry.name.toLowerCase())) continue;
        if (!includeHidden && entry.name.startsWith('.')) continue;
        walk(abs, rel, matcher);
        continue;
      }

      if (!entry.isFile()) {
        skipped.push({ relPath: rel, reason: 'not a regular file' });
        continue;
      }
      if (matcher && !matcher(rel)) continue;
      addFile(abs, rel);
    }
  }

  for (const rawTarget of list) {
    const target = rawTarget.trim();

    if (looksLikeGlob(target)) {
      const matcher = cachedGlob(target);
      walk(root, '', (rel) => matcher.test(rel));
      continue;
    }

    const abs = resolveSafePath(root, target);
    let stats;
    try {
      stats = fs.statSync(abs);
    } catch {
      skipped.push({ relPath: toPosix(target), reason: 'not found' });
      continue;
    }

    if (stats.isDirectory()) {
      walk(abs, toPosix(path.relative(root, abs)));
    } else if (stats.isFile()) {
      addFile(abs, path.relative(root, abs));
    } else {
      skipped.push({ relPath: toPosix(target), reason: 'not a regular file' });
    }
  }

  files.sort((a, b) => a.relPath.localeCompare(b.relPath));

  return { files, skipped, totalBytes };
}

/* ------------------------------------------------------------------ *
 * Diffing
 * ------------------------------------------------------------------ */

function splitLines(text) {
  return String(text ?? '').split('\n');
}

function lcsOps(oldLines, newLines) {
  const n = oldLines.length;
  const m = newLines.length;

  if (n === 0 && m === 0) return [];
  if (n === 0) return newLines.map((text) => ({ type: 'ins', text }));
  if (m === 0) return oldLines.map((text) => ({ type: 'del', text }));

  if ((n + 1) * (m + 1) > MAX_DIFF_CELLS) {
    // Too large for an LCS table: emit one coarse replace hunk.
    return [
      ...oldLines.map((text) => ({ type: 'del', text })),
      ...newLines.map((text) => ({ type: 'ins', text })),
    ];
  }

  const width = m + 1;
  const dp = new Uint32Array((n + 1) * width);

  for (let i = n - 1; i >= 0; i -= 1) {
    const rowBase = i * width;
    const nextBase = (i + 1) * width;
    for (let j = m - 1; j >= 0; j -= 1) {
      dp[rowBase + j] =
        oldLines[i] === newLines[j]
          ? dp[nextBase + j + 1] + 1
          : Math.max(dp[nextBase + j], dp[rowBase + j + 1]);
    }
  }

  const ops = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (oldLines[i] === newLines[j]) {
      ops.push({ type: 'eq', text: oldLines[i] });
      i += 1;
      j += 1;
    } else if (dp[(i + 1) * width + j] >= dp[i * width + j + 1]) {
      ops.push({ type: 'del', text: oldLines[i] });
      i += 1;
    } else {
      ops.push({ type: 'ins', text: newLines[j] });
      j += 1;
    }
  }
  while (i < n) {
    ops.push({ type: 'del', text: oldLines[i] });
    i += 1;
  }
  while (j < m) {
    ops.push({ type: 'ins', text: newLines[j] });
    j += 1;
  }
  return ops;
}

function diffOps(oldLines, newLines) {
  let start = 0;
  const minLength = Math.min(oldLines.length, newLines.length);
  while (start < minLength && oldLines[start] === newLines[start]) start += 1;

  let endOld = oldLines.length;
  let endNew = newLines.length;
  while (endOld > start && endNew > start && oldLines[endOld - 1] === newLines[endNew - 1]) {
    endOld -= 1;
    endNew -= 1;
  }

  const middle = lcsOps(oldLines.slice(start, endOld), newLines.slice(start, endNew));

  const ops = [];
  for (let i = 0; i < start; i += 1) ops.push({ type: 'eq', text: oldLines[i] });
  ops.push(...middle);
  for (let i = endOld; i < oldLines.length; i += 1) ops.push({ type: 'eq', text: oldLines[i] });
  return ops;
}

function buildDiff(relPath, oldText, newText, options = {}) {
  const label = toPosix(relPath || 'file');
  const context = positiveInt(options.context, DEFAULT_CONTEXT);
  const maxHunks = positiveInt(options.maxHunks, 20);
  const maxChars = positiveInt(options.maxChars, 20000);

  const oldValue = oldText === undefined || oldText === null ? '' : String(oldText);
  const newValue = newText === undefined || newText === null ? '' : String(newText);

  if (oldValue === newValue) {
    return { diff: '', linesAdded: 0, linesRemoved: 0, changed: false };
  }

  const ops = diffOps(splitLines(oldValue), splitLines(newValue));

  let linesAdded = 0;
  let linesRemoved = 0;
  for (const op of ops) {
    if (op.type === 'ins') linesAdded += 1;
    else if (op.type === 'del') linesRemoved += 1;
  }

  if (!linesAdded && !linesRemoved) {
    return { diff: '', linesAdded: 0, linesRemoved: 0, changed: false };
  }

  let oldLine = 1;
  let newLine = 1;
  const rows = ops.map((op) => {
    const row = { type: op.type, text: op.text, oldLine, newLine };
    if (op.type === 'eq') {
      oldLine += 1;
      newLine += 1;
    } else if (op.type === 'del') {
      oldLine += 1;
    } else {
      newLine += 1;
    }
    return row;
  });

  const changeIndexes = [];
  for (let index = 0; index < rows.length; index += 1) {
    if (rows[index].type !== 'eq') changeIndexes.push(index);
  }
  if (!changeIndexes.length) {
    return { diff: '', linesAdded: 0, linesRemoved: 0, changed: false };
  }

  const ranges = [];
  let rangeStart = Math.max(0, changeIndexes[0] - context);
  let rangeEnd = Math.min(rows.length - 1, changeIndexes[0] + context);
  for (const index of changeIndexes.slice(1)) {
    if (index - context <= rangeEnd + 1) {
      rangeEnd = Math.min(rows.length - 1, index + context);
    } else {
      ranges.push([rangeStart, rangeEnd]);
      rangeStart = Math.max(0, index - context);
      rangeEnd = Math.min(rows.length - 1, index + context);
    }
  }
  ranges.push([rangeStart, rangeEnd]);

  const lines = [];
  let truncated = false;
  let emitted = 0;

  for (const [from, to] of ranges) {
    if (emitted >= maxHunks) {
      truncated = true;
      break;
    }
    const slice = rows.slice(from, to + 1);
    const oldCount = slice.filter((row) => row.type !== 'ins').length;
    const newCount = slice.filter((row) => row.type !== 'del').length;
    const oldStart = oldCount === 0 ? slice[0].oldLine - 1 : slice[0].oldLine;
    const newStart = newCount === 0 ? slice[0].newLine - 1 : slice[0].newLine;

    lines.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
    for (const row of slice) {
      const prefix = row.type === 'eq' ? ' ' : row.type === 'del' ? '-' : '+';
      lines.push(prefix + row.text);
    }
    emitted += 1;
  }

  let diff = `--- a/${label}\n+++ b/${label}\n${lines.join('\n')}\n`;

  if (truncated) {
    diff += `... diff truncated: showing first ${maxHunks} of ${ranges.length} hunks ...\n`;
  }
  if (diff.length > maxChars) {
    diff = `${diff.slice(0, maxChars)}\n... diff truncated at ${maxChars} characters ...\n`;
  }

  return { diff, linesAdded, linesRemoved, changed: true };
}

/**
 * Generate a compact unified diff between two texts.
 *
 * @param {string} relPath label used in the ---/+++ headers
 * @param {string} oldText
 * @param {string} newText
 * @param {{context?: number, maxHunks?: number, maxChars?: number}} [options]
 * @returns {string} unified diff ('' when identical)
 */
export function createUnifiedDiff(relPath, oldText, newText, options = {}) {
  return buildDiff(relPath, oldText, newText, options).diff;
}

/* ------------------------------------------------------------------ *
 * Applying changes
 * ------------------------------------------------------------------ */

function writeFileAtomic(absPath, content) {
  const dir = path.dirname(absPath);
  fs.mkdirSync(dir, { recursive: true });

  let mode;
  try {
    mode = fs.statSync(absPath).mode;
  } catch {
    mode = undefined;
  }

  const tmpPath = path.join(
    dir,
    `.${path.basename(absPath)}.${process.pid}.${Date.now()}.${Math.random()
      .toString(36)
      .slice(2, 8)}.tmp`,
  );

  fs.writeFileSync(tmpPath, content, 'utf8');
  try {
    fs.renameSync(tmpPath, absPath);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      /* ignore cleanup failure */
    }
    throw err;
  }

  if (mode !== undefined && process.platform !== 'win32') {
    try {
      fs.chmodSync(absPath, mode & 0o777);
    } catch {
      /* best effort */
    }
  }
}

/**
 * Apply `{ path, content }` changes inside the workspace.
 *
 * Phase 1 validates every path (containment) and computes diffs.
 * Phase 2 writes atomically, rolling back all touched files on any failure.
 *
 * @param {string} workspaceDir
 * @param {Array<{path: string, content: string}>} changes
 * @param {{dryRun?: boolean}} [options]
 * @returns {{applied: boolean, dryRun: boolean, files: Array<{path: string, action: 'create'|'update', linesAdded: number, linesRemoved: number, diff: string}>}}
 */
export function applyFileChanges(workspaceDir, changes, options = {}) {
  const root = path.resolve(workspaceDir);
  if (!fs.existsSync(root)) {
    throw new Error(`Workspace directory does not exist: ${root}`);
  }

  const dryRun = options && options.dryRun === true;
  const list = Array.isArray(changes) ? changes : [];

  // --- Phase 1: validate every path before touching the filesystem ---------
  const planned = new Map();
  for (const change of list) {
    if (!change || typeof change !== 'object') {
      throw new Error('Each change must be an object shaped like { path, content }.');
    }
    if (typeof change.path !== 'string' || !change.path.trim()) {
      throw new Error('Each change requires a non-empty "path" string.');
    }
    if (typeof change.content !== 'string') {
      throw new Error(`Change for "${change.path}" requires "content" to be a string.`);
    }

    const absPath = resolveSafePath(root, change.path);
    const relPath = toPosix(path.relative(root, absPath));

    if (isSensitivePath(relPath)) {
      throw new Error(`Refusing to modify sensitive file "${relPath}".`);
    }

    // Last write wins, but keep the first-seen order.
    planned.set(absPath, { absPath, relPath, content: change.content });
  }

  const results = [];
  for (const entry of planned.values()) {
    let exists = false;
    let previous = '';
    try {
      const stats = fs.statSync(entry.absPath);
      if (stats.isDirectory()) {
        throw new Error(`Refusing to overwrite directory "${entry.relPath}".`);
      }
      exists = true;
      previous = fs.readFileSync(entry.absPath, 'utf8');
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        exists = false;
        previous = '';
      } else {
        throw err;
      }
    }

    const diff = buildDiff(entry.relPath, previous, entry.content);
    results.push({
      path: entry.relPath,
      action: exists ? 'update' : 'create',
      linesAdded: diff.linesAdded,
      linesRemoved: diff.linesRemoved,
      diff: diff.diff,
    });
  }

  if (dryRun) {
    return { applied: false, dryRun: true, files: results };
  }

  // --- Phase 2: write atomically, roll back everything on failure ----------
  const snapshots = [];
  try {
    for (const entry of planned.values()) {
      let previous = null;
      try {
        previous = fs.readFileSync(entry.absPath, 'utf8');
      } catch (err) {
        if (!err || err.code !== 'ENOENT') throw err;
        previous = null;
      }
      snapshots.push({ absPath: entry.absPath, previous });
      writeFileAtomic(entry.absPath, entry.content);
    }
  } catch (err) {
    const rollbackIssues = [];
    for (const snapshot of snapshots.slice().reverse()) {
      try {
        if (snapshot.previous === null) {
          try {
            fs.unlinkSync(snapshot.absPath);
          } catch (unlinkErr) {
            if (!unlinkErr || unlinkErr.code !== 'ENOENT') throw unlinkErr;
          }
        } else {
          writeFileAtomic(snapshot.absPath, snapshot.previous);
        }
      } catch (rollbackErr) {
        rollbackIssues.push(`${toPosix(path.relative(root, snapshot.absPath))}: ${rollbackErr.message}`);
      }
    }

    const failure = new Error(
      `Failed to apply file changes: ${err.message}${
        rollbackIssues.length
          ? ` (rollback incomplete: ${rollbackIssues.join('; ')})`
          : ' (all changes rolled back)'
      }`,
    );
    failure.code = 'APPLY_FAILED';
    failure.rolledBack = rollbackIssues.length === 0;
    failure.rollbackIssues = rollbackIssues;
    failure.cause = err;
    throw failure;
  }

  return { applied: true, dryRun: false, files: results };
}

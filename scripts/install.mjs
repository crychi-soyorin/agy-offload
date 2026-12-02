#!/usr/bin/env node
/**
 * agy-offload :: install
 *
 * Cross-platform one-command installer for the Antigravity plugin bundle.
 *
 *   node scripts/install.mjs                     # -> ~/.gemini/config/plugins/agy-offload
 *   node scripts/install.mjs --target <dir>      # custom destination
 *   node scripts/install.mjs --dry-run           # show what would be copied
 *   node scripts/install.mjs --uninstall         # remove the plugin (keeps config + ledger)
 *
 * Never touches ~/.gemini/config/agy-offload.json (your provider config) or
 * ~/.gemini/config/agy-offload-ledger.jsonl (your savings ledger).
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const PLUGIN_ID = 'agy-offload';
const PLUGIN_VERSION = '1.0.0';

/** Files/dirs copied into the installed plugin. */
const BUNDLE_ENTRIES = [
  'plugin.json',
  'mcp_config.json',
  'rules',
  'skills',
  'assets',
  'dist',
  'scripts',
  'README.md',
  'LICENSE',
];

/** Never copied, even if present inside a bundled directory. */
const SKIP_NAMES = new Set([
  '.git',
  '.github',
  'node_modules',
  'tests',
  'test',
  '__tests__',
  '.DS_Store',
  'Thumbs.db',
  'agy-offload.json',
  'agy-offload-ledger.jsonl',
]);

const SKIP_SUFFIXES = ['.log', '.tmp', '.tsbuildinfo'];

const SOURCE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CONFIG_FILE = path.join(os.homedir(), '.gemini', 'config', 'agy-offload.json');
const LEDGER_FILE = path.join(os.homedir(), '.gemini', 'config', 'agy-offload-ledger.jsonl');

function defaultTarget() {
  return path.join(os.homedir(), '.gemini', 'config', 'plugins', PLUGIN_ID);
}

function printHelp() {
  process.stdout.write(
    [
      `agy-offload installer v${PLUGIN_VERSION}`,
      '',
      'Usage:',
      '  node scripts/install.mjs                   Install into ~/.gemini/config/plugins/agy-offload',
      '  node scripts/install.mjs --target <dir>    Install into a custom directory',
      '  node scripts/install.mjs --dry-run         Preview the copy without writing',
      '  node scripts/install.mjs --uninstall       Remove the installed plugin',
      '  node scripts/install.mjs --help            Show this help',
      '',
      `Source bundle: ${SOURCE_ROOT}`,
      `Config file (always preserved): ${CONFIG_FILE}`,
      `Ledger file (always preserved): ${LEDGER_FILE}`,
      '',
    ].join('\n'),
  );
}

function parseArgs(argv) {
  const options = { target: null, uninstall: false, dryRun: false, help: false };

  for (let index = 0; index < argv.length; index += 1) {
    const raw = argv[index];
    const eq = raw.indexOf('=');
    const name = raw.startsWith('--') ? (eq === -1 ? raw.slice(2) : raw.slice(2, eq)) : '';
    const inline = eq === -1 ? undefined : raw.slice(eq + 1).trim();

    if (name === 'uninstall' || name === 'dry-run' || name === 'help' || name === 'target') {
      let value = inline;
      if (name === 'target' && value === undefined) {
        value = argv[index + 1];
        if (value === undefined || value.startsWith('--')) {
          throw new Error('--target requires a directory path.');
        }
        index += 1;
      }
      if (name === 'target') options.target = path.resolve(value);
      else if (name === 'uninstall') options.uninstall = true;
      else if (name === 'dry-run') options.dryRun = true;
      else options.help = true;
      continue;
    }

    throw new Error(`Unknown option "${raw}". Run with --help to see the supported options.`);
  }

  return options;
}

function shouldSkip(sourcePath) {
  const base = path.basename(sourcePath);
  if (SKIP_NAMES.has(base)) return true;
  if (SKIP_SUFFIXES.some((suffix) => base.endsWith(suffix))) return true;
  return false;
}

function countFiles(dir) {
  let total = 0;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of entries) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) total += countFiles(abs);
    else if (entry.isFile()) total += 1;
  }
  return total;
}

function humanBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${n} B`;
}

function dirSize(dir) {
  let total = 0;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of entries) {
    const abs = path.join(dir, entry.name);
    try {
      if (entry.isDirectory()) total += dirSize(abs);
      else if (entry.isFile()) total += fs.statSync(abs).size;
    } catch {
      /* ignore unreadable entries */
    }
  }
  return total;
}

function printPostInstall(target) {
  process.stdout.write(
    [
      '',
      '✓ Installed / 安装完成',
      `  → ${target}`,
      '',
      'Next steps / 后续步骤:',
      '  1. Configure a provider / 配置模型服务商:',
      `       node "${path.join(target, 'scripts', 'setup.mjs')}"`,
      '     (or run it from this repo: node scripts/setup.mjs)',
      '',
      '  2. In Antigravity: Customizations → Plugins → enable "agy-offload"',
      '     在 Antigravity 的 Customizations 中启用 "agy-offload" 插件（MCP 服务名: offload）。',
      '',
      '  3. Try it / 试试看:',
      '       "Offload a scan of src/ and cite file:line evidence."',
      '       "Draft unit tests for utils/parser.ts (preview the diff first)."',
      '       "Show my token savings."',
      '',
      `  Config / 配置: ${CONFIG_FILE}`,
      `  Ledger / 账本: ${LEDGER_FILE}`,
      '',
      'Uninstall / 卸载: node scripts/install.mjs --uninstall',
      '',
    ].join('\n'),
  );
}

function uninstall(target) {
  const configDir = path.dirname(CONFIG_FILE);
  const resolvedTarget = path.resolve(target);
  const resolvedConfigDir = path.resolve(configDir);

  if (resolvedTarget === resolvedConfigDir || resolvedConfigDir.startsWith(`${resolvedTarget}${path.sep}`)) {
    throw new Error(
      `Refusing to remove "${resolvedTarget}": it contains your agy-offload config/ledger directory.`,
    );
  }
  if (resolvedTarget === path.parse(resolvedTarget).root) {
    throw new Error('Refusing to remove a filesystem root.');
  }

  if (!fs.existsSync(resolvedTarget)) {
    process.stdout.write(`\n· Nothing to remove: ${resolvedTarget} does not exist.\n\n`);
    return 0;
  }

  const files = countFiles(resolvedTarget);
  fs.rmSync(resolvedTarget, { recursive: true, force: true });

  process.stdout.write(
    [
      '',
      '✓ Uninstalled / 已卸载',
      `  - removed ${resolvedTarget} (${files} file(s))`,
      '',
      'Preserved / 已保留:',
      `  · ${CONFIG_FILE}${fs.existsSync(CONFIG_FILE) ? '' : ' (not present)'}`,
      `  · ${LEDGER_FILE}${fs.existsSync(LEDGER_FILE) ? '' : ' (not present)'}`,
      '',
      'Your API keys and token-savings history were left untouched.',
      '你的 API Key 与节省记录已完整保留，重新安装后可直接继续使用。',
      '',
    ].join('\n'),
  );
  return 0;
}

function install(target, dryRun) {
  if (!fs.existsSync(SOURCE_ROOT)) {
    throw new Error(`Source directory not found: ${SOURCE_ROOT}`);
  }

  const plan = [];
  for (const entry of BUNDLE_ENTRIES) {
    const source = path.join(SOURCE_ROOT, entry);
    if (!fs.existsSync(source)) {
      plan.push({ entry, source, present: false });
      continue;
    }
    plan.push({ entry, source, present: true, files: countFiles(source) });
  }

  const missing = plan.filter((item) => !item.present).map((item) => item.entry);
  const present = plan.filter((item) => item.present);

  if (!present.length) {
    throw new Error(`Nothing to install from ${SOURCE_ROOT}. Is the bundle complete?`);
  }

  process.stdout.write(
    [
      '',
      `agy-offload v${PLUGIN_VERSION} installer`,
      `  source: ${SOURCE_ROOT}`,
      `  target: ${target}`,
      `  mode  : ${dryRun ? 'dry run (no files written)' : 'install'}`,
      '',
      'Bundle:',
      ...plan.map((item) =>
        item.present ? `  ✓ ${item.entry} (${item.files} file(s))` : `  · ${item.entry} (not present, skipped)`,
      ),
      '',
    ].join('\n'),
  );

  if (dryRun) {
    process.stdout.write('Dry run complete — nothing was written.\n\n');
    return 0;
  }

  fs.mkdirSync(target, { recursive: true });

  for (const item of present) {
    const destination = path.join(target, item.entry);
    const stats = fs.statSync(item.source);
    if (stats.isDirectory()) {
      fs.cpSync(item.source, destination, {
        recursive: true,
        force: true,
        filter: (src) => !shouldSkip(src),
      });
    } else {
      fs.copyFileSync(item.source, destination);
    }
    process.stdout.write(`  → ${item.entry}\n`);
  }

  if (missing.length) {
    process.stdout.write(`\n! Not found in the source bundle: ${missing.join(', ')}\n`);
  }

  const totalFiles = countFiles(target);
  process.stdout.write(
    `\nInstalled ${totalFiles} file(s), ${humanBytes(dirSize(target))} at ${target}\n`,
  );

  // Sanity check the two files Antigravity actually needs.
  for (const required of ['plugin.json', 'mcp_config.json', 'dist/mcp-server.mjs']) {
    const abs = path.join(target, required);
    if (!fs.existsSync(abs)) {
      process.stderr.write(`! Warning: expected "${required}" is missing from the installed bundle.\n`);
    }
  }

  printPostInstall(target);
  return 0;
}

function main(argv) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (err) {
    process.stderr.write(`\n! ${err.message}\n\n`);
    printHelp();
    return 1;
  }

  if (options.help) {
    printHelp();
    return 0;
  }

  const target = options.target || defaultTarget();

  try {
    if (options.uninstall) return uninstall(target);
    return install(target, options.dryRun);
  } catch (err) {
    process.stderr.write(`\n! ${err && err.message ? err.message : String(err)}\n\n`);
    return 1;
  }
}

try {
  process.exitCode = main(process.argv.slice(2));
} catch (err) {
  process.stderr.write(`\n! Unexpected installer failure: ${err && err.message ? err.message : String(err)}\n\n`);
  process.exitCode = 1;
}

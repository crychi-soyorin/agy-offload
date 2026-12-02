---
name: agy-offload
description: Offload heavy reads, multi-file sweeps and large drafts to a cheap OpenAI-compatible model (DeepSeek / SiliconFlow / OpenRouter / Ollama). Returns dense, citation-backed summaries with exact file:line evidence instead of raw file bodies, previews diffs before writing, and tracks estimated frontier tokens saved. Use when a task would otherwise pull many large files, long logs or long boilerplate drafts into the main context.
---

# agy-offload

Move token-heavy work off the frontier model: read, summarize and draft on a
cheap model, return only the compact result.

## The four tools

### `offload_scan`
Read files locally and answer a question about them with evidence.

```json
{
  "workspace": "/abs/path/to/repo",
  "targets": ["src/**/*.ts", "docs/architecture.md"],
  "question": "Map the request lifecycle and cite every file:line that mutates auth state.",
  "max_output_chars": 6000
}
```

- `targets` accepts file paths, directories or globs.
- Answer is dense, structured and always `path:line`-cited — never a file dump.
- Truncated cleanly at `max_output_chars` (default 6000).

### `offload_draft`
Generate whole files (tests, docs, boilerplate, refactors) and diff them first.

```json
{
  "workspace": "/abs/path/to/repo",
  "task": "Add Vitest unit tests for parseExpression covering operator precedence.",
  "context_files": ["src/parser.ts", "tests/lexer.test.ts"],
  "target_files": ["tests/parser.test.ts"],
  "apply": false
}
```

- `apply: false` (default) → unified diffs only, nothing written.
- `apply: true` → atomic write with automatic rollback on any failure.
- `target_files` is an allowlist (paths or globs); anything else is rejected.
- Malformed model JSON is reported as a clean error, never written.

### `offload_batch`
Run one instruction across many files concurrently, keep order, keep going.

```json
{
  "workspace": "/abs/path/to/repo",
  "targets": ["src/**/*.ts"],
  "instruction": "Audit error handling; list real bugs with file:line.",
  "concurrency": 4
}
```

- `concurrency` 1..8, also capped by `maxConcurrency` in your config.
- One file failing never aborts the batch; failures are listed inline.

### `offload_stats`
Markdown savings dashboard from the local ledger.

```json
{ "days": 30 }
```

`days: 0` means all time. Works with **no provider configured**.

## Output contract

Every offload ends with a one-line footer:

```
[agy-offload | provider/model | offloaded 48.2k tok -> returned 1.4k tok | est. saved 46.8k frontier tok]
```

## Setup

```bash
node scripts/setup.mjs                       # interactive wizard
node scripts/setup.mjs --preset deepseek --api-key sk-... --skip-probe
node scripts/setup.mjs --preset ollama       # fully local, free
node scripts/setup.mjs --show                # print config (keys masked)
node scripts/install.mjs                     # install the plugin bundle
```

Config lives at `~/.gemini/config/agy-offload.json` (env overrides:
`AGY_OFFLOAD_BASE_URL`, `AGY_OFFLOAD_API_KEY`, `AGY_OFFLOAD_MODEL`, plus
`AGY_OFFLOAD_FALLBACK_*`). If no provider is configured, the offload tools
return a helpful `isError` message — they never crash the session.

## Fallback behaviour

Primary provider is retried once on transient errors (429 / 5xx / timeout),
then the optional fallback provider is tried. Every call records which provider
actually served it (`fallbackUsed`), visible in `offload_stats`.

## Privacy & security boundaries

- **Local-only reads.** Files are read from your disk by path; never uploaded
  to any agy-offload service (there is none).
- **Containment.** Paths are resolved inside `workspace`; `..` traversal and
  escaping symlinks are refused.
- **Sensitive files.** `.env`, `*.pem`, `*.key`, `*id_rsa*`, `*id_ed25519*` are
  never read or written.
- **Metadata-only ledger.** `~/.gemini/config/agy-offload-ledger.jsonl` stores
  counters, tool names, providers and error codes — never prompts, file
  contents or API keys.
- **Secrets.** API keys are masked in CLI output and redacted from errors;
  the config file is `0o600` on POSIX.
- **Your own credentials.** Every request goes to the provider you configured
  with your own API key. No custom agents, no ToS circumvention.

## Good practice

1. Ask for evidence (`file:line`), not content.
2. Draft → review the diff → then `apply: true`.
3. Batch instead of looping `offload_scan` per file.
4. Check `offload_stats` to confirm the savings are real.

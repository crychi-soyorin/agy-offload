# agy-offload

> **Offload the token-heavy work.** Let a cheap model read files, sweep the repo and draft long boilerplate — your frontier model only gets back a dense, `file:line`-cited answer.

[中文 README →](README.md)

[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)
![Node](https://img.shields.io/badge/Node-%3E%3D18-brightgreen)
![Deps](https://img.shields.io/badge/dependencies-0-blue)
![Platform](https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-lightgrey)

---

## Why this exists

The context you actually pay for keeps getting burned by things like:

- Understanding a module means pasting 12 files into the chat.
- Auditing error handling across a repo means `@`-ing every file, one by one.
- Generating 300 lines of tests or docs means paying twice — once to write it, once to review it.

None of that needs the smartest model in the room. It needs a cheap model that follows instructions and cites line numbers.

agy-offload hands that work to DeepSeek / SiliconFlow / OpenRouter / local Ollama, and passes **only the conclusion** back to Antigravity's frontier model. Read 50k tokens, return 1k. That is the entire pitch.

---

## Compliance first: this is not another hijack tool

agy-offload is a **100% Google Antigravity Clause 6 compliant** token-saving plugin. It does exactly one thing: expose an **extra model channel you pay for**, as a standard MCP server.

| | |
| --- | --- |
| ✅ No `base_url` hijacking | Antigravity still talks to the official backend, untouched |
| ✅ No `app.asar` patching | Zero binary surgery — app updates can't break it |
| ✅ No OAuth touching | Your credentials are never read, proxied or replayed |
| ✅ Pure Native MCP + Skill + Rule | Clean official extension mechanism with zero extra custom-agent overhead |
| ✅ Your own API key | Every cent lands on your own bill, fully auditable |

Put another way: **it doesn't replace your main model — it hires a cheap intern for it.**

---

## Safety comparison: proxy / hijack tools

| | Reverse-proxy hijackers | `app.asar` patchers | **agy-offload** |
| --- | --- | --- | --- |
| Rewrites official `base_url` | ❌ Yes | ❌ Yes | ✅ **No** |
| Modifies app install files | — | ❌ Yes | ✅ **No** |
| Touches OAuth / login state | ❌ Often | ❌ Often | ✅ **No** |
| Auto-skips `.env` / private keys | ❌ No | ❌ No | ✅ **Yes (guarded by default)** |
| Survives official app updates | Fragile | Very fragile | ✅ **Affected not at all** |
| Needs a local port / daemon | Required | Not required | ✅ **Not required** |
| Failure pollutes the main session | Possible | Possible | ✅ **No — returns `isError`** |
| Key storage | Often in proxy logs | Uncontrolled | ✅ **`0o600` local config, auto-redacted** |
| Clean uninstall | Manual restore | Backup & restore | ✅ **One command, config kept** |
| Terms compliance | Grey | Grey | ✅ **Clause 6 compliant** |

---

## Four tools, 90% of the waste

| Tool | What it does | When to reach for it |
| --- | --- | --- |
| `offload_scan` | Reads files/dirs/globs locally, answers a question, **forces `path:line` citations** | More than 3 large files, long logs, whole docs |
| `offload_draft` | Drafts whole files on the cheap model; **diff only, nothing written, by default** | Tests, docs, boilerplate, refactors — anything over 50 lines |
| `offload_batch` | Runs one instruction across many files concurrently, returns one ordered report | Repo-wide audits, error-handling sweeps, TODO hunts |
| `offload_stats` | Local ledger dashboard: calls, tokens saved, split by tool and provider | When you want proof the savings are real |

Every call ends with a receipt:

```
[agy-offload | deepseek/deepseek-chat | offloaded 48.2k tok -> returned 1.4k tok | est. saved 46.8k frontier tok]
```

### Ask it like this

```text
"Scan src/ and map the request lifecycle — cite file:line for every claim."
"Write unit tests for utils/parser.ts. Show me the diff first."
"Audit error handling across src/**/*.ts concurrently. Real bugs only."
"Show my token savings this month."
```

---

## Three-step install

**Requires Node.js 18+. No `npm install` — zero dependencies.**

### 1️⃣ Install the plugin bundle

```bash
node scripts/install.mjs
```

Installs to `~/.gemini/config/plugins/agy-offload`. Add `--dry-run` to preview the copy first.

### 2️⃣ Configure a provider

```bash
node scripts/setup.mjs          # interactive wizard
```

Or one-shot:

```bash
node scripts/setup.mjs --preset deepseek --api-key sk-...
node scripts/setup.mjs --preset ollama --skip-probe        # fully local, free
node scripts/setup.mjs --show                              # print config, keys masked
```

The wizard probes `/models` once, so a wrong URL or key fails right there instead of on your first real call.

### 3️⃣ Enable it in Antigravity

Open **Customizations → Plugins → enable `agy-offload`** (MCP server name `offload`).

Done. Say “offload a scan of src/” in the chat and you'll get your first report.

> Order doesn't matter — configure first, install second, also fine.

---

## Supported providers

All OpenAI-compatible; switching is one `--preset` away:

| Preset | Base URL | Default model |
| --- | --- | --- |
| `deepseek` | `https://api.deepseek.com/v1` | `deepseek-chat` |
| `siliconflow` | `https://api.siliconflow.cn/v1` | `deepseek-ai/DeepSeek-V3` |
| `openrouter` | `https://openrouter.ai/api/v1` | `deepseek/deepseek-chat` |
| `ollama` | `http://127.0.0.1:11434/v1` | `qwen2.5-coder:14b` (no key) |
| `custom` | you supply | you supply |

**Automatic fallback:** the primary provider is retried once on `429` / `5xx` / timeout, then the optional fallback takes over. Whichever actually served the call is recorded in the ledger and shown as `fallback` in `offload_stats`. Your workflow survives a provider outage.

Environment variables win over the config file — handy in CI:

```bash
AGY_OFFLOAD_BASE_URL / AGY_OFFLOAD_API_KEY / AGY_OFFLOAD_MODEL
AGY_OFFLOAD_FALLBACK_BASE_URL / AGY_OFFLOAD_FALLBACK_API_KEY / AGY_OFFLOAD_FALLBACK_MODEL
AGY_OFFLOAD_CONFIG / AGY_OFFLOAD_LEDGER
```

---

## Privacy boundaries (enforced in code, not in marketing copy)

- **Local reads only.** Files are read from your disk by path. agy-offload has no backend of its own.
- **Path containment.** Everything resolves inside `workspace`; `..` traversal and escaping symlinks are refused.
- **Sensitive files skipped.** `.env`, `*.pem`, `*.key`, `*id_rsa*`, `*id_ed25519*` are never read or written.
- **Metadata-only ledger.** `~/.gemini/config/agy-offload-ledger.jsonl` holds counters, tool names, providers and error codes — never prompts, file contents or keys.
- **Secrets redacted.** Masked in CLI output, `[REDACTED]` in error text, config file is `0o600` on POSIX.
- **Review before write.** `offload_draft` defaults to `apply: false`, and `target_files` is an allowlist — out-of-bounds paths are rejected without writing a single byte.

---

## Where things live

| Path | Purpose |
| --- | --- |
| `~/.gemini/config/plugins/agy-offload/` | The plugin itself |
| `~/.gemini/config/agy-offload.json` | Provider config (contains your key, `0o600`) |
| `~/.gemini/config/agy-offload-ledger.jsonl` | Savings ledger (metadata only) |
| `dist/mcp-server.mjs` | Zero-dependency MCP server (stdio / JSON-RPC 2.0) |
| `skills/agy-offload/SKILL.md` | Teaches the model when to offload |
| `rules/AGENTS.md` | Always-on behavioural rules |

Uninstall:

```bash
node scripts/install.mjs --uninstall
```

The plugin directory goes away; **config and ledger are preserved**, so reinstalling picks up exactly where you left off.

---

## FAQ

**Does it cost money?**
The plugin is MIT and free. You only pay your own cheap-model provider (Ollama is free outright).

**Does my code get sent to a third party?**
Only to the provider you explicitly configured in `setup.mjs`, using your own key. No middleman.

**Will Antigravity updates break it?**
No — it doesn't touch `base_url`, `app.asar` or OAuth, so official updates can't affect it.

**What if the cheap model gives bad answers?**
The tool prompts force it to cite `file:line`, never restate raw files, and say exactly which file range is missing when evidence is thin. If it's still weak, sharpen the `question` or point the same preset at a stronger model on `siliconflow` / `openrouter`.

**Will it silently burn my quota?**
No. Offloaded calls go strictly to the external cheap/local endpoint you configured, never proxying official channels or injecting extra agent layers; Antigravity only spends frontier tokens on concise summaries and final review.

**Which platforms?**
Windows, macOS and Linux on Node 18+, zero dependencies. Path handling, config writes and atomic file replacement all have cross-platform branches.

---

## Contributing

Issues and PRs welcome. Two non-negotiables: **zero dependencies**, and **never touch `base_url` / `app.asar` / OAuth**.

## License

[MIT](LICENSE) © 2026 agy-offload contributors

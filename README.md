# agy-offload

> **把吃 token 的活外包出去。** 让便宜模型去读文件、扫全仓库、写长草稿，主模型只收一份带 `file:line` 证据的浓缩结论。

[English README →](README.en.md)

[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)
![Node](https://img.shields.io/badge/Node-%3E%3D18-brightgreen)
![Deps](https://img.shields.io/badge/dependencies-0-blue)
![Platform](https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-lightgrey)

---

## 为什么会有这个项目

你真正贵的那点上下文，经常被这类事吃掉：

- 想搞清楚一个模块怎么跑，于是把 12 个文件全塞进对话；
- 想审一遍全仓错误处理，于是逐文件 `@` 一遍；
- 想让模型生成 300 行测试/文档/样板代码，预览一遍就要再烧一遍。

这些活**不需要最强的模型**，只需要一个听话、便宜、能引用行号的模型。

agy-offload 把它们交给 DeepSeek / SiliconFlow / OpenRouter / 本地 Ollama，只把**结论**递回给 Antigravity 的前沿模型。读 5 万 token，回 1 千 token —— 这就是它的全部意义。

---

## 合规第一：这不是又一个劫持工具

agy-offload 是 **100% 符合 Google Antigravity 条款（Clause 6）** 的省 token 插件。它只做一件事：**以 MCP 服务的形式提供额外的、你自己付费的模型通道**。

| | |
| --- | --- |
| ✅ 不改 `base_url` | 你的 Antigravity 仍然直连官方后端，一字未动 |
| ✅ 不 patch `app.asar` | 安装包里没有任何 `.asar` 手术，升级不会炸 |
| ✅ 不碰 OAuth | 不读取、不代理、不重放你的登录凭证 |
| ✅ 纯原生 MCP + Skill + Rule | 零侵入官方扩展机制，不创建冗余 Custom Agents |
| ✅ 用自己的 API Key | 每一分钱都走你自己的账单，透明可查 |

换句话说：**它不替换你的主模型，它给主模型配了个便宜的实习生。**

---

## 安全对比：本地代理 / 劫持类方案

| 能力 | 反向代理劫持类工具 | 魔改 `app.asar` 类工具 | **agy-offload** |
| --- | --- | --- | --- |
| 改动官方 `base_url` | ❌ 是 | ❌ 是 | ✅ **否** |
| 修改应用安装文件 | — | ❌ 是 | ✅ **否** |
| 接触 OAuth / 登录态 | ❌ 常见 | ❌ 常见 | ✅ **否** |
| 自动跳过 `.env` / 密钥文件 | ❌ 否 | ❌ 否 | ✅ **是（默认隔离）** |
| 官方升级后是否易失效 | 易 | 极易 | ✅ **不受影响** |
| 是否需要另起本地端口/服务 | 需要 | 不需要 | ✅ **不需要** |
| 失败是否会污染主会话 | 可能 | 可能 | ✅ **不会，只返回 `isError`** |
| 密钥存放 | 常在代理日志里 | 不可控 | ✅ **`0o600` 本地配置，输出自动脱敏** |
| 卸载是否干净 | 需手动还原 | 需备份还原 | ✅ **一条命令，配置与账本保留** |
| 条款合规 | 灰 | 灰 | ✅ **Clause 6 合规** |

---

## 四个工具，覆盖 90% 的 token 浪费

| 工具 | 干什么 | 什么时候用 |
| --- | --- | --- |
| `offload_scan` | 本地读一堆文件/目录/glob，回答一个问题，**强制 `path:line` 引用** | 超过 3 个大文件、长日志、整份文档 |
| `offload_draft` | 让便宜模型整文件起草，**默认只出 diff 不落盘** | 测试、文档、样板代码、重构，>50 行就该走它 |
| `offload_batch` | 同一条指令并发跑多个文件，聚合成一份报告 | 全仓审计、错误处理排查、TODO 清扫 |
| `offload_stats` | 本地账本仪表盘：调用数、token 节省、按工具/服务商拆分 | 想确认省的钱是真的 |

每次调用结尾都有一行实打实的账：

```
[agy-offload | deepseek/deepseek-chat | offloaded 48.2k tok -> returned 1.4k tok | est. saved 46.8k frontier tok]
```

### 举几个栗子

```text
"把 src/ 扫一遍，画出请求生命周期，每一条都给我 file:line。"
"给 utils/parser.ts 补单测，先看 diff，我点头再写盘。"
"并发审计 src/**/*.ts 的错误处理，只报真 bug。"
"看看我这个月省了多少 token。"
```

---

## 三步安装

**前置：Node.js 18+，无需 `npm install`（零依赖）。**

### 1️⃣ 安装插件包

```bash
node scripts/install.mjs
```

默认装到 `~/.gemini/config/plugins/agy-offload`。想先看看会复制什么，加 `--dry-run`。

### 2️⃣ 配置一个服务商

```bash
node scripts/setup.mjs          # 交互式向导，跟着问就行
```

或者一条命令直给：

```bash
node scripts/setup.mjs --preset deepseek --api-key sk-...
node scripts/setup.mjs --preset ollama --skip-probe        # 纯本地，免费
node scripts/setup.mjs --show                              # 查看配置（密钥打码）
```

向导会顺手探测一次 `/models`，连不通当场告诉你，不用等到第一次调用才发现写错了。

### 3️⃣ 在 Antigravity 里启用

打开 **Customizations → Plugins → 启用 `agy-offload`**（对应 MCP 服务名 `offload`）。

搞定。回对话里说一句“offload 扫一下 src/”就能看到第一份报告。

> 顺序反过来也行：先 `setup.mjs` 配好，再 `install.mjs` 装机。

---

## 支持的服务商

全部走 OpenAI 兼容协议，换一家就是换个 `--preset`：

| Preset | Base URL | 默认模型 |
| --- | --- | --- |
| `deepseek` | `https://api.deepseek.com/v1` | `deepseek-chat` |
| `siliconflow` | `https://api.siliconflow.cn/v1` | `deepseek-ai/DeepSeek-V3` |
| `openrouter` | `https://openrouter.ai/api/v1` | `deepseek/deepseek-chat` |
| `ollama` | `http://127.0.0.1:11434/v1` | `qwen2.5-coder:14b`（无需 Key） |
| `custom` | 你填 | 你填 |

**自动回退**：主服务商遇到 `429` / `5xx` / 超时会重试一次，仍失败就自动切到备用服务商；谁真正服务的这次请求会记进账本，`offload_stats` 里标成 `fallback`。主服务商挂了，你的工作流不会挂。

环境变量优先级更高，CI 里很顺手：

```bash
AGY_OFFLOAD_BASE_URL / AGY_OFFLOAD_API_KEY / AGY_OFFLOAD_MODEL
AGY_OFFLOAD_FALLBACK_BASE_URL / AGY_OFFLOAD_FALLBACK_API_KEY / AGY_OFFLOAD_FALLBACK_MODEL
AGY_OFFLOAD_CONFIG / AGY_OFFLOAD_LEDGER
```

---

## 隐私边界（写死在代码里，不是宣传语）

- **只在本地读**：文件由本机按路径读取，agy-offload 没有任何后端服务器。
- **路径收容**：解析结果必须落在 `workspace` 内，`..` 逃逸和指向外部的软链一律拒绝。
- **敏感文件不碰**：`.env`、`*.pem`、`*.key`、`*id_rsa*`、`*id_ed25519*` 从不读、不写。
- **账本只有元数据**：`~/.gemini/config/agy-offload-ledger.jsonl` 里只有计数、工具名、服务商与错误码 —— 没有提示词、没有文件内容、没有密钥。
- **密钥脱敏**：CLI 输出打码，报错文本自动 `[REDACTED]`，配置文件在 POSIX 下是 `0o600`。
- **写入前必看 diff**：`offload_draft` 默认 `apply: false`，且 `target_files` 是白名单，越界直接拒绝、一个字节都不写。

---

## 文件都在哪

| 路径 | 作用 |
| --- | --- |
| `~/.gemini/config/plugins/agy-offload/` | 插件本体 |
| `~/.gemini/config/agy-offload.json` | 服务商配置（含密钥，`0o600`） |
| `~/.gemini/config/agy-offload-ledger.jsonl` | 节省账本（纯元数据） |
| `dist/mcp-server.mjs` | 零依赖 MCP 服务端（stdio / JSON-RPC 2.0） |
| `skills/agy-offload/SKILL.md` | 让模型知道什么时候该卸载（offload） |
| `rules/AGENTS.md` | 常驻的行为守则 |

卸载：

```bash
node scripts/install.mjs --uninstall
```

插件目录会被删掉，**配置与账本原样保留**，重装即接着用。

---

## 常见问题

**要钱吗？**
插件本身 MIT 免费。你只为自己的便宜模型 API 付费（Ollama 则完全零成本）。

**会不会把代码传到第三方？**
只传给你在 `setup.mjs` 里显式配置的那一家，用的是你自己的 Key。没有中间人。

**会不会被 Antigravity 更新搞坏？**
不会 —— 没改 `base_url`、没动 `app.asar`、没碰 OAuth，官方怎么升级都影响不到它。

**便宜模型答得烂怎么办？**
工具层的提示词强制它“引用 `file:line`、不许复述原文、证据不足就直说缺哪个文件”。真不满意就把 `question` 问得更具体，或换 `siliconflow` / `openrouter` 上更强的模型。

**会不会偷偷烧额度？**
不会。请求只发往你自己配置的外部便宜/本地模型端点，不经过官方模型代理通道，也不注入任何自定义运行时或额外倍率，官方主模型只消费精简后的摘要/审阅结果。

**支持哪些系统？**
Windows / macOS / Linux，Node 18+，零依赖。路径处理、配置写入、原子落盘都做了跨平台分支。

---

## 贡献

Issue 和 PR 都欢迎。请保持两条底线：**零依赖**、**不碰 base_url / app.asar / OAuth**。

## 许可证

[MIT](LICENSE) © 2026 agy-offload contributors

# Agent Handoff in Antigravity (AHA)

**English** | [简体中文](./README.zh-CN.md)

> **Version**: `v0.3.4` · **Repository**: [https://github.com/baolei-h/Agent-Handoff-for-Antigravity](https://github.com/baolei-h/Agent-Handoff-for-Antigravity)

AHA is a multi-agent workbench plugin for **Antigravity**. It lets you run multiple local coding agent CLIs (built-in and custom ACP agents) side by side inside Antigravity and seamlessly hand off a native Antigravity conversation (with an auto-generated local summary, touched files, and `git status`) to another CLI agent whenever you hit quota limits or want a second opinion.

## v0.3.4

- A neutral interface with light and dark themes. The file panel starts collapsed and remembers its state. Narrow windows provide a collapsible session sidebar.
- Add images by file selection, screenshot paste, or drag and drop in new conversations, handoffs, and chat. Each message accepts up to five images, up to 10 MiB each, in PNG, JPEG, WebP, or GIF format.
- Original files live in the AHA data directory. Thumbnails provide previews, and clicking an image opens the original with a save action. Attachments persist with drafts, history, queued prompts, interrupts, and hibernated conversations.
- ACP runners send native image blocks when the agent advertises image support. Claude Code uses stream-json image blocks. Model rejections preserve the message and pause automatic retries. Actual image limits also depend on the selected CLI, model, and provider.
- Wake summaries retain image references when native session restoration is unavailable. Image-capable agents also receive recent images again, with a combined limit of five images including the current message.
- `npm run verify:images` checks chunked uploads, original bytes, queues, rejected messages, restart recovery, and both image protocols in an isolated temporary directory.

## Screenshots

The v0.3.4 workbench and agent-picker screenshots use an isolated example conversation and a simulated agent to show the UI and image interactions.

**1. Workbench and image messages** show the session sidebar, image previews, collapsed thoughts, model selection, and composer. The file panel can be opened as needed.

![AHA Workbench overview](./docs/images/workbench-overview.png)

**2. Native Antigravity handoff, shown in an earlier release** supports project filters, search, project names, turn counts, and quota badges. Empty conversations are hidden by default.

![Native Antigravity conversation handoff](./docs/images/native-handoff.png)

**3. New conversation** provides the working directory, agent, model, permission mode, message, and image controls. The example uses a custom ACP agent.

![CLI agent, model and permission picker](./docs/images/agent-picker.png)

## Features

- **Global Full-Page Workbench (`open_workbench`)**: A project-grouped session sidebar, live streaming chat (Markdown, collapsible thoughts, tool call cards, interactive permission approvals, `@file` picker, `/` slash commands), and a collapsible right-hand pane for Files, Git Changes, and Preview (code, rendered Markdown, Git Diff, images) with one-click **Open in Antigravity**.
- **Grouped Models, Thinking Effort & Smart Model Picker**:
  - Automatically groups flat reasoning/effort variants (e.g. `model[low]` / `model[high]`, `model:effort`, ACP `_meta.effortOptions` & `configOptions` including CodeBuddy `thought_level`, and Claude `low / medium / high / max`) under clean base models with a segmented **Thinking Effort** selector.
  - Popover model picker with live search, **Favorites** (`★`), **Recents**, and `Follow agent / Magpie default` always pinned first.
- **In-Session Model & Effort Switching**:
  - Switch model or thinking effort directly from the chat header or composer bar without leaving your conversation (via ACP `session/set_model` + `session/set_config_option`, or Claude `control_request` / atomic `--resume` swap).
  - **Pre-select Queue**: Changing model while a turn is running queues the selection (`⏳ 下一轮使用 …`) and applies it automatically once the turn completes (or cancel anytime with `×`). Failed switches retain the previous model with the exact error message.
- **Custom ACP Agents & Auto-Update Settings (`⚙ 设置`)**:
  - Add, edit, delete, and live-test (`⚡ 测试 ACP 连接`) any custom stdio ACP agent (executable or full path, args, optional process-only `KEY=VALUE` env vars that are never exposed via `/api/agents`, default permission mode) alongside read-only inspection of the 5 built-in CLIs.
  - **Auto-Check & Manual Updates (`🔄 更新`)**: Automatically checks [GitHub](https://github.com/baolei-h/Agent-Handoff-for-Antigravity) on startup and every 6 hours (toggleable in Settings, persisted in SQLite). Supports manual update checks and one-click update (`git pull --ff-only` + `npm run release` + graceful daemon restart when deployed from a clean local Git clone).
- **Built-in Visual Folder Browser (`📁 浏览`)**: Browse drives, quick links (Home, Desktop, Documents, recent workspaces), clickable breadcrumbs, direct path jump, directory filter, and inline `+ 新建文件夹` directly inside Antigravity's sandboxed iframe.
- **Redesigned Antigravity Handoff (`open_handoff_pane` & Workbench Launcher)**:
  - Automatically reads native Antigravity titles and project paths, hides empty 0-turn conversations by default (with a `显示空对话` toggle), prioritizes current-project threads with `当前项目 / 全部项目` filter + search, and flags `Quota Exhausted` sessions.
  - Compact collapsible **Context Preview** card (expands editable `contextText` on demand) paired with a prominent **「接下来做什么（选填）」** input, plus one-click **把结论发回 Antigravity** (`updateModelContext`).
- **Session Organization, Drafts & Polish**:
  - Project-grouped collapsible sidebar (`当前项目 / 全部项目` + instant search), `···` session menu with inline **Rename**, **Archive / Unarchive**, and **6-second Undo-Delete**.
  - **Per-session persistent drafts** (auto-saved to SQLite across session switches and reloads), **Chinese / CJK IME composition safety** (confirming candidates with `Enter` never sends prematurely), and a clear **waiting-approval banner** with `跳至审批 ↑`.
- **Windows Zero-Console-Popup Isolation**: On Windows, AHA automatically generates `~/.gemini/aha-data/win-hide.cjs` and injects it via `NODE_OPTIONS=--require ...` for all spawned agent processes so nested Node CLI wrappers (such as `@agentclientprotocol/codex-acp` -> `@openai/codex`) always spawn subprocesses with `windowsHide: true` and never pop up blank PowerShell / Windows Terminal windows.
- **Automatic Native Session Tracking (`Stop` Hook)**: Lightweight local hook (`dist/hook.mjs`) records session metadata and flags quota/rate-limit errors (`429` / `RESOURCE_EXHAUSTED`) in `< 20ms` without slowing down Antigravity.
- **Local-First Daemon & Security**: HTTP + WebSocket daemon (`dist/daemon.mjs`) binds strictly to `127.0.0.1` with a per-launch random 32-byte Bearer token, SQLite persistence (`node:sqlite`), and zero cloud dependencies.

## Supported CLIs

AHA auto-detects the following 5 built-in CLIs from your `PATH`, plus any custom ACP agents you add in **⚙ 设置**:

| Agent | ID | Protocol | Launch Command |
| :--- | :--- | :--- | :--- |
| **Claude Code** | `claude` | `claude-stream` | `claude` |
| **Codex** | `codex` | `acp` | `codex-acp` |
| **CodeBuddy** | `codebuddy` | `acp` | `codebuddy --acp` |
| **Hermes Agent** | `hermes` | `acp` | `hermes acp` |
| **Pi** | `pi` | `acp` | `pi-acp` |
| **Custom ACP Agents** | *(user-defined)* | `acp` | Configurable command, args & process-only env |

## Magpie & CLI Config Non-Interference

AHA is designed to coexist cleanly with **Magpie** and your existing CLI setups:

- **Strictly read-only**: AHA **never** modifies `~/.claude`, `~/.codex`, `~/.codebuddy`, `~/.hermes`, or `~/.pi`.
- **Default-first model selection**: Every agent keeps `Follow agent / Magpie default` (`id: "default"`) as its first model option so your existing routing and defaults work out of the box.
- **Zero secret exposure**: Read-only model metadata readers strip API keys/tokens, and custom agent `env` variables are stored locally for child processes only — never returned by `/api/agents`, `/api/custom-agents`, or `/api/bootstrap`.

## Build, Deploy & Verify

Requires **Node.js 22+** (tested on Node 26 with built-in `node:sqlite`).

```powershell
# 0. Clone from GitHub (for fresh installs or one-click in-app updates)
git clone https://github.com/baolei-h/Agent-Handoff-for-Antigravity.git
cd Agent-Handoff-for-Antigravity

# 1. Install dependencies
npm install --no-audit --no-fund

# 2. Type-check TypeScript
npm run typecheck

# 3. Build single-file UI bundles + Node ESM server bundles + deploy to Antigravity plugin dir
npm run release

# 4. Run end-to-end verification (daemon, win-hide.cjs, model grouping & CodeBuddy thought_level,
#    auto-update API, folder browser, session meta, custom ACP CRUD, live model switch,
#    native handoff, Stop hook, MCP stdio, CLI smoke)
npm run verify
```

Individual scripts:

| Script | Description |
| :--- | :--- |
| `npm run typecheck` | Run `tsc -p tsconfig.json --noEmit` |
| `npm run build:ui` | Build self-contained `dist/workbench.html` and `dist/aux.html` via Vite |
| `npm run build:server` | Bundle `dist/daemon.mjs`, `dist/mcp.mjs`, and `dist/hook.mjs` via esbuild |
| `npm run build` | Run `build:ui` followed by `build:server` |
| `npm run verify:images` | Verify image uploads, persistence, queues, wake recovery, and CLI image protocols with isolated data and no real model requests |
| `npm run deploy:plugin` | Sync plugin manifests, UI bundles, `install-meta.json`, and daemon sidecar into `~/.gemini/config/plugins/agent-handoff` |
| `npm run release` | Full `build` + `deploy:plugin` |
| `npm run verify` | Run `scripts/verify-all.mjs` (pass `-- --skip-smoke` to skip live CLI smoke prompts) |

## Antigravity Plugin Management & Updates

`npm run deploy:plugin` installs the plugin to:

```text
~/.gemini/config/plugins/agent-handoff/
├── plugin.json
├── mcp_config.json
├── hooks.json
├── assets/logo.svg
├── dist/
│   ├── daemon.mjs
│   ├── mcp.mjs
│   ├── hook.mjs
│   ├── install-meta.json
│   ├── workbench.html
│   └── aux.html
└── sidecars/aha-daemon/
    ├── sidecar.json
    └── daemon.mjs
```

- **Auto-Update & Manual Update**: Open **⚙ 设置 → 🔄 更新** inside AHA to toggle automatic update checks against [baolei-h/Agent-Handoff-for-Antigravity](https://github.com/baolei-h/Agent-Handoff-for-Antigravity), manually check for new releases/commits, or trigger a one-click update (when deployed from a clean local Git clone, AHA runs `git pull --ff-only`, rebuilds & deploys via `npm run release`, and gracefully restarts the daemon).
- **Enable / Disable / Inspect**: Open the **Customizations** page in Antigravity (or click `[Agent Handoff (AHA)](customization://agent-handoff)`) to toggle the plugin live — no restart required and no manual edits to `~/.gemini/config/config.json`.
- **Data Directory**: Runtime state (`aha.db`, `daemon.json`, `native-sessions.json`, `model-cache.json`, and Windows `win-hide.cjs`) is stored in `~/.gemini/aha-data` (override with `AHA_DATA_DIR`).

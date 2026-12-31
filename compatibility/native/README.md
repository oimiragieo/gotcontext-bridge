# GotContext Bridge

[![CI](https://github.com/oimiragieo/gotcontext-bridge/actions/workflows/test.yml/badge.svg)](https://github.com/oimiragieo/gotcontext-bridge/actions/workflows/test.yml) ![Node 20+](https://img.shields.io/badge/node-20%2B-339933?style=flat) ![Zero dependencies](https://img.shields.io/badge/dependencies-0-blue?style=flat) [![MIT License](https://img.shields.io/badge/license-MIT-lightgrey?style=flat)](LICENSE)

Your **Claude Code**, **Codex**, **Google Antigravity** and **OpenCode** chats can message each other, on your own machine. Ask Codex to review what Claude built, or ask Antigravity a question from OpenCode, without copying and pasting. Pure Node.js 20+ with zero npm dependencies.

This is a fork of [KeeVeeG/multi-agent-bridge](https://github.com/KeeVeeG/multi-agent-bridge), which built the transports, the delivery ledger and the safety model. This fork adds:

- **Finding the right agent.** `find_conversations` searches every app at once by folder, title, task or branch, and `send` accepts a description instead of an ID. The first message to a conversation must describe who it is for, and a description that does not fit the ID is refused before anything is sent.
- **Knowing who is writing.** Each message states the sender's folder and branch, and whom it was meant for.
- **Tasks.** Replies are linked to the request they answer and say where the work stands, using the task states of the [A2A protocol](https://a2a-protocol.org). This is not an A2A server: nothing listens on the network.
- **A status board.** `list_activity` shows what each conversation is working on, its plan file, changed files and subagents, and which files two conversations both changed in the last hour. App hooks fill it in, so agents do not have to remember to.
- **Antigravity fixes.** With several `agy` windows open, a message goes only through the window that owns the conversation. A [shell function](docs/REFERENCE.md#start-the-host-with-agy) connects each `agy` window as it opens.
- **Fast Codex discovery.** Listing reads Codex's index instead of scanning every saved session.

| Client | Surfaces | Platforms |
| --- | --- | --- |
| **Claude Code** | Desktop, CLI, VS Code | Windows, macOS (local inbox & bridge receiver) |
| **Codex** | Desktop, CLI, remote SSH host | Windows (local Desktop/CLI), macOS (configured SSH host) |
| **Google Antigravity** | App, IDE, CLI (`agy`) | Windows, macOS (local host daemon/sidecar & `agy` CLI) |
| **OpenCode** | CLI / TUI, Desktop App, Web, ACP (v2+) | Windows, macOS (shared local `service.json`) |

Out of scope: WSL, Linux, remote Claude sessions, and Claude Chat.

## Install

Clone this repository (or unpack the native release ZIP) and run the installer:

```powershell
git clone https://github.com/oimiragieo/gotcontext-bridge.git
cd gotcontext-bridge
node scripts/install.mjs
```

**Coming from `multi-agent-bridge`?** Uninstall it first, or every agent sees two sets of bridge tools. Saved messages are not carried over.

Default installs Claude Code + Codex (automatically including Antigravity when `~/.gemini/config` exists, and OpenCode when `~/.config/opencode` or `~/.local/state/opencode/service.json` exists). For targeted or custom installs, combine client flags (`--opencode`, `--claude --opencode`, `--codex --opencode`, `--antigravity --opencode`, `--claude --antigravity`, `--claude --codex`, or add `--prepare-only`).
See [docs/REFERENCE.md](docs/REFERENCE.md) for [Git marketplace install](docs/REFERENCE.md#git-marketplace-install), [OpenCode setup](docs/REFERENCE.md#opencode-setup), [macOS SSH setup](docs/REFERENCE.md#macos-ssh-host), [upgrading from 1.x/0.x](docs/REFERENCE.md#upgrading-from-1x-or-0x), and [uninstall](docs/REFERENCE.md#uninstall).

## After install

- **Claude Code:** run `/reload-plugins` (or fully quit and reopen Claude Desktop, including background instances).
- **Codex:** fully quit and reopen Codex Desktop (not just its window), and restart Codex CLI sessions.
- **Google Antigravity:** restart the App, IDE, or `agy`. For incoming messages and discovery, enable the separate global `gotcontext-bridge-host` sidecar in the App or start the host from an Antigravity chat shell. See [Antigravity setup](docs/REFERENCE.md#google-antigravity-setup).
- **Codex hooks:** Codex asks you to review the bridge's hooks before they run. Until you trust them, everything works except this chat's entry on the status board.
- **OpenCode:** quit and reopen OpenCode (TUI, Desktop, Web, or ACP), and run `opencode service restart` if the background service is running. **That restart also resumes any unfinished OpenCode background jobs, even old ones,** so finish or cancel them first. Requires OpenCode v2 (`@opencode/cli` >= 2.0) running with its shared local service (not `--standalone`) for inbound messaging and discovery.

## Tools

| Tool | Purpose |
| --- | --- |
| `find_conversations` | Search all apps for the conversation you mean (`query`, such as a folder and topic). Start here. |
| `list_conversations` | List conversations, open ones first, for `app`: `"claude"`, `"codex"`, `"antigravity"`, or `"opencode"`. |
| `send` | Send a message to `{ app, target_id }`, in another app or your own. `target_hint` says who you mean, and is enough on its own when only one open conversation fits; `in_reply_to` and `task_state` link an answer to its request. |
| `list_tasks` | See which of your requests were answered, and the state each recipient reported. |
| `list_activity` | See who is working on what, and files two conversations are both changing. |
| `list_deliveries` | Read-only view of your outgoing transport records (optional `message_id` and `limit`). |
| `bridge_doctor` | Diagnose setup, caller identity, transports, and shared state without sending. |
| `bridge_panel` | Open the unified manual conversation panel in Codex Desktop for Claude Code, Google Antigravity, OpenCode, and any registered peer provider. |

```json
{ "name": "find_conversations", "arguments": { "query": "checkout-api tests" } }
{ "name": "send", "arguments": { "app": "codex", "target_id": "<conversation-id>", "target_hint": "checkout-api", "message": "Please review commit 1a2b3c." } }
{ "name": "send", "arguments": { "app": "claude", "target_id": "<sender-id>", "in_reply_to": "<bridge-message-id>", "task_state": "completed", "message": "Reviewed: no findings." } }
```

## Troubleshooting

- **Start with `bridge_doctor`:** run it once in the affected conversation for setup, caller, or transport failures (never sends messages).
- **Codex Desktop unreachable:** open a Codex Desktop task with the bridge enabled and run `bridge_doctor` there to refresh registration.
- **Antigravity unreachable or CLI missing:** in Antigravity App enable `gotcontext-bridge-host` under `"sidecars"` in `~/.gemini/config/config.json` and restart, or start `node ~/.gemini/config/plugins/gotcontext-bridge/scripts/antigravity-host.mjs` as a background daemon from an Antigravity chat shell; set `GOTCONTEXT_BRIDGE_ANTIGRAVITY_BIN` if `agy`/`agentapi` is not on `PATH`.
- **OpenCode unreachable or incompatible:** requires OpenCode v2 (`@opencode/cli` >= 2.0) running with its shared local service (`~/.local/state/opencode/service.json`). Start OpenCode without `--standalone` (or run `opencode service restart`); if `bridge_doctor` reports `protocol_incompatible`, upgrade from OpenCode 1.x to v2.
- **Claude blocks `send`:** allow `mcp__plugin_gotcontext-bridge_gotcontext-bridge__send` in `permissions.allow` and verify `/mcp` and `Peer address` in `/status`.

See [docs/REFERENCE.md](docs/REFERENCE.md) for [outcome codes](docs/REFERENCE.md#outcome-reasons), [offline lock recovery](docs/REFERENCE.md#offline-lock-recovery), and [per-client transport details](docs/REFERENCE.md#per-client-setup-and-transport-details).

## Docs & license

- [Operator Reference](docs/REFERENCE.md) — Git marketplace, upgrading, uninstall, transports, outcome codes, lock recovery
- [Security](SECURITY.md) & [Privacy](docs/PRIVACY.md) — trust model, local storage, credentials, redaction
- [Agent Skill](skills/use-bridge/SKILL.md) — workflow rules for Claude, Codex, Antigravity, and OpenCode agents
- [Publishing & Development](docs/PUBLISHING.md) — manifest sync, tests, release packaging

[MIT License](LICENSE) — Copyright © 2026 KeeVeeG and oimiragieo. Not affiliated with or endorsed by OpenAI, Anthropic, Google, or Anomaly (OpenCode).

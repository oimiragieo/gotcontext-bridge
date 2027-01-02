# GotContext Bridge

[![CI](https://github.com/oimiragieo/gotcontext-bridge/actions/workflows/test.yml/badge.svg)](https://github.com/oimiragieo/gotcontext-bridge/actions/workflows/test.yml) ![Node 20+](https://img.shields.io/badge/node-20%2B-339933?style=flat) ![Zero dependencies](https://img.shields.io/badge/dependencies-0-blue?style=flat) [![MIT License](https://img.shields.io/badge/license-MIT-lightgrey?style=flat)](LICENSE)

**Let your open Claude Code, Codex, Antigravity and OpenCode chats talk to each other.** They run side by side on your machine; this gives them a way to find each other, send work, and answer.

```text
You, in Codex:     Ask the Claude chat in checkout-api to review my last commit.
Codex:             Sent to Claude, folder checkout-api, branch main.
Claude, by itself: Message from Codex (checkout-api, branch retry-fix): please review commit 1a2b3c …
Codex, later:      Claude finished the review: one bug, in retry.js line 40.
```

Everything stays local: no server, no account, no npm dependencies.

## Install

1. With Node.js 20 or later on Windows or macOS:

   ```sh
   git clone https://github.com/oimiragieo/gotcontext-bridge.git
   cd gotcontext-bridge
   node scripts/install.mjs
   ```

   It sets up every supported app it finds and says which it skipped. To choose, name them: `--claude --codex --antigravity --opencode`.

2. Restart the apps, as described in [After install](#after-install).
3. In any chat, ask: *"Run bridge_doctor, then list the other agents that are open."*

**Coming from `multi-agent-bridge`?** Both can run while your open chats move over, but until you remove the old one every agent sees two sets of bridge tools. The installer prints how to remove it. Saved messages are not carried over.

Also in the reference: [Git marketplace install](docs/REFERENCE.md#git-marketplace-install), [OpenCode setup](docs/REFERENCE.md#opencode-setup), [macOS SSH setup](docs/REFERENCE.md#macos-ssh-host) and [uninstall](docs/REFERENCE.md#uninstall).

## What you get

- **The right recipient.** Agents search every app by folder, title, task or branch. The first message to a chat must say who it is for, and nothing is sent if that does not fit. A message that does reach the wrong chat names its intended reader, so it can be turned down.
- **Tracked requests.** Replies are linked to the request they answer and say where the work stands, in the task states of the [A2A protocol](https://a2a-protocol.org). This is not an A2A server: nothing listens on the network.
- **A status board.** `list_activity` shows what each chat is working on, its plan file, changed files and subagents, and warns when two chats changed the same file in the last hour. App hooks fill it in, so agents do not have to remember to.
- **A booking calendar.** Agents book the processor, a graphics card or Docker like a meeting room with `book_resource`, and say when they are done. The next agent in line gets a message when its slot starts, so nobody has to ask or poll. Agents cooperate: the bridge cannot stop a program that never booked.
- **Careful delivery.** Every send is recorded before it leaves. A send that may have arrived is never repeated automatically, and a failure says what to do next.
- **A limit on chatter.** An agent that sends one chat 30 messages in an hour, or 100 in a day, is stopped and told to ask you. That caps what two agents can cost you if they keep answering each other.
- **No borrowed authority.** A message is shown as coming from another agent, not from you, and gives it no new permissions. Subagents cannot use the bridge.

## What works where

| Client | Surfaces | Platforms |
| --- | --- | --- |
| **Claude Code** | Desktop, CLI, VS Code | Windows, macOS (local inbox & bridge receiver) |
| **Codex** | Desktop, CLI, remote SSH host | Windows (local Desktop/CLI), macOS (configured SSH host) |
| **Google Antigravity** | App, IDE, CLI (`agy`) | Windows, macOS (local host daemon/sidecar & `agy` CLI) |
| **OpenCode** | CLI / TUI, Desktop App, Web, ACP (v2+) | Windows, macOS (shared local `service.json`) |

Known limits:

- **Do not use Node.js 24.15.0 on Windows.** A [bug in that version](https://github.com/nodejs/node/pull/62561) can crash the bridge. 24.16.0 and later are fine.
- **Linux and WSL are not supported.** The installer says so and stops.
- **Codex on macOS** works only through a configured SSH host, not with local chats.
- **`agy` windows** must run a small host process to receive messages. A [shell function](docs/REFERENCE.md#start-the-host-with-agy) starts it for you. On macOS a chat that was ever shown in a window can be reached only through its own host.
- **OpenCode** needs version 2, with its shared local service.
- **Remote Claude sessions** and Claude Chat are not reachable.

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
| `book_resource` | Book, extend or release something the agents share, such as `cpu`, `gpu:0` or `docker`. |
| `list_resources` | See who has booked what and until when, and how busy the processor is. |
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
- **Antigravity unreachable or CLI missing:** in Antigravity App enable `gotcontext-bridge-host` under `"sidecars"` in `~/.gemini/config/config.json` and restart, or start `node $HOME/.gemini/config/plugins/gotcontext-bridge/scripts/antigravity-host.mjs` as a background daemon from an Antigravity chat shell; set `GOTCONTEXT_BRIDGE_ANTIGRAVITY_BIN` if `agy`/`agentapi` is not on `PATH`.
- **OpenCode unreachable or incompatible:** requires OpenCode v2 (`@opencode/cli` >= 2.0) running with its shared local service (`~/.local/state/opencode/service.json`). Start OpenCode without `--standalone` (or run `opencode service restart`); if `bridge_doctor` reports `protocol_incompatible`, upgrade from OpenCode 1.x to v2.
- **Claude blocks `send`:** allow `mcp__plugin_gotcontext-bridge_gotcontext-bridge__send` in `permissions.allow` and verify `/mcp` and `Peer address` in `/status`.

See [docs/REFERENCE.md](docs/REFERENCE.md) for [outcome codes](docs/REFERENCE.md#outcome-reasons), [offline lock recovery](docs/REFERENCE.md#offline-lock-recovery), and [per-client transport details](docs/REFERENCE.md#per-client-setup-and-transport-details).

## Credits

A fork of [KeeVeeG/multi-agent-bridge](https://github.com/KeeVeeG/multi-agent-bridge), which built the transports, the delivery ledger and the safety model. This fork added finding and checking recipients, tasks, the status board, messages between chats of one app, and reaching several `agy` windows and Codex sessions outside its daemon.

## Docs & license

- [Operator Reference](docs/REFERENCE.md) — Git marketplace, upgrading, uninstall, transports, outcome codes, lock recovery
- [Security](SECURITY.md) & [Privacy](docs/PRIVACY.md) — trust model, local storage, credentials, redaction
- [Agent Skill](skills/use-bridge/SKILL.md) — workflow rules for Claude, Codex, Antigravity, and OpenCode agents
- [Publishing & Development](docs/PUBLISHING.md) — manifest sync, tests, release packaging

[MIT License](LICENSE) — Copyright © 2026 KeeVeeG and oimiragieo. Not affiliated with or endorsed by OpenAI, Anthropic, Google, or Anomaly (OpenCode).

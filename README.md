# Antigravity Custom Agent for VS Code Insiders

A VS Code extension that integrates **Google Antigravity** (`agy acp`) as a custom agent in **VS Code Insiders** — both in the standalone **Agents Window** and in the **Editor Window Chat** panel — using the `remoteAgentHost` proposed API and the **Agent Host Protocol (AHP) 1.0.0**.

## Prerequisites

- **VS Code Insiders** (`1.150.0-insider` or later)
- **Node.js** `20+` and `npm`
- **Antigravity CLI (`agy`)** installed and signed in (auto-discovered at `~/.gemini/bin/agy` or on `PATH`; override via `antigravityAgent.cliExecutable`)

## Build & Install

### Option 1: One-command build & install (recommended)

```bash
git clone https://github.com/georgewfraser/vscode_agy.git
cd vscode_agy
npm install
npm run install:insiders
```

This builds the production bundle, packages a `.vsix`, installs it into VS Code Insiders, and adds `"local.vscode-antigravity-agent"` to `~/.vscode-insiders/argv.json` under `"enable-proposed-api"`.

After installing, **fully quit and reopen VS Code Insiders**.

### Option 2: Manual VSIX build & install

```bash
npm install
npm run package:vsix
code-insiders --install-extension vscode-antigravity-agent-0.1.0.vsix --force
```

Then enable the `remoteAgentHost` proposed API in `~/.vscode-insiders/argv.json` (open via **Preferences: Configure Runtime Arguments** in VS Code Insiders):

```jsonc
{
  "enable-proposed-api": [
    "local.vscode-antigravity-agent"
  ]
}
```

Fully quit and reopen VS Code Insiders.

### Option 3: Run from source without installing

```bash
npm install
npm run compile
```

Launch VS Code Insiders with `--extensionDevelopmentPath` and `--enable-proposed-api`:

```bash
# Editor Window (macOS)
"/Applications/Visual Studio Code - Insiders.app/Contents/MacOS/Code - Insiders" \
  --extensionDevelopmentPath="$PWD" \
  --enable-proposed-api=local.vscode-antigravity-agent

# Standalone Agents Window (macOS)
"/Applications/Visual Studio Code - Insiders.app/Contents/MacOS/Code - Insiders" \
  --extensionDevelopmentPath="$PWD" \
  --enable-proposed-api=local.vscode-antigravity-agent \
  "$HOME/Library/Application Support/Code - Insiders/User/agent-sessions.code-workspace"
```

Or open this repo in VS Code Insiders and press **F5** using the included `.vscode/launch.json` configurations:
- **Run Extension (Editor Window - Insiders)**
- **Run Extension (Agents Window - Insiders)**

## Usage

Once active, the extension starts a local loopback AHP WebSocket server (`ws://127.0.0.1:48732`) backed by `agy acp` and registers it with VS Code Insiders:

- **Agents Window:** Open the **Environment** picker (next to **This Computer** / **Cloud**) and choose **Antigravity (Connected)**. Select your workspace folder, model family & effort level, execution **Mode** (`Interactive` / `Plan`), and **Permissions** (`Default permissions` / `Allow all`).
- **Editor Window Chat:** Open the Chat panel's harness/target picker and select **Antigravity [Antigravity]**.

### Features

- **Native Mode & Permissions pickers:** Switch between `Interactive` and `Plan` modes (with interactive **Plan Review** cards) and `Default permissions` vs `Allow all` at any time.
- **Interactive questions & checklists:** Antigravity `ask_question` prompts render as VS Code's native Question Carousel; `update_steps` and ACP `plan` events render as structured progress checklists.
- **VS Code Client Tools bridge:** Mirrors VS Code's built-in Codex and Claude integrations by bridging `activeClients[].tools` (including VS Code's **Integrated Browser**, **Automations**, **Sessions List**, **Remote Sessions**, **Appearance**, and enabled extension tools) to `agy acp` via an embedded loopback MCP shim and AHP `ToolClientExecution`.

### Commands

- `Antigravity Agent: Show Status` — Inspect server URL, connected clients, active sessions, and CLI path.
- `Antigravity Agent: Show Logs` — Open the extension's Output channel.
- `Antigravity Agent: Restart Agent Host` — Restart the embedded AHP server and `agy acp` backend.

### Settings

| Setting | Default | Description |
|---|---|---|
| `antigravityAgent.cliExecutable` | `null` | Path to `agy`. When `null`, auto-discovers `~/.gemini/bin/agy` and `PATH`. |
| `antigravityAgent.hostName` | `"Antigravity"` | Display name of the Antigravity host in VS Code Insiders. |
| `antigravityAgent.port` | `48732` | Loopback WebSocket port (`0` for ephemeral; falls back to ephemeral if busy). |
| `antigravityAgent.defaultMode` | `"default"` | Default execution mode (`default`, `accept-edits`, `auto`, `plan`). |
| `antigravityAgent.sandbox` | `false` | Pass `--sandbox` to `agy acp`. |
| `antigravityAgent.dangerouslySkipPermissions` | `false` | Pass `--dangerously-skip-permissions` to `agy acp`. |

## Development & Tests

```bash
npm run compile      # Type-check + bundle with esbuild
npm run watch        # Incremental rebuild on save
npm test             # Run unit + VS Code Insiders integration tests
```

## Architecture

Modeled on VS Code's built-in Codex custom agent (`src/vs/platform/agentHost/node/codex/`):

- `src/antigravity/acpClient.ts` — JSON-RPC 2.0 over NDJSON stdio client for `agy acp`.
- `src/antigravity/eventMapper.ts` — Translates ACP `session/update` notifications (`agent_thought_chunk`, `agent_message_chunk`, `tool_call`, `tool_call_update`, `plan`, `usage_update`, `session_info_update`) and `session/request_permission` requests into AHP `ChatAction`s, `ChatInputRequest` carousels, and checklists.
- `src/antigravity/antigravityAgent.ts` — Discovers `agy`, probes available models and modes, groups model families with effort-level `configSchema`, and manages sessions, turns, interactive question/plan-review loops, cancellation, and permissions.
- `src/server/clientToolBridge.ts` & `src/server/mcpBridgeProcess.ts` — Loopback HTTP bridge and standalone stdio MCP shim (`dist/mcp-bridge.js`) that expose VS Code's `activeClients[].tools` (Integrated Browser, Automations, extension tools, etc.) to `agy acp`, sanitizing schemas for Gemini function calling and converting multimodal tool outputs (including screenshots).
- `src/server/ahpServer.ts` — Embedded loopback AHP 1.0.0 WebSocket server with connection-token auth, state snapshots, action broadcasting, `ToolClientExecution` orchestration, and local filesystem `resource*` RPCs.
- `src/extension.ts` — Starts the server on `onStartupFinished` and registers it via `vscode.chat.registerRemoteAgentHost`.

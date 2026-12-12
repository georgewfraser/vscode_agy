# Antigravity Agent for VS Code Agents Window

Runs **Google Antigravity** (`agy acp`) inside **VS Code Insiders' native Agents Window** (`--agents`) via VS Code's Agent Host Protocol (`AHP 1.1.0`) and `remoteAgentHost`, paired with a companion TypeScript LSP bridge for full semantic TypeScript/JavaScript IntelliSense on `vscode-agent-host://` files.

## Prerequisites

- **VS Code Insiders** (`1.145.0` or later)
- **Node.js** `22+`, `npm`, and `git`
- **Antigravity CLI (`agy`)** installed and signed in (auto-discovered at `~/.gemini/bin/agy` or on `PATH`; override via `antigravityAgent.cliExecutable`)

No separate VS Code fork is required — `npm run compile` automatically fetches a pinned sparse checkout of upstream `microsoft/vscode` into `.cache/vscode-src` on first build (or set `VSCODE_SOURCE_ROOT` to reuse an existing checkout).

## Run in Development Mode

```sh
npm install
npm run dev:agents
```

In the isolated development Agents Window, pick the **Antigravity** environment and select a folder.

## Install into VS Code Insiders

```sh
npm install
npm run install:insiders
```

The installer compiles the extension + bundled Agent Host runtime, packages a `.vsix`, installs it with `--force`, and persistently adds `"local.vscode-antigravity-agent"` to `enable-proposed-api` in `~/.vscode-insiders/argv.json` (preserving comments and saving `argv.json.bak` on first edit).

**Fully quit and reopen VS Code Insiders afterward**, then open the Agents Window and select the **Antigravity** environment.

To package a `.vsix` without installing or modifying `argv.json`:

```sh
npm run package:vsix
```

## Features

- **Native Agents Window environment:** Runs `AntigravityAgent` (`IAgent`) on VS Code's Agent Host runtime over loopback WebSocket AHP 1.1.0, exposing Git worktree / folder isolation, file edit diffs (`FileEditTracker`), steering, `ask_question` carousels, and VS Code client tools (e.g. Integrated Browser).
- **Model, Effort, Mode & Approval pickers:** Exposes discovered `agy` models + effort levels, `Interactive` / `Plan` modes, and `Request review` / `Auto` / `Turbo` approval presets.
- **Semantic TypeScript/JavaScript IntelliSense:** Runs `typescript-language-server` (`tsserver`) for local `vscode-agent-host://<authority>/...` files with bidirectional URI mapping, command namespacing (`antigravity-ts.*`), and an official `typescriptServerPlugins` dedup plugin (`antigravity-ts-dedup-plugin`) so built-in `vscode.typescript-language-features` never duplicates hovers, completions, or definitions.

## Settings

| Setting | Default | Description |
|---|---|---|
| `antigravityAgent.cliExecutable` | `null` | Path to `agy`. When `null`, auto-discovers `~/.gemini/bin/agy` and `PATH`. |
| `antigravityAgent.port` | `48732` | Loopback TCP port for the local Antigravity Agent Host WebSocket server (`0` = ephemeral). |
| `antigravityAgent.sandbox` | `false` | Pass `--sandbox` to `agy acp`. |
| `antigravityAgent.dangerouslySkipPermissions` | `false` | Pass `--dangerously-skip-permissions` to `agy acp`. |
| `antigravityAgent.typescriptIntelligence` | `true` | Enable semantic TypeScript/JavaScript IntelliSense for `vscode-agent-host://` files. |

## Architecture

- [agent-host/src/vs/platform/agentHost/node/](agent-host/src/vs/platform/agentHost/node/) — Antigravity's `IAgent` implementation (`antigravityAgent.ts`), ACP stdio client, client-tool MCP bridge, prompt context builder, and standalone AHP server entrypoint.
- [scripts/build-agent-host.mjs](scripts/build-agent-host.mjs) & [scripts/vscode-source.mjs](scripts/vscode-source.mjs) — Auto-fetches the pinned upstream `microsoft/vscode` Agent Host runtime into `.cache/vscode-src` and bundles `antigravityAgentHostServerMain`, `diffWorkerMain`, `antigravityMcpBridge`, and `watcherMain` into `out/agent-host/` using zero-native-addon Node shims (`node:sqlite`, `fs.watch`).
- [src/agentHostManager.ts](src/agentHostManager.ts) — Spawns/reuses the local AHP server and registers it via `vscode.chat.registerRemoteAgentHost`.
- [src/typescriptBridge.ts](src/typescriptBridge.ts) — Companion TypeScript LSP client for `vscode-agent-host://` with command namespacing and built-in TS dedup plugin coordination.
- [ts-plugin/antigravity-ts-dedup-plugin/index.js](ts-plugin/antigravity-ts-dedup-plugin/index.js) — Official TypeScript Server Plugin suppressing overlapping single-file fallback results strictly for our host authority.
- [src/extension.ts](src/extension.ts) — Extension entry point (`capabilities.agentsWindow.supported: true`).

## Tests

```sh
npm run compile         # Type-check extension and bundle Agent Host runtime
npm run test:installer  # Test argv.json & VSIX installer logic
npm test                # Run installer tests + Agents Window integration tests
```

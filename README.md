# Antigravity Chat for VS Code

A lightweight VS Code extension that integrates **Google Antigravity** (`agy acp`) directly into **VS Code's native Editor Chat UI** using the proposed `chatSessionsProvider`, `chatProvider`, `chatParticipantAdditions`, and `chatParticipantPrivate` APIs (modeled on [fivetran/dog-agent-demo](https://github.com/fivetran/dog-agent-demo)).

Antigravity runs directly against your local `file://` workspace in the regular Editor Window — no Remote Agent Host or Agents Window required.

## Prerequisites

- **VS Code Insiders** (`1.145.0` or later)
- **Node.js** `22+` and `npm`
- **Antigravity CLI (`agy`)** installed and signed in (auto-discovered at `~/.gemini/bin/agy` or on `PATH`; override via `antigravityAgent.cliExecutable`)

## Run in Development Mode

```sh
npm install
npm run dev:insiders
```

In the development window, open the Command Palette and run **Chat: New Antigravity Session**, or pick **Antigravity** from the Chat panel's session type picker. You can also launch with **F5** (`Run Antigravity Agent`).

## Install into VS Code Insiders (or Stable)

```sh
npm install
npm run install:insiders
```

For stable VS Code, run `npm run install:vscode`. The installer compiles and packages a local `.vsix`, installs it, and adds `"local.vscode-antigravity-agent"` to `enable-proposed-api` in `~/.vscode-insiders/argv.json` (preserving comments and saving `argv.json.bak` on first edit).

**Fully quit and reopen VS Code afterward**, then run **Chat: New Antigravity Session**.

To package a `.vsix` without installing or modifying `argv.json`:

```sh
npm run package:vsix
```

## Features

- **Native Editor Chat integration:** Runs in your local `file://` workspace so TypeScript, Pylance, Ruff, diagnostics, and editor features work normally.
- **Model & Effort Level picker:** Exposes discovered `agy` model families with per-model effort levels (`Low` / `Medium` / `High` / `Extra High` / `Max`) in VS Code's native model picker.
- **Mode & Permissions pickers:** Switch between `Interactive` and `Plan` modes and `Request review` / `Auto` / `Turbo` permission presets right in the Chat input bar (defaulting to whatever is configured in `agy`).
- **Live streaming UI:** Renders collapsible thinking blocks, live-updating tool invocation cards, `update_steps` checklists, and inline Question Carousels for `ask_question` and tool approvals.
- **VS Code Integrated Browser & Share with Agent:** Bridges VS Code's built-in Integrated Browser tools (`open_browser_page`, `read_page`, `screenshot_page`, `click_element`, `type_in_page`, `navigate_page`, `run_playwright_code`, etc.) to `agy acp` over a loopback MCP bridge, automatically injects tabs shared via **Share with Agent**, and supports VS Code's inline **Share Browser Tab** picker and **Add Element to Chat** attachments.
- **Saved `agy` sessions:** Lists saved Antigravity sessions in the Chat Sessions view and restores history when reopened.

## Settings

| Setting | Default | Description |
|---|---|---|
| `antigravityAgent.cliExecutable` | `null` | Path to `agy`. When `null`, auto-discovers `~/.gemini/bin/agy` and `PATH`. |
| `antigravityAgent.defaultPermissions` | `null` | Default permission preset (`request-review`, `auto`, `turbo`). When `null`, inherits from `~/.gemini/antigravity-cli/settings.json`. |
| `antigravityAgent.defaultMode` | `null` | Override default Antigravity execution mode (`default`, `accept-edits`, `auto`, `plan`). When `null`, inherits from `agy`. |
| `antigravityAgent.sandbox` | `false` | Pass `--sandbox` to `agy acp`. |
| `antigravityAgent.dangerouslySkipPermissions` | `false` | Pass `--dangerously-skip-permissions` to `agy acp`. |

## Architecture

The extension compiles directly to `out/*.js` with zero runtime npm dependencies:

- [src/acpClient.ts](src/acpClient.ts) — JSON-RPC 2.0 over NDJSON stdio client for `agy acp`.
- [src/antigravityChat.ts](src/antigravityChat.ts) — Manages `agy acp`, model catalog discovery, session history replay, steering yield handling, and streams ACP updates directly to VS Code's `ChatResponseStream`.
- [src/vscodeBrowserBridge.ts](src/vscodeBrowserBridge.ts) & [src/mcpBridge.ts](src/mcpBridge.ts) — Loopback HTTP bridge and stdio MCP shim exposing VS Code's Integrated Browser tools and **Share with Agent** context to `agy acp`.
- [src/extension.ts](src/extension.ts) — Registers the `LanguageModelChatProvider`, `ChatParticipant`, `ChatSessionItemController`, and `ChatSessionContentProvider`.

## Tests

```sh
npm run compile         # Type-check and emit out/*.js
npm run test:installer  # Test argv.json & VSIX installer logic
npm test                # Run installer tests + VS Code Insiders integration tests
```

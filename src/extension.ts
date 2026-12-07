import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import {
  AntigravityChatBackend,
  CHAT_SESSION_TYPE,
  readAgyCliSettings,
  resolveDefaultChatMode,
  resolveDefaultPermissionPreset,
  type AntigravityChatMode,
  type AntigravityConfig,
  type AntigravityPermissionPreset,
} from './antigravityChat';

export interface CompletedTurnEvent {
  readonly sessionId: string;
  readonly text: string;
  readonly error?: string;
}

export interface AntigravityExtensionApi {
  readonly backend: AntigravityChatBackend;
  readonly controller: vscode.ChatSessionItemController;
  readonly onDidCompleteTurn: vscode.Event<CompletedTurnEvent>;
}

function readConfig(): AntigravityConfig {
  const cfg = vscode.workspace.getConfiguration('antigravityAgent');
  const rawPerms = cfg.get<string | null>('defaultPermissions', null);
  const defaultPermissions: AntigravityPermissionPreset | null =
    rawPerms === 'request-review' || rawPerms === 'auto' || rawPerms === 'turbo' ? rawPerms : null;
  return {
    cliExecutable: cfg.get<string | null>('cliExecutable', null),
    defaultMode: cfg.get<string | null>('defaultMode', null),
    defaultPermissions,
    sandbox: cfg.get<boolean>('sandbox', false),
    dangerouslySkipPermissions: cfg.get<boolean>('dangerouslySkipPermissions', false),
  };
}

function getWorkspaceCwd(): string {
  const folder = vscode.workspace.workspaceFolders?.[0];
  return folder?.uri.scheme === 'file' ? folder.uri.fsPath : os.homedir();
}

function sessionIdFromUri(uri: vscode.Uri | undefined): string | undefined {
  if (!uri) {
    return undefined;
  }
  const raw = uri.path.replace(/^\/+/, '');
  return raw || undefined;
}

function parsePermissionPreset(raw: string | undefined, fallback: AntigravityPermissionPreset): AntigravityPermissionPreset {
  if (raw === 'request-review' || raw === 'auto' || raw === 'turbo') {
    return raw;
  }
  return fallback;
}

function createOptionGroups(
  cfg: AntigravityConfig,
  backend: AntigravityChatBackend,
  previous?: vscode.ChatSessionInputState,
): vscode.ChatSessionProviderOptionGroup[] {
  const agySettings = readAgyCliSettings();
  const defaultMode = resolveDefaultChatMode(cfg, agySettings, backend.defaultAcpModeId);
  const defaultPerms = resolveDefaultPermissionPreset(cfg, agySettings, backend.modes, backend.defaultAcpModeId);

  const prevMode = previous?.groups.find((g) => g.id === 'mode')?.selected?.id;
  const prevPerms = previous?.groups.find((g) => g.id === 'permissions')?.selected?.id;

  const modeItems: vscode.ChatSessionProviderOptionItem[] = [
    { id: 'interactive', name: 'Interactive', description: 'Execute tasks interactively with Antigravity.', default: defaultMode !== 'plan' },
    { id: 'plan', name: 'Plan', description: 'Plan carefully before making edits or running commands.', default: defaultMode === 'plan' },
  ];
  const selectedMode = modeItems.find((i) => i.id === prevMode) ?? modeItems.find((i) => i.default) ?? modeItems[0];

  const permItems: vscode.ChatSessionProviderOptionItem[] = [
    {
      id: 'request-review',
      name: 'Request review',
      description: 'Ask before file edits, terminal commands, and external actions.',
      icon: new vscode.ThemeIcon('shield'),
      default: defaultPerms === 'request-review',
    },
    {
      id: 'auto',
      name: 'Auto',
      description: 'Auto-approve workspace edits and safe commands; ask before irreversible actions.',
      icon: new vscode.ThemeIcon('sparkle'),
      default: defaultPerms === 'auto',
    },
    {
      id: 'turbo',
      name: 'Turbo',
      description: 'Auto-approve all edits, commands, and tool calls without asking.',
      icon: new vscode.ThemeIcon('zap'),
      default: defaultPerms === 'turbo',
    },
  ];
  const selectedPerm = permItems.find((i) => i.id === prevPerms) ?? permItems.find((i) => i.default) ?? permItems[0];

  return [
    { id: 'mode', name: 'Mode', icon: new vscode.ThemeIcon('settings'), items: modeItems, selected: selectedMode },
    { id: 'permissions', name: 'Permissions', icon: new vscode.ThemeIcon('shield'), items: permItems, selected: selectedPerm },
  ];
}

export function activate(context: vscode.ExtensionContext): AntigravityExtensionApi {
  const output = vscode.window.createOutputChannel('Antigravity Agent');
  const log = (line: string) => output.appendLine(`${new Date().toISOString()} ${line}`);
  const backend = new AntigravityChatBackend(readConfig(), log, getWorkspaceCwd);
  const onDidCompleteTurn = new vscode.EventEmitter<CompletedTurnEvent>();
  const liveItems = new Map<string, vscode.ChatSessionItem>();

  // Kick off async model discovery so the native model picker populates right away.
  void backend.ensureCatalog().catch((err) => {
    log(`[Antigravity] Initial catalog discovery failed: ${err instanceof Error ? err.message : String(err)}`);
  });

  // Register Antigravity models scoped to the 'antigravity' chat session type.
  const modelProvider = vscode.lm.registerLanguageModelChatProvider(CHAT_SESSION_TYPE, {
    onDidChangeLanguageModelChatInformation: backend.onDidChangeModels,
    provideLanguageModelChatInformation: async () => {
      await backend.ensureCatalog().catch(() => {});
      return [...backend.models];
    },
    provideTokenCount: async (_model, text) => Math.ceil(String(text).length / 4),
    provideLanguageModelChatResponse: async (_model, _messages, _options, progress) => {
      progress.report(
        new vscode.LanguageModelTextPart('Use "Chat: New Antigravity Session" to chat with Antigravity.'),
      );
    },
  });

  // Main request handler bridging VS Code Editor Chat turns to `agy acp`.
  const handleRequest: vscode.ChatRequestHandler = async (request, chatContext, stream, token) => {
    const sessionItem = chatContext.chatSessionContext?.chatSessionItem;
    const sessionUri = sessionItem?.resource;
    let sessionId = sessionIdFromUri(sessionUri);
    if (!sessionId) {
      sessionId = await backend.createSession(getWorkspaceCwd());
    }

    const groups = chatContext.chatSessionContext?.inputState?.groups ?? [];
    const cfg = readConfig();
    const agySettings = readAgyCliSettings();
    const defaultPerms = resolveDefaultPermissionPreset(cfg, agySettings, backend.modes, backend.defaultAcpModeId);
    const mode: AntigravityChatMode = groups.find((g) => g.id === 'mode')?.selected?.id === 'plan' ? 'plan' : 'interactive';
    const permissions = parsePermissionPreset(groups.find((g) => g.id === 'permissions')?.selected?.id, defaultPerms);

    const trackedItem = (sessionUri ? controller.items.get(sessionUri) : undefined) ?? liveItems.get(sessionId);
    const startedAt = Date.now();
    if (trackedItem) {
      trackedItem.status = vscode.ChatSessionStatus.InProgress;
      trackedItem.timing = {
        created: trackedItem.timing?.created ?? startedAt,
        lastRequestStarted: startedAt,
      };
    }

    log(`[Antigravity] handleRequest session=${sessionId} model=${request.model?.id ?? 'default'} mode=${mode} permissions=${permissions}`);
    try {
      const text = await backend.sendTurn({
        sessionId,
        request,
        mode,
        permissions,
        stream,
        token,
        onTitle: (title) => {
          if (trackedItem) {
            trackedItem.label = title;
          }
        },
      });
      if (trackedItem) {
        trackedItem.status = vscode.ChatSessionStatus.Completed;
        trackedItem.timing = {
          created: trackedItem.timing?.created ?? startedAt,
          lastRequestStarted: startedAt,
          lastRequestEnded: Date.now(),
        };
      }
      onDidCompleteTurn.fire({ sessionId, text });
      return {};
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      log(`[Antigravity] Turn error: ${message}`);
      if (trackedItem) {
        trackedItem.status = vscode.ChatSessionStatus.Failed;
        trackedItem.timing = {
          created: trackedItem.timing?.created ?? startedAt,
          lastRequestStarted: startedAt,
          lastRequestEnded: Date.now(),
        };
      }
      onDidCompleteTurn.fire({ sessionId, text: '', error: message });
      return { errorDetails: { message } };
    }
  };

  const agent = vscode.chat.createChatParticipant(CHAT_SESSION_TYPE, handleRequest);
  agent.iconPath = new vscode.ThemeIcon('sparkle');

  // Manage Antigravity sessions in VS Code's native Chat Sessions list.
  const controller = vscode.chat.createChatSessionItemController(CHAT_SESSION_TYPE, async () => {
    const sessions = await backend.listSessions();
    const workspaceCwd = getWorkspaceCwd();
    const byId = new Map<string, vscode.ChatSessionItem>();

    for (const entry of sessions) {
      const existing = liveItems.get(entry.sessionId);
      if (existing) {
        if (entry.title?.trim() && existing.label !== entry.title.trim()) {
          existing.label = entry.title.trim();
        }
        byId.set(entry.sessionId, existing);
        continue;
      }
      const uri = vscode.Uri.from({ scheme: CHAT_SESSION_TYPE, path: `/${entry.sessionId}` });
      const item = controller.createChatSessionItem(uri, entry.title?.trim() || 'Antigravity Session');
      item.iconPath = new vscode.ThemeIcon('sparkle');
      item.status = vscode.ChatSessionStatus.Completed;
      if (entry.cwd && entry.cwd !== workspaceCwd) {
        item.description = path.basename(entry.cwd);
      }
      if (entry.updatedAt) {
        const ms = Date.parse(entry.updatedAt);
        if (!Number.isNaN(ms)) {
          item.timing = { created: ms, lastRequestEnded: ms };
        }
      }
      byId.set(entry.sessionId, item);
    }

    // Preserve any newly created / active live sessions not yet returned by `session/list`.
    for (const [id, item] of liveItems) {
      if (!byId.has(id)) {
        byId.set(id, item);
      }
    }

    controller.items.replace([...byId.values()]);
  });

  controller.newChatSessionItemHandler = async ({ request }) => {
    const acpSessionId = await backend.createSession(getWorkspaceCwd());
    const uri = vscode.Uri.from({ scheme: CHAT_SESSION_TYPE, path: `/${acpSessionId}` });
    const label = request.prompt.trim().slice(0, 60) || 'Antigravity Session';
    const item = controller.createChatSessionItem(uri, label);
    item.iconPath = new vscode.ThemeIcon('sparkle');
    item.status = vscode.ChatSessionStatus.InProgress;
    item.timing = { created: Date.now() };
    liveItems.set(acpSessionId, item);
    return item;
  };

  controller.getChatSessionInputState = (_sessionResource, { previousInputState }) => {
    return controller.createChatSessionInputState(createOptionGroups(readConfig(), backend, previousInputState));
  };

  const contentProvider = vscode.chat.registerChatSessionContentProvider(
    CHAT_SESSION_TYPE,
    {
      provideChatSessionContent: async (resource, _token, { inputState }) => {
        const options: Record<string, string> = {};
        for (const group of inputState.groups) {
          if (group.selected) {
            options[group.id] = group.selected.id;
          }
        }
        const sessionId = sessionIdFromUri(resource);
        if (!sessionId) {
          return { history: [], options, requestHandler: handleRequest };
        }
        const loaded = await backend.loadSessionHistory(sessionId, CHAT_SESSION_TYPE, getWorkspaceCwd());
        return {
          title: loaded.title,
          history: loaded.history,
          options,
          requestHandler: handleRequest,
        };
      },
    },
    agent,
    { supportsInterruptions: true },
  );

  context.subscriptions.push(
    output,
    backend,
    onDidCompleteTurn,
    modelProvider,
    agent,
    controller,
    contentProvider,
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('antigravityAgent')) {
        backend.updateConfig(readConfig());
      }
    }),
    vscode.commands.registerCommand('antigravity-agent.newSession', () =>
      vscode.commands.executeCommand(`workbench.action.chat.openNewChatSessionInPlace.${CHAT_SESSION_TYPE}`, 'editor'),
    ),
    vscode.commands.registerCommand('antigravity-agent.showLogs', () => output.show(true)),
    vscode.commands.registerCommand('antigravity-agent.restart', () => {
      liveItems.clear();
      backend.restart();
      void backend.ensureCatalog();
      void vscode.window.showInformationMessage('Antigravity backend restarted.');
    }),
  );

  return { backend, controller, onDidCompleteTurn: onDidCompleteTurn.event };
}

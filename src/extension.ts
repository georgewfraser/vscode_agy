import * as fs from 'node:fs';
import * as vscode from 'vscode';
import { AntigravityAgentHostManager, type AgentHostStatus } from './agentHostManager';
import { AntigravityGitDecorationBridge } from './gitDecorationBridge';
import { startStartupTabRecovery } from './startupTabRecovery';
import { AntigravityTypeScriptBridge } from './typescriptBridge';

export interface AntigravityExtensionApi {
  readonly manager: AntigravityAgentHostManager;
  readonly tsBridge: AntigravityTypeScriptBridge;
  readonly gitBridge: AntigravityGitDecorationBridge;
  waitForReady(): Promise<AgentHostStatus>;
  getStatus(): AgentHostStatus;
}

function unwrapAgentHostUriToLocalFile(uri: vscode.Uri): vscode.Uri | undefined {
  if (uri.scheme === 'file') {
    return uri;
  }
  if (uri.scheme !== 'vscode-agent-host') {
    return undefined;
  }
  // `vscode-agent-host://<authority>/<path>?_ah=...` points directly to local disk for our loopback host.
  const fsPath = uri.path;
  if (!fsPath || !fs.existsSync(fsPath)) {
    return undefined;
  }
  return vscode.Uri.file(fsPath);
}

export function activate(context: vscode.ExtensionContext): AntigravityExtensionApi {
  const output = vscode.window.createOutputChannel('Antigravity Agent', { log: true });
  const manager = new AntigravityAgentHostManager(context, output);
  const tsBridge = new AntigravityTypeScriptBridge(output);
  const gitBridge = new AntigravityGitDecorationBridge(output);

  let startupTabRecovery: vscode.Disposable | undefined;

  const beginTabRecovery = (authority: string): void => {
    startupTabRecovery?.dispose();
    startupTabRecovery = startStartupTabRecovery(authority, {
      getTabGroups: () => vscode.window.tabGroups.all,
      getVisibleTextEditorUris: () => vscode.window.visibleTextEditors.map((e) => e.document.uri.toString()),
      statUri: (uri) => Promise.resolve(vscode.workspace.fs.stat(uri)),
      reopenTextTab: (uri, options) => Promise.resolve(vscode.commands.executeCommand('vscode.open', uri, options)),
      reopenDiffTab: (original, modified, label, options) =>
        Promise.resolve(vscode.commands.executeCommand('vscode.diff', original, modified, label, options)),
      onDidChangeTabs: (listener) => vscode.window.tabGroups.onDidChangeTabs(() => listener()),
      log: (line) => output.appendLine(line),
    });
  };

  const startAll = async (): Promise<AgentHostStatus> => {
    const status = await manager.start();
    if (status.running && status.authority) {
      beginTabRecovery(status.authority);
      gitBridge.start(status.authority);
      try {
        await tsBridge.start(status.authority);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        output.appendLine(`[ts-bridge] Failed to start TypeScript LSP: ${message}`);
      }
    }
    return status;
  };

  const readyPromise = startAll().catch((err) => {
    const message = err instanceof Error ? err.message : String(err);
    output.appendLine(`[extension] Failed to start Antigravity Agent Host: ${message}`);
    void vscode.window.showErrorMessage(`Antigravity Agent Host failed to start: ${message}`);
    return manager.status;
  });

  context.subscriptions.push(
    output,
    { dispose: () => startupTabRecovery?.dispose() },
    gitBridge,
    tsBridge,
    manager,
    vscode.workspace.onDidChangeConfiguration(async (event) => {
      if (event.affectsConfiguration('antigravityAgent.typescriptIntelligence')) {
        const enabled = vscode.workspace
          .getConfiguration('antigravityAgent')
          .get<boolean>('typescriptIntelligence', true);
        if (enabled && manager.status.authority) {
          await tsBridge.start(manager.status.authority);
        } else {
          await tsBridge.stop();
        }
      }
    }),
    vscode.commands.registerCommand('antigravity-agent.showStatus', async () => {
      const s = manager.status;
      const summary = s.running
        ? `Antigravity Agent Host running at ws://${s.address} (pid=${s.pid}, owned=${s.ownedByThisWindow}, tsLsp=${tsBridge.isRunning ? 'ready' : 'off'}, gitDecorations=${gitBridge.isActive ? 'on' : 'off'})`
        : 'Antigravity Agent Host is not running.';
      output.appendLine(`[status] ${summary}`);
      await vscode.window.showInformationMessage(summary);
    }),
    vscode.commands.registerCommand('antigravity-agent.showLogs', () => {
      output.show(true);
    }),
    vscode.commands.registerCommand('antigravity-agent.restart', async () => {
      output.appendLine('[extension] Restarting Antigravity Agent Host...');
      try {
        gitBridge.stop();
        await tsBridge.stop();
        const s = await manager.restart();
        if (s.running && s.authority) {
          beginTabRecovery(s.authority);
          gitBridge.start(s.authority);
          await tsBridge.start(s.authority);
        }
        void vscode.window.showInformationMessage(`Antigravity Agent Host restarted at ws://${s.address}`);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        void vscode.window.showErrorMessage(`Failed to restart Antigravity Agent Host: ${message}`);
      }
    }),
    vscode.commands.registerCommand('antigravity-agent.openInEditor', async () => {
      const activeUri = vscode.window.activeTextEditor?.document.uri;
      const localFile = activeUri ? unwrapAgentHostUriToLocalFile(activeUri) : undefined;
      if (localFile) {
        await vscode.commands.executeCommand('vscode.open', localFile);
        return;
      }
      const folderUri = vscode.workspace.workspaceFolders?.[0]?.uri;
      const localFolder = folderUri ? unwrapAgentHostUriToLocalFile(folderUri) : undefined;
      if (localFolder) {
        await vscode.commands.executeCommand('vscode.openFolder', localFolder, { forceNewWindow: true });
        return;
      }
      void vscode.window.showInformationMessage('No local Antigravity file or folder is currently open.');
    }),
  );

  return {
    manager,
    tsBridge,
    gitBridge,
    waitForReady: () => readyPromise,
    getStatus: () => manager.status,
  };
}

export function deactivate(): void {
  // Cleanup handled via context.subscriptions.
}

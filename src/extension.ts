import * as os from 'os';
import * as vscode from 'vscode';
import { AntigravityAgent, resolveAgyExecutable } from './antigravity/antigravityAgent';
import { AhpWebSocketServer } from './server/ahpServer';

export interface AntigravityExtensionStatus {
  readonly running: boolean;
  readonly address: string | undefined;
  readonly hostName: string;
  readonly cliExecutable: string;
  readonly modelCount: number;
  readonly connectedClients: number;
  readonly remoteAgentHostRegistered: boolean;
}

class AntigravityHostController implements vscode.Disposable {
  private _agent: AntigravityAgent | undefined;
  private _server: AhpWebSocketServer | undefined;
  private _remoteHostRegistration: vscode.Disposable | undefined;
  private _statusBar: vscode.StatusBarItem;
  private _hostName = 'Antigravity';
  private _cliExecutable = 'agy';

  constructor(private readonly _output: vscode.OutputChannel) {
    this._statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
    this._statusBar.command = 'antigravity-agent.status';
    this._statusBar.text = '$(sparkle) Antigravity: Starting…';
    this._statusBar.show();
  }

  getStatus(): AntigravityExtensionStatus {
    return {
      running: Boolean(this._server?.address),
      address: this._server?.address,
      hostName: this._hostName,
      cliExecutable: this._cliExecutable,
      modelCount: this._agent?.models.length ?? 0,
      connectedClients: this._server?.connectedClientCount ?? 0,
      remoteAgentHostRegistered: Boolean(this._remoteHostRegistration),
    };
  }

  async start(): Promise<void> {
    this.stop();

    const cfg = vscode.workspace.getConfiguration('antigravityAgent');
    const configuredCli = cfg.get<string | null>('cliExecutable') ?? null;
    this._cliExecutable = resolveAgyExecutable(configuredCli);
    this._hostName = cfg.get<string>('hostName') || 'Antigravity';
    const port = cfg.get<number>('port') ?? 48732;
    const defaultMode = cfg.get<string>('defaultMode') ?? 'default';
    const sandbox = cfg.get<boolean>('sandbox') ?? false;
    const dangerouslySkipPermissions = cfg.get<boolean>('dangerouslySkipPermissions') ?? false;
    const defaultWorkingDirectory =
      vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? os.homedir();

    const log = (line: string) => this._output.appendLine(`[${new Date().toISOString()}] ${line}`);

    log(`Starting Antigravity Agent Host (cli=${this._cliExecutable}, port=${port}, mode=${defaultMode})`);

    const agent = new AntigravityAgent(
      {
        cliExecutable: this._cliExecutable,
        defaultMode,
        sandbox,
        dangerouslySkipPermissions,
        defaultWorkingDirectory,
      },
      log,
    );

    const server = new AhpWebSocketServer(agent, { port }, log);
    this._agent = agent;
    this._server = server;

    const address = await server.start();

    // Discover Antigravity models and capabilities asynchronously (or right away)
    try {
      await agent.initialize();
      log(`Discovered ${agent.models.length} Antigravity models`);
    } catch (err) {
      log(
        `Warning: Antigravity CLI initialization failed (${err instanceof Error ? err.message : String(err)}). ` +
          `Server is running and will retry on first session.`,
      );
    }

    // Register with VS Code Insiders Agents view & Chat via proposed `remoteAgentHost` API
    if (typeof vscode.chat?.registerRemoteAgentHost === 'function') {
      this._remoteHostRegistration = vscode.chat.registerRemoteAgentHost({
        name: this._hostName,
        address,
        connectionToken: server.connectionToken,
      });
      log(`Registered remote agent host "${this._hostName}" at ${address}`);
      this._statusBar.text = `$(sparkle) Antigravity (${agent.models.length} models)`;
      this._statusBar.tooltip = `Antigravity Agent Host running at ${address}\nCLI: ${this._cliExecutable}`;
    } else {
      log(
        'WARNING: vscode.chat.registerRemoteAgentHost is unavailable. ' +
          'Make sure VS Code Insiders is launched with `--enable-proposed-api=local.vscode-antigravity-agent`.',
      );
      this._statusBar.text = '$(warning) Antigravity (Proposed API disabled)';
      this._statusBar.tooltip =
        'Launch VS Code Insiders with --enable-proposed-api=local.vscode-antigravity-agent';
    }
  }

  stop(): void {
    this._remoteHostRegistration?.dispose();
    this._remoteHostRegistration = undefined;
    this._server?.dispose();
    this._server = undefined;
    this._agent?.dispose();
    this._agent = undefined;
  }

  dispose(): void {
    this.stop();
    this._statusBar.dispose();
  }
}

let controller: AntigravityHostController | undefined;

export async function activate(context: vscode.ExtensionContext): Promise<AntigravityExtensionStatus> {
  const output = vscode.window.createOutputChannel('Antigravity Agent');
  controller = new AntigravityHostController(output);

  context.subscriptions.push(
    output,
    controller,
    vscode.commands.registerCommand('antigravity-agent.status', () => {
      const status = controller?.getStatus();
      if (status) {
        const msg = status.running
          ? `Antigravity Agent Host is running at ${status.address} (${status.modelCount} models, ${status.connectedClients} VS Code client(s), remoteAgentHost=${status.remoteAgentHostRegistered ? 'registered' : 'unavailable'})`
          : 'Antigravity Agent Host is not running.';
        void vscode.window.showInformationMessage(msg, 'Show Logs').then((choice) => {
          if (choice === 'Show Logs') {
            output.show(true);
          }
        });
      }
      return status;
    }),
    vscode.commands.registerCommand('antigravity-agent.showLogs', () => {
      output.show(true);
    }),
    vscode.commands.registerCommand('antigravity-agent.restart', async () => {
      await controller?.start();
      const status = controller?.getStatus();
      void vscode.window.showInformationMessage(
        `Antigravity Agent Host restarted at ${status?.address ?? 'unknown'} (${status?.modelCount ?? 0} models).`,
      );
      return status;
    }),
  );

  await controller.start();
  return controller.getStatus();
}

export function deactivate(): void {
  controller?.dispose();
  controller = undefined;
}

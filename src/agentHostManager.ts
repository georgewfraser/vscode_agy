import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as path from 'node:path';
import * as vscode from 'vscode';

export interface AgentHostStatus {
  readonly running: boolean;
  readonly ownedByThisWindow: boolean;
  readonly pid: number | undefined;
  readonly address: string | undefined;
  readonly authority: string | undefined;
  readonly connectionToken: string | undefined;
}

interface PersistedServerState {
  readonly pid: number;
  readonly port: number;
  readonly token: string;
}

export function computeAgentHostAuthority(address: string): string {
  const normalized = address.startsWith('ws://') ? address.slice('ws://'.length) : address;
  return normalized.replaceAll(':', '__');
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function canConnectTcp(host: string, port: number, timeoutMs = 600): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const socket = net.connect({ host, port });
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) {
        return;
      }
      settled = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs, () => finish(false));
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
  });
}

export class AntigravityAgentHostManager implements vscode.Disposable {
  private _child: ChildProcessWithoutNullStreams | undefined;
  private _registration: vscode.Disposable | undefined;
  private _status: AgentHostStatus = {
    running: false,
    ownedByThisWindow: false,
    pid: undefined,
    address: undefined,
    authority: undefined,
    connectionToken: undefined,
  };
  private _startPromise: Promise<AgentHostStatus> | undefined;
  private _disposed = false;

  constructor(
    private readonly _context: vscode.ExtensionContext,
    private readonly _output: vscode.OutputChannel,
  ) {}

  get status(): AgentHostStatus {
    return this._status;
  }

  private get _stateFilePath(): string {
    return path.join(this._context.globalStorageUri.fsPath, 'server-state.json');
  }

  private get _agentHostUserDataDir(): string {
    return path.join(this._context.globalStorageUri.fsPath, 'agent-host-data');
  }

  private get _serverEntryPoint(): string {
    return path.join(
      this._context.extensionPath,
      'out',
      'agent-host',
      'vs',
      'platform',
      'agentHost',
      'node',
      'antigravityAgentHostServerMain.js',
    );
  }

  async start(): Promise<AgentHostStatus> {
    if (this._status.running) {
      return this._status;
    }
    if (this._startPromise) {
      return this._startPromise;
    }
    this._startPromise = this._startInternal().finally(() => {
      this._startPromise = undefined;
    });
    return this._startPromise;
  }

  async restart(): Promise<AgentHostStatus> {
    await this._stopInternal(true);
    return this.start();
  }

  private async _startInternal(): Promise<AgentHostStatus> {
    fs.mkdirSync(this._context.globalStorageUri.fsPath, { recursive: true });

    const cfg = vscode.workspace.getConfiguration('antigravityAgent');
    const configuredPort = cfg.get<number>('port', 48732);

    // Check if another VS Code window (e.g. Editor + Agents Window) already launched the server.
    const existing = this._readPersistedState();
    if (existing && isPidAlive(existing.pid)) {
      const reachable = await canConnectTcp('127.0.0.1', existing.port);
      if (reachable) {
        this._output.appendLine(
          `[extension] Reusing running Antigravity Agent Host (pid=${existing.pid}, port=${existing.port})`,
        );
        return this._registerHost(existing.port, existing.token, existing.pid, false);
      }
    }

    if (!fs.existsSync(this._serverEntryPoint)) {
      throw new Error(`Bundled Antigravity Agent Host server not found at ${this._serverEntryPoint}`);
    }

    const token = crypto.randomBytes(24).toString('hex');
    const portBusy = configuredPort > 0 ? await canConnectTcp('127.0.0.1', configuredPort) : false;
    const requestedPort = portBusy ? 0 : configuredPort;
    if (portBusy) {
      this._output.appendLine(
        `[extension] Port ${configuredPort} is already in use by another process; using an ephemeral port.`,
      );
    }

    const userDataDir = this._agentHostUserDataDir;
    const logsDir = path.join(userDataDir, 'logs');
    fs.mkdirSync(logsDir, { recursive: true });

    const cliExecutable = cfg.get<string | null>('cliExecutable', null);
    const sandbox = cfg.get<boolean>('sandbox', false);
    const dangerouslySkipPermissions = cfg.get<boolean>('dangerouslySkipPermissions', false);

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1',
      ...(cliExecutable ? { ANTIGRAVITY_CLI_EXECUTABLE: cliExecutable } : {}),
      ...(sandbox ? { ANTIGRAVITY_SANDBOX: '1' } : {}),
      ...(dangerouslySkipPermissions ? { ANTIGRAVITY_DANGEROUSLY_SKIP_PERMISSIONS: '1' } : {}),
    };

    const args = [
      this._serverEntryPoint,
      '--port',
      String(requestedPort),
      '--host',
      '127.0.0.1',
      '--connection-token',
      token,
      '--user-data-dir',
      userDataDir,
      '--logsPath',
      logsDir,
    ];

    this._output.appendLine(`[extension] Launching Antigravity Agent Host (${process.execPath} ${args[0]})`);
    const child = spawn(process.execPath, args, {
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this._child = child;

    const listeningPort = await new Promise<number>((resolve, reject) => {
      let stdoutBuf = '';
      let stderrTail = '';
      let settled = false;

      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          reject(new Error(`Timed out waiting for Antigravity Agent Host READY signal. stderr:\n${stderrTail}`));
        }
      }, 20_000);

      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => {
        stdoutBuf += chunk;
        const lines = stdoutBuf.split('\n');
        stdoutBuf = lines.pop() ?? '';
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed) {
            continue;
          }
          this._output.appendLine(`[agent-host] ${trimmed}`);
          const match = /^READY:(\d+)$/.exec(trimmed);
          if (match && !settled) {
            settled = true;
            clearTimeout(timer);
            resolve(Number(match[1]));
          }
        }
      });

      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk: string) => {
        stderrTail = (stderrTail + chunk).slice(-4000);
        for (const line of chunk.split('\n')) {
          if (line.trim()) {
            this._output.appendLine(`[agent-host] ${line}`);
          }
        }
      });

      child.once('error', (err) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(err);
        }
      });

      child.once('exit', (code, signal) => {
        this._output.appendLine(`[extension] Antigravity Agent Host exited (code=${code}, signal=${signal})`);
        if (this._child === child) {
          this._child = undefined;
          this._status = {
            running: false,
            ownedByThisWindow: false,
            pid: undefined,
            address: undefined,
            authority: undefined,
            connectionToken: undefined,
          };
        }
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error(`Antigravity Agent Host exited before READY (code=${code}, signal=${signal}). stderr:\n${stderrTail}`));
        }
      });
    });

    if (this._disposed) {
      await this._stopInternal(false);
      return this._status;
    }

    const pid = child.pid;
    if (pid !== undefined) {
      this._writePersistedState({ pid, port: listeningPort, token });
    }
    return this._registerHost(listeningPort, token, pid, true);
  }

  private _registerHost(
    port: number,
    token: string,
    pid: number | undefined,
    ownedByThisWindow: boolean,
  ): AgentHostStatus {
    this._registration?.dispose();
    const address = `127.0.0.1:${port}`;
    const authority = computeAgentHostAuthority(address);

    if (typeof vscode.chat?.registerRemoteAgentHost === 'function') {
      this._registration = vscode.chat.registerRemoteAgentHost({
        name: 'Antigravity',
        address,
        connectionToken: token,
      });
      this._output.appendLine(`[extension] Registered Remote Agent Host "Antigravity" at ws://${address}`);
    } else {
      this._output.appendLine(
        '[extension] WARNING: vscode.chat.registerRemoteAgentHost is unavailable (enable proposed API "remoteAgentHost").',
      );
    }

    this._status = {
      running: true,
      ownedByThisWindow,
      pid,
      address,
      authority,
      connectionToken: token,
    };
    return this._status;
  }

  private _readPersistedState(): PersistedServerState | undefined {
    try {
      const raw = fs.readFileSync(this._stateFilePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<PersistedServerState>;
      if (
        typeof parsed.pid === 'number' &&
        typeof parsed.port === 'number' &&
        typeof parsed.token === 'string' &&
        parsed.port > 0
      ) {
        return { pid: parsed.pid, port: parsed.port, token: parsed.token };
      }
    } catch {
      // ignore missing/corrupt state
    }
    return undefined;
  }

  private _writePersistedState(state: PersistedServerState): void {
    try {
      fs.writeFileSync(this._stateFilePath, JSON.stringify(state, null, 2));
    } catch {
      // non-fatal
    }
  }

  private _clearPersistedStateIfOwned(pid: number | undefined): void {
    if (pid === undefined) {
      return;
    }
    const current = this._readPersistedState();
    if (current?.pid === pid) {
      try {
        fs.unlinkSync(this._stateFilePath);
      } catch {
        // ignore
      }
    }
  }

  private async _stopInternal(killExternalIfOwned: boolean): Promise<void> {
    this._registration?.dispose();
    this._registration = undefined;

    const child = this._child;
    this._child = undefined;
    if (child) {
      const pid = child.pid;
      this._clearPersistedStateIfOwned(pid);
      await new Promise<void>((resolve) => {
        let done = false;
        const finish = () => {
          if (!done) {
            done = true;
            resolve();
          }
        };
        child.once('exit', finish);
        try {
          child.kill('SIGTERM');
        } catch {
          finish();
          return;
        }
        setTimeout(() => {
          if (!done) {
            try {
              child.kill('SIGKILL');
            } catch {
              // ignore
            }
            finish();
          }
        }, 3000);
      });
    } else if (killExternalIfOwned) {
      const existing = this._readPersistedState();
      if (existing && isPidAlive(existing.pid)) {
        try {
          process.kill(existing.pid, 'SIGTERM');
        } catch {
          // ignore
        }
        this._clearPersistedStateIfOwned(existing.pid);
        await new Promise((r) => setTimeout(r, 400));
      }
    }

    this._status = {
      running: false,
      ownedByThisWindow: false,
      pid: undefined,
      address: undefined,
      authority: undefined,
      connectionToken: undefined,
    };
  }

  dispose(): void {
    this._disposed = true;
    void this._stopInternal(false);
  }
}

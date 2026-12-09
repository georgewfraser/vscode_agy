import { spawn } from 'node:child_process';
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

export interface PersistedServerState {
  readonly pid: number;
  readonly port: number;
  readonly token: string;
  readonly entryPoint?: string;
  readonly entryMtimeMs?: number;
}

export interface StartupLockOptions {
  readonly timeoutMs?: number;
  readonly staleMs?: number;
  readonly retryDelayMs?: number;
}

export function computeAgentHostAuthority(address: string): string {
  const normalized = address.startsWith('ws://') ? address.slice('ws://'.length) : address;
  return normalized.replaceAll(':', '__');
}

/**
 * Resolves env vars so the detached Agent Host process (launched with VS Code's
 * own Electron binary via `ELECTRON_RUN_AS_NODE=1`) can load VS Code's ABI-matched
 * `node-pty` and `@vscode/tree-sitter-wasm` JS + `.wasm` assets from `appRoot`.
 */
export function resolveVSCodeRuntimeNodeModulesEnv(
  appRoot: string | undefined,
): Record<string, string> {
  if (!appRoot) {
    return {};
  }
  const env: Record<string, string> = {
    ANTIGRAVITY_VSCODE_APP_ROOT: appRoot,
  };
  const unpackedDir = path.join(appRoot, 'node_modules.asar.unpacked');
  const plainDir = path.join(appRoot, 'node_modules');
  if (fs.existsSync(unpackedDir)) {
    env.VSCODE_DEV_INJECT_NODE_MODULE_LOOKUP_PATH = unpackedDir;
  } else if (fs.existsSync(plainDir)) {
    env.VSCODE_DEV_INJECT_NODE_MODULE_LOOKUP_PATH = plainDir;
  }
  return env;
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    return (err as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

export function canConnectTcp(host: string, port: number, timeoutMs = 600): Promise<boolean> {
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

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function writeFileAtomic(filePath: string, content: string): void {
  const tmpPath = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmpPath, content);
  fs.renameSync(tmpPath, filePath);
}

/**
 * Acquires an exclusive cross-process file lock using `O_CREAT | O_EXCL` (`wx`),
 * automatically recovering from locks left behind by crashed processes.
 */
export async function acquireStartupLock(
  lockPath: string,
  options: StartupLockOptions = {},
): Promise<() => void> {
  const timeoutMs = options.timeoutMs ?? 30_000;
  const staleMs = options.staleMs ?? 30_000;
  const retryDelayMs = options.retryDelayMs ?? 100;
  const lockToken = `${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
  const deadline = Date.now() + timeoutMs;

  while (true) {
    try {
      const fd = fs.openSync(lockPath, 'wx');
      try {
        fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, token: lockToken, createdAt: Date.now() }));
      } finally {
        fs.closeSync(fd);
      }
      let released = false;
      return () => {
        if (released) {
          return;
        }
        released = true;
        try {
          const raw = fs.readFileSync(lockPath, 'utf8');
          const parsed = JSON.parse(raw) as { token?: string };
          if (parsed.token === lockToken) {
            fs.unlinkSync(lockPath);
          }
        } catch {
          // Best-effort cleanup if file already removed/replaced
          try {
            fs.unlinkSync(lockPath);
          } catch {
            // ignore
          }
        }
      };
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST') {
        throw err;
      }

      // Inspect existing lock to see if the holder crashed or timed out.
      let stale = false;
      try {
        const stat = fs.statSync(lockPath);
        const ageMs = Date.now() - stat.mtimeMs;
        const raw = fs.readFileSync(lockPath, 'utf8').trim();
        if (!raw) {
          // Another process may be mid-write right after open('wx').
          if (ageMs > 1_000) {
            stale = true;
          }
        } else {
          const parsed = JSON.parse(raw) as { pid?: number; createdAt?: number };
          const ownerAlive = typeof parsed.pid === 'number' ? isPidAlive(parsed.pid) : false;
          const lockAge = typeof parsed.createdAt === 'number' ? Date.now() - parsed.createdAt : ageMs;
          if (!ownerAlive || lockAge > staleMs) {
            stale = true;
          }
        }
      } catch (inspectErr: unknown) {
        if ((inspectErr as NodeJS.ErrnoException)?.code === 'ENOENT') {
          // Holder just released it; retry immediately.
          continue;
        }
        // Corrupt lock file — treat as stale if older than 1s.
        try {
          const stat = fs.statSync(lockPath);
          if (Date.now() - stat.mtimeMs > 1_000) {
            stale = true;
          }
        } catch {
          continue;
        }
      }

      if (stale) {
        try {
          fs.unlinkSync(lockPath);
        } catch {
          // Another waiter may have already removed it.
        }
        continue;
      }

      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for Antigravity Agent Host startup lock (${lockPath}).`);
      }
      await delay(retryDelayMs);
    }
  }
}

export async function waitForPidExit(pid: number, timeoutMs = 3_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) {
      return true;
    }
    await delay(50);
  }
  return !isPidAlive(pid);
}

export async function terminatePid(pid: number, gracefulTimeoutMs = 3_000): Promise<void> {
  if (!isPidAlive(pid)) {
    return;
  }
  try {
    process.kill(pid, 'SIGTERM');
  } catch {
    return;
  }
  if (await waitForPidExit(pid, gracefulTimeoutMs)) {
    return;
  }
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    // ignore
  }
  await waitForPidExit(pid, 1_000);
}

export function registerWindowPid(windowsDir: string, windowEntryName: string): void {
  fs.mkdirSync(windowsDir, { recursive: true });
  fs.writeFileSync(path.join(windowsDir, windowEntryName), String(process.pid));
}

/**
 * Removes this window's registration entry and returns whether any OTHER live
 * VS Code windows remain registered in `windowsDir`. Also prunes dead PID entries.
 */
export function unregisterWindowPidAndCheckOthers(windowsDir: string, windowEntryName: string): boolean {
  try {
    fs.unlinkSync(path.join(windowsDir, windowEntryName));
  } catch {
    // ignore if already removed
  }
  let entries: string[];
  try {
    entries = fs.readdirSync(windowsDir);
  } catch {
    return false;
  }
  let othersAlive = false;
  for (const name of entries) {
    const match = /^(\d+)(?:-[a-zA-Z0-9_-]+)?$/.exec(name);
    if (!match) {
      continue;
    }
    const pid = Number(match[1]);
    if (isPidAlive(pid)) {
      othersAlive = true;
    } else {
      try {
        fs.unlinkSync(path.join(windowsDir, name));
      } catch {
        // ignore race
      }
    }
  }
  return othersAlive;
}

class StartupExitError extends Error {
  constructor(
    readonly code: number | null,
    readonly signal: NodeJS.Signals | null,
    readonly logTail: string,
  ) {
    super(
      `Antigravity Agent Host exited before READY (code=${code}, signal=${signal}). stderr:\n${logTail}`,
    );
  }
}

export class AntigravityAgentHostManager implements vscode.Disposable {
  private _registration: vscode.Disposable | undefined;
  private _logTailTimer: ReturnType<typeof setInterval> | undefined;
  private _logReadOffset = 0;
  private _logPartialLine = '';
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
  private readonly _windowEntryName = `${process.pid}-${crypto.randomBytes(4).toString('hex')}`;

  constructor(
    private readonly _context: vscode.ExtensionContext,
    private readonly _output: vscode.OutputChannel,
  ) {}

  get status(): AgentHostStatus {
    return this._status;
  }

  get agentHostUserDataDir(): string {
    return this._agentHostUserDataDir;
  }

  get agentHostLogPath(): string {
    return this._agentHostLogPath;
  }

  private get _storageDir(): string {
    return this._context.globalStorageUri.fsPath;
  }

  private get _stateFilePath(): string {
    return path.join(this._storageDir, 'server-state.json');
  }

  private get _lockFilePath(): string {
    return path.join(this._storageDir, 'server-start.lock');
  }

  private get _windowsDir(): string {
    return path.join(this._storageDir, 'windows');
  }

  private get _agentHostUserDataDir(): string {
    return path.join(this._storageDir, 'agent-host-data');
  }

  private get _agentHostLogPath(): string {
    return path.join(this._agentHostUserDataDir, 'logs', 'agent-host.log');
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

  private _getServerEntryMtimeMs(): number | undefined {
    try {
      return Math.floor(fs.statSync(this._serverEntryPoint).mtimeMs);
    } catch {
      return undefined;
    }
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
    this._stopLogTail();
    this._registration?.dispose();
    this._registration = undefined;

    fs.mkdirSync(this._storageDir, { recursive: true });
    registerWindowPid(this._windowsDir, this._windowEntryName);

    const releaseLock = await acquireStartupLock(this._lockFilePath);
    try {
      const pidToKill = this._status.pid ?? this._readPersistedState()?.pid;
      if (pidToKill !== undefined) {
        this._clearPersistedStateIfOwned(pidToKill);
        await terminatePid(pidToKill, 3_000);
      }
    } finally {
      releaseLock();
    }

    this._status = {
      running: false,
      ownedByThisWindow: false,
      pid: undefined,
      address: undefined,
      authority: undefined,
      connectionToken: undefined,
    };
    return this.start();
  }

  private async _tryReuseExistingServer(
    expectedMtimeMs: number | undefined,
    allowReplaceStale: boolean,
  ): Promise<AgentHostStatus | undefined> {
    const existing = this._readPersistedState();
    if (!existing || !isPidAlive(existing.pid)) {
      return undefined;
    }
    const reachable = await canConnectTcp('127.0.0.1', existing.port);
    if (!reachable) {
      return undefined;
    }

    const matchesBuild =
      existing.entryPoint === this._serverEntryPoint &&
      (expectedMtimeMs === undefined || existing.entryMtimeMs === expectedMtimeMs);

    if (!matchesBuild) {
      if (!allowReplaceStale) {
        return undefined;
      }
      this._output.appendLine(
        `[extension] Replacing outdated Antigravity Agent Host (pid=${existing.pid}, port=${existing.port}) with updated extension build.`,
      );
      this._clearPersistedStateIfOwned(existing.pid);
      await terminatePid(existing.pid, 3_000);
      return undefined;
    }

    this._output.appendLine(
      `[extension] Reusing running Antigravity Agent Host (pid=${existing.pid}, port=${existing.port})`,
    );
    this._startLogTail(true);
    return this._registerHost(existing.port, existing.token, existing.pid, false);
  }

  private async _startInternal(): Promise<AgentHostStatus> {
    fs.mkdirSync(this._storageDir, { recursive: true });
    registerWindowPid(this._windowsDir, this._windowEntryName);

    if (!fs.existsSync(this._serverEntryPoint)) {
      throw new Error(`Bundled Antigravity Agent Host server not found at ${this._serverEntryPoint}`);
    }
    const entryMtimeMs = this._getServerEntryMtimeMs();

    // Fast path: if a matching server is already running, reuse without waiting on lock.
    const fastReuse = await this._tryReuseExistingServer(entryMtimeMs, false);
    if (fastReuse) {
      return fastReuse;
    }

    // Serialize startup across simultaneous VS Code windows (e.g. Agents Window + Editor Window).
    const releaseLock = await acquireStartupLock(this._lockFilePath);
    try {
      if (this._disposed) {
        return this._status;
      }

      // Re-check inside lock — another window may have finished launching while we waited,
      // or an outdated extension build's server may need replacement.
      const lockReuse = await this._tryReuseExistingServer(entryMtimeMs, true);
      if (lockReuse) {
        return lockReuse;
      }

      const cfg = vscode.workspace.getConfiguration('antigravityAgent');
      const configuredPort = cfg.get<number>('port', 48732);
      const portBusy = configuredPort > 0 ? await canConnectTcp('127.0.0.1', configuredPort) : false;
      const requestedPort = portBusy ? 0 : configuredPort;
      if (portBusy) {
        this._output.appendLine(
          `[extension] Port ${configuredPort} is already in use by another process; using an ephemeral port.`,
        );
      }

      let launched: { pid: number; port: number; token: string };
      try {
        launched = await this._spawnServer(requestedPort, cfg);
      } catch (err) {
        // Defense in depth: if another process grabbed configuredPort between our TCP probe and bind.
        if (err instanceof StartupExitError && /EADDRINUSE/i.test(err.logTail) && requestedPort !== 0) {
          const raceReuse = await this._tryReuseExistingServer(entryMtimeMs, false);
          if (raceReuse) {
            return raceReuse;
          }
          this._output.appendLine(
            `[extension] Port ${requestedPort} became busy during startup; retrying on an ephemeral port.`,
          );
          launched = await this._spawnServer(0, cfg);
        } else {
          throw err;
        }
      }

      if (this._disposed) {
        await terminatePid(launched.pid, 2_000);
        return this._status;
      }

      this._writePersistedState({
        pid: launched.pid,
        port: launched.port,
        token: launched.token,
        entryPoint: this._serverEntryPoint,
        entryMtimeMs,
      });
      return this._registerHost(launched.port, launched.token, launched.pid, true);
    } finally {
      releaseLock();
    }
  }

  private async _spawnServer(
    requestedPort: number,
    cfg: vscode.WorkspaceConfiguration,
  ): Promise<{ pid: number; port: number; token: string }> {
    const token = crypto.randomBytes(24).toString('hex');
    const userDataDir = this._agentHostUserDataDir;
    const logsDir = path.join(userDataDir, 'logs');
    fs.mkdirSync(logsDir, { recursive: true });

    const logPath = this._agentHostLogPath;
    // Rotate oversized log file on fresh launch (> 2 MB).
    try {
      if (fs.existsSync(logPath) && fs.statSync(logPath).size > 2 * 1024 * 1024) {
        fs.truncateSync(logPath, 0);
      }
    } catch {
      // non-fatal
    }
    const logFd = fs.openSync(logPath, 'a');
    let startOffset = 0;
    try {
      startOffset = fs.fstatSync(logFd).size;
    } catch {
      startOffset = 0;
    }

    const readyFile = path.join(
      this._storageDir,
      `ready-${process.pid}-${crypto.randomBytes(4).toString('hex')}.json`,
    );

    const cliExecutable = cfg.get<string | null>('cliExecutable', null);
    const sandbox = cfg.get<boolean>('sandbox', false);
    const dangerouslySkipPermissions = cfg.get<boolean>('dangerouslySkipPermissions', false);

    const runtimeNodeModulesEnv = resolveVSCodeRuntimeNodeModulesEnv(vscode.env?.appRoot);
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ...runtimeNodeModulesEnv,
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
      '--ready-file',
      readyFile,
      '--client-pids-dir',
      this._windowsDir,
    ];

    this._output.appendLine(`[extension] Launching Antigravity Agent Host (${process.execPath} ${args[0]})`);
    const child = spawn(process.execPath, args, {
      env,
      detached: true,
      stdio: ['ignore', logFd, logFd],
    });
    fs.closeSync(logFd);
    child.unref();

    const childPid = child.pid;
    if (childPid === undefined) {
      throw new Error('Failed to spawn Antigravity Agent Host process (no PID assigned).');
    }

    let exited = false;
    let exitCode: number | null = null;
    let exitSignal: NodeJS.Signals | null = null;
    let spawnError: Error | undefined;

    child.once('error', (err) => {
      spawnError = err;
      exited = true;
    });
    child.once('exit', (code, signal) => {
      exited = true;
      exitCode = code;
      exitSignal = signal;
    });

    const readLaunchLogTail = (): string => {
      try {
        const size = fs.statSync(logPath).size;
        if (size <= startOffset) {
          return '';
        }
        const length = Math.min(size - startOffset, 8192);
        const fd = fs.openSync(logPath, 'r');
        try {
          const buf = Buffer.alloc(length);
          fs.readSync(fd, buf, 0, length, size - length);
          return buf.toString('utf8').slice(-4000);
        } finally {
          fs.closeSync(fd);
        }
      } catch {
        return '';
      }
    };

    const deadline = Date.now() + 20_000;
    try {
      while (Date.now() < deadline) {
        if (spawnError) {
          throw spawnError;
        }
        if (fs.existsSync(readyFile)) {
          try {
            const raw = fs.readFileSync(readyFile, 'utf8');
            const parsed = JSON.parse(raw) as { pid?: number; port?: number };
            if (typeof parsed.port === 'number' && parsed.port > 0) {
              this._logReadOffset = startOffset;
              this._startLogTail(false);
              return { pid: parsed.pid ?? childPid, port: parsed.port, token };
            }
          } catch {
            // Retry on next tick if transient read error
          }
        }
        if (exited || !isPidAlive(childPid)) {
          // Give log file a brief moment to flush before reading stderr tail.
          await delay(30);
          throw new StartupExitError(exitCode, exitSignal, readLaunchLogTail());
        }
        await delay(50);
      }

      // Timed out — always terminate the hung child so no zombie process leaks.
      const tail = readLaunchLogTail();
      await terminatePid(childPid, 1_500);
      throw new Error(`Timed out waiting for Antigravity Agent Host READY signal. stderr:\n${tail}`);
    } finally {
      try {
        fs.unlinkSync(readyFile);
      } catch {
        // ignore
      }
    }
  }

  private _startLogTail(fromEnd: boolean): void {
    this._stopLogTail();
    const logPath = this._agentHostLogPath;
    if (fromEnd) {
      try {
        this._logReadOffset = fs.existsSync(logPath) ? fs.statSync(logPath).size : 0;
      } catch {
        this._logReadOffset = 0;
      }
    }
    this._logPartialLine = '';

    const poll = () => {
      try {
        if (!fs.existsSync(logPath)) {
          return;
        }
        const size = fs.statSync(logPath).size;
        if (size < this._logReadOffset) {
          this._logReadOffset = 0;
        }
        if (size === this._logReadOffset) {
          return;
        }
        const toRead = Math.min(size - this._logReadOffset, 64 * 1024);
        const fd = fs.openSync(logPath, 'r');
        let chunk = '';
        try {
          const buf = Buffer.alloc(toRead);
          const bytesRead = fs.readSync(fd, buf, 0, toRead, this._logReadOffset);
          this._logReadOffset += bytesRead;
          chunk = buf.subarray(0, bytesRead).toString('utf8');
        } finally {
          fs.closeSync(fd);
        }
        if (!chunk) {
          return;
        }
        const combined = this._logPartialLine + chunk;
        const lines = combined.split('\n');
        this._logPartialLine = lines.pop() ?? '';
        for (const line of lines) {
          if (line.trim()) {
            this._output.appendLine(`[agent-host] ${line}`);
          }
        }
      } catch {
        // ignore transient read errors
      }
    };

    poll();
    this._logTailTimer = setInterval(poll, 500);
    this._logTailTimer.unref();
  }

  private _stopLogTail(): void {
    if (this._logTailTimer) {
      clearInterval(this._logTailTimer);
      this._logTailTimer = undefined;
    }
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
        return {
          pid: parsed.pid,
          port: parsed.port,
          token: parsed.token,
          entryPoint: typeof parsed.entryPoint === 'string' ? parsed.entryPoint : undefined,
          entryMtimeMs: typeof parsed.entryMtimeMs === 'number' ? parsed.entryMtimeMs : undefined,
        };
      }
    } catch {
      // ignore missing/corrupt state
    }
    return undefined;
  }

  private _writePersistedState(state: PersistedServerState): void {
    try {
      writeFileAtomic(this._stateFilePath, JSON.stringify(state, null, 2));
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

  dispose(): void {
    if (this._disposed) {
      return;
    }
    this._disposed = true;
    this._stopLogTail();
    this._registration?.dispose();
    this._registration = undefined;

    // Remove this window's PID registration first; only stop the shared Agent Host
    // when no other live VS Code windows remain open.
    const othersAlive = unregisterWindowPidAndCheckOthers(this._windowsDir, this._windowEntryName);
    if (!othersAlive) {
      const state = this._readPersistedState();
      const pidToStop = state?.pid ?? this._status.pid;
      if (pidToStop !== undefined) {
        this._clearPersistedStateIfOwned(pidToStop);
        try {
          process.kill(pidToStop, 'SIGTERM');
        } catch {
          // already exited
        }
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
}

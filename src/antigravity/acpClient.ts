import { spawn, type ChildProcessWithoutNullStreams } from 'child_process';
import { EventEmitter } from 'events';
import type { Readable, Writable } from 'stream';

/**
 * Generic JSON-RPC 2.0 over NDJSON stdio client for `agy acp`.
 * Closely modeled after VS Code's `CodexAppServerClient` (`codexAppServerClient.ts`),
 * adapted to standard JSON-RPC 2.0 (with `"jsonrpc": "2.0"`) for Antigravity ACP.
 */

export class AcpJsonRpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(message);
    this.name = 'AcpJsonRpcError';
  }
}

export interface AcpTransport {
  readonly stdin: Writable;
  readonly stdout: Readable;
  readonly stderr?: Readable;
  kill(signal?: NodeJS.Signals): boolean;
  onExit(listener: (code: number | null, signal: NodeJS.Signals | null) => void): void;
}

export interface AcpServerRequestResult<R = unknown> {
  readonly result?: R;
  readonly error?: { readonly code: number; readonly message: string; readonly data?: unknown };
}

export interface AcpInitializeResult {
  readonly protocolVersion: number;
  readonly agentInfo?: { readonly name: string; readonly version?: string };
  readonly agentCapabilities?: {
    readonly loadSession?: boolean;
    readonly promptCapabilities?: {
      readonly image?: boolean;
      readonly audio?: boolean;
      readonly embeddedContext?: boolean;
    };
    readonly sessionCapabilities?: Record<string, unknown>;
  };
  readonly authMethods?: readonly {
    readonly id: string;
    readonly name: string;
    readonly description?: string;
  }[];
}

export interface AcpModelEntry {
  readonly modelId: string;
  readonly name: string;
  readonly description?: string;
}

export interface AcpModeEntry {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
}

export interface AcpConfigOptionValue {
  readonly value: string;
  readonly name: string;
  readonly description?: string;
}

export interface AcpConfigOption {
  readonly id: string;
  readonly name: string;
  readonly category?: string;
  readonly type: string;
  readonly currentValue: string;
  readonly options?: readonly AcpConfigOptionValue[];
}

export interface AcpSessionNewResult {
  readonly sessionId: string;
  readonly models?: {
    readonly currentModelId?: string;
    readonly availableModels?: readonly AcpModelEntry[];
  };
  readonly modes?: {
    readonly currentModeId?: string;
    readonly availableModes?: readonly AcpModeEntry[];
  };
  readonly configOptions?: readonly AcpConfigOption[];
}

export interface AcpSessionListEntry {
  readonly sessionId: string;
  readonly cwd?: string;
  readonly title?: string;
  readonly updatedAt?: string;
}

export interface AcpSessionListResult {
  readonly sessions?: readonly AcpSessionListEntry[];
  readonly nextCursor?: string;
}

export interface AcpPromptUsage {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly cachedReadTokens?: number;
  readonly cachedWriteTokens?: number;
  readonly thoughtTokens?: number;
  readonly totalTokens?: number;
}

export interface AcpPromptResult {
  readonly stopReason: string;
  readonly usage?: AcpPromptUsage;
}

export type AcpPromptContentBlock =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'image'; readonly data: string; readonly mimeType: string }
  | {
      readonly type: 'resource';
      readonly resource: {
        readonly uri: string;
        readonly mimeType?: string;
        readonly text?: string;
        readonly blob?: string;
      };
    };

export interface AcpPermissionOption {
  readonly optionId: string;
  readonly name: string;
  readonly kind: 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always' | string;
}

export interface AcpRequestPermissionParams {
  readonly sessionId: string;
  readonly toolCall: {
    readonly toolCallId: string;
    readonly title?: string;
    readonly name?: string;
    readonly kind?: string;
    readonly status?: string;
    readonly rawInput?: unknown;
    readonly locations?: readonly { readonly path: string; readonly line?: number }[];
  };
  readonly options: readonly AcpPermissionOption[];
}

export interface AcpSessionUpdateParams {
  readonly sessionId: string;
  readonly update: Record<string, unknown> & { readonly sessionUpdate: string };
}

interface PendingRequest {
  resolve(value: unknown): void;
  reject(error: Error): void;
  method: string;
}

export type AcpNotificationHandler = (params: unknown) => void;
export type AcpRequestHandler = (
  params: unknown,
) => Promise<AcpServerRequestResult> | AcpServerRequestResult;

export function transportFromChildProcess(child: ChildProcessWithoutNullStreams): AcpTransport {
  return {
    stdin: child.stdin,
    stdout: child.stdout,
    stderr: child.stderr,
    kill: (signal) => child.kill(signal),
    onExit: (listener) => {
      child.once('exit', (code, signal) => listener(code, signal));
    },
  };
}

export function spawnAgyAcp(
  executablePath: string,
  args: readonly string[],
  cwd: string,
  env?: NodeJS.ProcessEnv,
): ChildProcessWithoutNullStreams {
  return spawn(executablePath, ['acp', ...args], {
    cwd,
    env: env ?? process.env,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}

export class AntigravityAcpClient extends EventEmitter {
  private _nextId = 1;
  private _buffer = '';
  private _disposed = false;
  private _exited = false;
  private readonly _pending = new Map<number, PendingRequest>();
  private readonly _notificationHandlers = new Map<string, AcpNotificationHandler>();
  private readonly _requestHandlers = new Map<string, AcpRequestHandler>();

  constructor(
    private readonly _transport: AcpTransport,
    private readonly _log: (line: string) => void = () => {},
  ) {
    super();

    this._transport.stdout.setEncoding('utf-8');
    this._transport.stdout.on('data', (chunk: string) => this._onStdoutData(chunk));
    this._transport.stdout.on('error', (err) => this._log(`[acp stdout error] ${err.message}`));
    this._transport.stdin.on('error', (err) => {
      this._log(`[acp stdin error] ${err.message}`);
      this.emit('transportError', err);
    });

    if (this._transport.stderr) {
      this._transport.stderr.setEncoding('utf-8');
      this._transport.stderr.on('data', (chunk: string) => {
        const trimmed = chunk.trim();
        if (trimmed) {
          this._log(`[agy stderr] ${trimmed}`);
        }
      });
    }

    this._transport.onExit((code, signal) => {
      this._exited = true;
      const err = new AcpJsonRpcError(-32000, `Antigravity ACP process exited (code=${code}, signal=${signal})`);
      this._rejectAllPending(err);
      this.emit('exit', { code, signal });
    });
  }

  get isDisposed(): boolean {
    return this._disposed || this._exited;
  }

  onNotification(method: string, handler: AcpNotificationHandler): void {
    this._notificationHandlers.set(method, handler);
  }

  onRequest(method: string, handler: AcpRequestHandler): void {
    this._requestHandlers.set(method, handler);
  }

  request<R = unknown>(method: string, params?: unknown): Promise<R> {
    if (this.isDisposed) {
      return Promise.reject(new AcpJsonRpcError(-32000, `Cannot send ${method}: ACP transport is closed`));
    }
    const id = this._nextId++;
    const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params });

    return new Promise<R>((resolve, reject) => {
      this._pending.set(id, {
        resolve: resolve as (v: unknown) => void,
        reject,
        method,
      });
      this._writeLine(payload, (err) => {
        if (err) {
          this._pending.delete(id);
          reject(new AcpJsonRpcError(-32000, `Failed to write ${method}: ${err.message}`));
        }
      });
    });
  }

  notify(method: string, params?: unknown): void {
    if (this.isDisposed) {
      return;
    }
    const payload = JSON.stringify({ jsonrpc: '2.0', method, params });
    this._writeLine(payload);
  }

  dispose(): void {
    if (this._disposed) {
      return;
    }
    this._disposed = true;
    this._rejectAllPending(new AcpJsonRpcError(-32000, 'Antigravity ACP client disposed'));

    try {
      this._transport.stdin.end();
    } catch {
      // ignore
    }

    if (!this._exited) {
      const killTimer = setTimeout(() => {
        if (!this._exited) {
          try {
            this._transport.kill('SIGKILL');
          } catch {
            // ignore
          }
        }
      }, 2000);
      killTimer.unref?.();
    }
  }

  private _writeLine(line: string, cb?: (err?: Error | null) => void): void {
    try {
      this._transport.stdin.write(line + '\n', cb);
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      cb?.(error);
      this.emit('transportError', error);
    }
  }

  private _onStdoutData(chunk: string): void {
    this._buffer += chunk;
    const lines = this._buffer.split('\n');
    this._buffer = lines.pop() ?? '';

    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) {
        continue;
      }
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(line) as Record<string, unknown>;
      } catch {
        this._log(`[acp parse warning] non-JSON line: ${line.slice(0, 200)}`);
        continue;
      }
      this._dispatchIncoming(msg);
    }
  }

  private _dispatchIncoming(msg: Record<string, unknown>): void {
    const hasId = msg.id !== undefined && msg.id !== null;
    const hasMethod = typeof msg.method === 'string';

    // Response to a client->server request
    if (hasId && !hasMethod) {
      const id = Number(msg.id);
      const pending = this._pending.get(id);
      if (!pending) {
        return;
      }
      this._pending.delete(id);
      if (msg.error && typeof msg.error === 'object') {
        const errObj = msg.error as { code?: number; message?: string; data?: unknown };
        pending.reject(
          new AcpJsonRpcError(
            typeof errObj.code === 'number' ? errObj.code : -32603,
            typeof errObj.message === 'string' ? errObj.message : `ACP error in ${pending.method}`,
            errObj.data,
          ),
        );
      } else {
        pending.resolve(msg.result);
      }
      return;
    }

    // Server->client request (expects a JSON-RPC response)
    if (hasId && hasMethod) {
      const method = msg.method as string;
      const id = msg.id as number | string;
      const handler = this._requestHandlers.get(method);
      if (!handler) {
        this._writeLine(
          JSON.stringify({
            jsonrpc: '2.0',
            id,
            error: { code: -32601, message: `Method not found: ${method}` },
          }),
        );
        return;
      }
      Promise.resolve(handler(msg.params))
        .then((res) => {
          if (res.error) {
            this._writeLine(JSON.stringify({ jsonrpc: '2.0', id, error: res.error }));
          } else {
            this._writeLine(JSON.stringify({ jsonrpc: '2.0', id, result: res.result ?? null }));
          }
        })
        .catch((err) => {
          this._writeLine(
            JSON.stringify({
              jsonrpc: '2.0',
              id,
              error: {
                code: -32603,
                message: err instanceof Error ? err.message : String(err),
              },
            }),
          );
        });
      return;
    }

    // Server->client notification
    if (hasMethod) {
      const method = msg.method as string;
      const handler = this._notificationHandlers.get(method);
      if (handler) {
        try {
          handler(msg.params);
        } catch (err) {
          this._log(`[acp notification error] ${method}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }
  }

  private _rejectAllPending(err: Error): void {
    for (const [, pending] of this._pending) {
      pending.reject(err);
    }
    this._pending.clear();
  }
}

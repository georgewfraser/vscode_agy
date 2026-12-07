import * as crypto from 'crypto';
import * as fs from 'fs/promises';
import * as http from 'http';
import * as path from 'path';
import { pathToFileURL } from 'url';
import { WebSocket, WebSocketServer } from 'ws';
import {
  ANTIGRAVITY_PROVIDER_ID,
  ActionType,
  AhpErrorCode,
  ChatInputResponseKind,
  ChatInteractivity,
  ChatOriginKind,
  JsonRpcErrorCode,
  ROOT_STATE_URI,
  ResponsePartKind,
  SessionLifecycle,
  SessionStatus,
  ToolCallCancellationReason,
  ToolCallConfirmationReason,
  ToolCallContributorKind,
  ToolCallStatus,
  TurnState,
  buildDefaultChatUri,
  negotiateProtocolVersion,
  type ActionEnvelope,
  type ActionOrigin,
  type AhpUri,
  type ChatInputAnswer,
  type ChatInputRequest,
  type ChatState,
  type ChatSummary,
  type ConfirmationOption,
  type InputRequestResponsePart,
  type JsonRpcMessage,
  type JsonRpcRequest,
  type Message,
  type PendingMessage,
  type PendingMessageKind,
  type ProjectInfo,
  type RootState,
  type SessionInputRequest,
  type SessionState,
  type SessionSummary,
  type Snapshot,
  type StateAction,
  type ToolCallContributor,
  type ToolCallResult,
  type ToolCallState,
  type ToolResultContent,
  type UsageInfo,
} from '../protocol/ahpTypes';
import {
  ANTIGRAVITY_AUTO_APPROVE_CONFIG_KEY,
  AntigravityAgent,
  fsPathToUri,
  uriToFsPath,
  type AgentConfigChangedEvent,
  type AgentInputClearedEvent,
  type AgentInputRequestedEvent,
  type AgentPermissionClearedEvent,
  type AgentPermissionNeededEvent,
  type AgentProgressEvent,
} from '../antigravity/antigravityAgent';
import { mapPermissionOptions } from '../antigravity/eventMapper';
import { ClientToolBridge, type BridgedClientToolEntry } from './clientToolBridge';

/**
 * Embedded Agent Host Protocol (AHP) 1.0.0 WebSocket server.
 * Mirrors `WebSocketProtocolServer` + `ProtocolServerHandler` from `microsoft/vscode`.
 */

interface ConnectedClient {
  readonly ws: WebSocket;
  clientId: string;
  initialized: boolean;
  protocolVersion: string;
  readonly subscriptions: Set<AhpUri>;
}

interface StoredSession {
  readonly resource: AhpUri;
  readonly createdAt: string;
  modifiedAt: string;
  readonly state: SessionState;
  readonly chats: Map<AhpUri, ChatState>;
}

interface PendingClientToolExecution {
  readonly toolCallId: string;
  readonly sessionUri: AhpUri;
  readonly chatUri: AhpUri;
  readonly turnId: string;
  readonly clientId: string;
  resolve(result: ToolCallResult): void;
}

export interface AhpServerOptions {
  readonly port: number;
  readonly host?: string;
  readonly connectionToken?: string;
}

const ACTIVITY_MASK =
  SessionStatus.Idle |
  SessionStatus.Error |
  SessionStatus.InProgress |
  SessionStatus.InputNeeded;

function replaceActivity(current: SessionStatus, nextActivity: SessionStatus): SessionStatus {
  const flags = current & ~ACTIVITY_MASK;
  return (flags | nextActivity) as SessionStatus;
}

function setStatusFlag(current: SessionStatus, flag: SessionStatus, enabled: boolean): SessionStatus {
  return (enabled ? current | flag : current & ~flag) as SessionStatus;
}

export class AhpWebSocketServer {
  private _httpServer: http.Server | undefined;
  private _wss: WebSocketServer | undefined;
  private _boundPort: number | undefined;
  private _serverSeq = 0;
  private readonly _connectionToken: string;
  private readonly _clients = new Set<ConnectedClient>();
  private readonly _sessions = new Map<AhpUri, StoredSession>();
  private readonly _chatToSession = new Map<AhpUri, AhpUri>();
  private readonly _clientToolBridge: ClientToolBridge;
  private readonly _pendingClientTools = new Map<string, PendingClientToolExecution>();
  private _disposed = false;

  constructor(
    private readonly _agent: AntigravityAgent,
    private readonly _options: AhpServerOptions,
    private readonly _log: (line: string) => void = () => {},
  ) {
    this._connectionToken =
      _options.connectionToken ?? crypto.randomBytes(24).toString('base64url');
    this._clientToolBridge = new ClientToolBridge(
      (sessionUri, entry, args) => this._executeClientTool(sessionUri, entry, args),
      this._log,
    );
    this._wireAgentEvents();
  }

  get connectionToken(): string {
    return this._connectionToken;
  }

  get boundPort(): number | undefined {
    return this._boundPort;
  }

  get address(): string | undefined {
    if (this._boundPort === undefined) {
      return undefined;
    }
    const host = this._options.host ?? '127.0.0.1';
    return `ws://${host}:${this._boundPort}`;
  }

  get connectedClientCount(): number {
    return this._clients.size;
  }

  async start(): Promise<string> {
    const host = this._options.host ?? '127.0.0.1';
    await this._clientToolBridge.start();

    try {
      await this._listenOn(host, this._options.port);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'EADDRINUSE' && this._options.port !== 0) {
        this._log(`[AhpServer] Port ${this._options.port} in use, falling back to ephemeral port`);
        await this._listenOn(host, 0);
      } else {
        throw err;
      }
    }

    const addr = this.address!;
    this._log(`[AhpServer] Listening on ${addr}`);
    return addr;
  }

  dispose(): void {
    if (this._disposed) {
      return;
    }
    this._disposed = true;
    for (const [, pending] of this._pendingClientTools) {
      pending.resolve({
        success: false,
        pastTenseMessage: 'Server stopped',
        error: { message: 'Antigravity AHP server was disposed.', code: 'disposed' },
      });
    }
    this._pendingClientTools.clear();
    this._clientToolBridge.dispose();
    for (const client of this._clients) {
      try {
        client.ws.close();
      } catch {
        // ignore
      }
    }
    this._clients.clear();
    try {
      this._wss?.close();
    } catch {
      // ignore
    }
    try {
      this._httpServer?.close();
    } catch {
      // ignore
    }
    this._wss = undefined;
    this._httpServer = undefined;
  }

  private _listenOn(host: string, port: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const httpServer = http.createServer((_req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('Antigravity Agent Host Protocol Server');
      });

      const wss = new WebSocketServer({
        server: httpServer,
        verifyClient: (info, cb) => {
          try {
            const url = new URL(info.req.url ?? '', 'http://127.0.0.1');
            const token = url.searchParams.get('tkn');
            if (this._connectionToken && token !== this._connectionToken) {
              this._log('[AhpServer] Rejected WebSocket connection: invalid connection token');
              cb(false, 403, 'Forbidden');
              return;
            }
            cb(true);
          } catch {
            cb(false, 400, 'Bad Request');
          }
        },
      });

      wss.on('connection', (ws) => this._handleConnection(ws));
      wss.on('error', (err) => {
        // httpServer handles bind errors (e.g. EADDRINUSE fallback to ephemeral port);
        // swallow duplicate forwarded errors on wss so Node doesn't crash with uncaught error.
        this._log(`[AhpServer] WebSocketServer error: ${err.message}`);
      });

      const onError = (err: Error) => {
        httpServer.off('listening', onListening);
        try {
          wss.close();
          httpServer.close();
        } catch {
          // ignore
        }
        reject(err);
      };

      const onListening = () => {
        httpServer.off('error', onError);
        const addr = httpServer.address();
        if (addr && typeof addr === 'object') {
          this._boundPort = addr.port;
        }
        this._httpServer = httpServer;
        this._wss = wss;
        resolve();
      };

      httpServer.once('error', onError);
      httpServer.once('listening', onListening);
      httpServer.listen(port, host);
    });
  }

  private _wireAgentEvents(): void {
    this._agent.on('modelsChanged', () => {
      this._broadcastAction(ROOT_STATE_URI, {
        type: ActionType.RootAgentsChanged,
        agents: [this._agent.getAgentInfo()],
      });
    });

    this._agent.on('progress', (event: AgentProgressEvent) => {
      this._handleAgentProgress(event);
    });

    this._agent.on('permissionNeeded', (event: AgentPermissionNeededEvent) => {
      this._handlePermissionNeeded(event);
    });

    this._agent.on('permissionCleared', (event: AgentPermissionClearedEvent) => {
      this._handlePermissionCleared(event);
    });

    this._agent.on('inputRequested', (event: AgentInputRequestedEvent) => {
      this._handleInputRequested(event);
    });

    this._agent.on('inputCleared', (event: AgentInputClearedEvent) => {
      this._handleInputCleared(event);
    });

    this._agent.on('configChanged', (event: AgentConfigChangedEvent) => {
      this._handleAgentConfigChanged(event);
    });
  }

  private _handleConnection(ws: WebSocket): void {
    const client: ConnectedClient = {
      ws,
      clientId: '',
      initialized: false,
      protocolVersion: '1.0.0',
      subscriptions: new Set(),
    };
    this._clients.add(client);
    this._log(`[AhpServer] Client connected (total=${this._clients.size})`);

    ws.on('message', (data) => {
      const text = typeof data === 'string' ? data : data.toString('utf-8');
      let parsed: JsonRpcMessage;
      try {
        parsed = JSON.parse(text) as JsonRpcMessage;
      } catch {
        this._send(ws, {
          jsonrpc: '2.0',
          id: null,
          error: { code: JsonRpcErrorCode.ParseError, message: 'Parse error' },
        });
        return;
      }
      void this._handleMessage(client, parsed);
    });

    ws.on('close', () => {
      this._clients.delete(client);
      if (client.clientId) {
        for (const [, session] of this._sessions) {
          const idx = session.state.activeClients.findIndex((c) => c.clientId === client.clientId);
          if (idx >= 0) {
            session.state.activeClients.splice(idx, 1);
            this._clientToolBridge.updateSessionClients(session.resource, session.state.activeClients);
            this._cancelPendingClientTools(
              (p) => p.sessionUri === session.resource && p.clientId === client.clientId,
              'The VS Code client disconnected before completing the tool call.',
              'disconnected',
            );
            this._broadcastAction(session.resource, {
              type: ActionType.SessionActiveClientRemoved,
              clientId: client.clientId,
            });
          }
        }
      }
      this._log(`[AhpServer] Client disconnected (clientId=${client.clientId || 'uninitialized'}, remaining=${this._clients.size})`);
    });

    ws.on('error', (err) => {
      this._log(`[AhpServer] WebSocket error: ${err.message}`);
    });
  }

  private async _handleMessage(client: ConnectedClient, msg: JsonRpcMessage): Promise<void> {
    if (!('method' in msg) || typeof msg.method !== 'string') {
      return;
    }

    const isRequest = 'id' in msg && msg.id !== undefined && msg.id !== null;
    if (!isRequest) {
      // Client -> Server notification
      this._handleNotification(client, msg.method, msg.params);
      return;
    }

    const req = msg as JsonRpcRequest;
    try {
      const result = await this._handleRequest(client, req.method, req.params);
      this._send(client.ws, {
        jsonrpc: '2.0',
        id: req.id,
        result,
      });
    } catch (err) {
      const rpcErr =
        err instanceof AhpRpcError
          ? { code: err.code, message: err.message, ...(err.data !== undefined ? { data: err.data } : {}) }
          : {
              code: JsonRpcErrorCode.InternalError,
              message: err instanceof Error ? err.message : String(err),
            };
      this._send(client.ws, {
        jsonrpc: '2.0',
        id: req.id,
        error: rpcErr,
      });
    }
  }

  private _handleNotification(client: ConnectedClient, method: string, params: unknown): void {
    const p = (params && typeof params === 'object' ? params : {}) as Record<string, unknown>;
    if (method === 'unsubscribe') {
      if (typeof p.channel === 'string') {
        client.subscriptions.delete(p.channel);
      }
      return;
    }
    if (method === 'dispatchAction') {
      const channel = typeof p.channel === 'string' ? p.channel : '';
      const clientSeq = typeof p.clientSeq === 'number' ? p.clientSeq : 0;
      const action = p.action as StateAction | undefined;
      if (channel && action && typeof action.type === 'string') {
        this._handleDispatchAction(client, channel, clientSeq, action);
      }
    }
  }

  private async _handleRequest(
    client: ConnectedClient,
    method: string,
    params: unknown,
  ): Promise<unknown> {
    const p = (params && typeof params === 'object' ? params : {}) as Record<string, unknown>;

    switch (method) {
      case 'ping':
        return null;

      case 'initialize': {
        const offered = Array.isArray(p.protocolVersions)
          ? (p.protocolVersions as string[])
          : ['1.0.0'];
        const selected = negotiateProtocolVersion(offered);
        if (!selected) {
          throw new AhpRpcError(
            AhpErrorCode.UnsupportedProtocolVersion,
            'Unsupported protocol version',
            { supportedVersions: ['1.0.0', '0.10.0', '0.9.0'] },
          );
        }
        client.clientId = typeof p.clientId === 'string' ? p.clientId : crypto.randomUUID();
        client.protocolVersion = selected;
        client.initialized = true;

        const snapshots: Snapshot[] = [];
        const initialSubs = Array.isArray(p.initialSubscriptions)
          ? (p.initialSubscriptions as string[])
          : [];
        for (const uri of initialSubs) {
          client.subscriptions.add(uri);
          const snap = this._buildSnapshot(uri);
          if (snap) {
            snapshots.push(snap);
          }
        }

        return {
          protocolVersion: selected,
          serverSeq: this._serverSeq,
          serverInfo: {
            name: 'vscode-antigravity-agent',
            title: 'Antigravity Agent Host',
            version: '0.1.0',
          },
          environment: {
            pathStyle: process.platform === 'win32' ? 'windows' : 'posix',
          },
          defaultDirectory: fsPathToUri(this._agent.defaultWorkingDirectory),
          snapshots,
        };
      }

      case 'reconnect': {
        const subs = Array.isArray(p.subscriptions) ? (p.subscriptions as string[]) : [];
        client.subscriptions.clear();
        const snapshots: Snapshot[] = [];
        for (const uri of subs) {
          client.subscriptions.add(uri);
          const snap = this._buildSnapshot(uri);
          if (snap) {
            snapshots.push(snap);
          }
        }
        return {
          type: 'snapshot',
          snapshots,
          serverSeq: this._serverSeq,
        };
      }

      case 'subscribe': {
        const channel = typeof p.channel === 'string' ? p.channel : '';
        if (!channel) {
          throw new AhpRpcError(JsonRpcErrorCode.InvalidParams, 'Missing channel');
        }
        client.subscriptions.add(channel);
        const snapshot = this._buildSnapshot(channel);
        if (!snapshot) {
          throw new AhpRpcError(AhpErrorCode.SessionNotFound, `Unknown channel: ${channel}`);
        }
        // Ordinary delivery (no flowControl)
        return { snapshot };
      }

      case 'listSessions': {
        const items = [...this._sessions.values()]
          .sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt))
          .map((s) => this._toSessionSummary(s));
        return { items };
      }

      case 'resolveSessionConfig': {
        const incoming = p.config && typeof p.config === 'object' ? (p.config as Record<string, unknown>) : undefined;
        return this._agent.resolveSessionConfigValues(incoming);
      }

      case 'sessionConfigCompletions':
      case 'completions':
        return { items: [] };

      case 'authenticate':
        return { authenticated: true };

      case 'createSession': {
        const sessionUri = typeof p.channel === 'string' ? p.channel : '';
        const provider = typeof p.provider === 'string' ? p.provider : ANTIGRAVITY_PROVIDER_ID;
        if (!sessionUri) {
          throw new AhpRpcError(JsonRpcErrorCode.InvalidParams, 'Missing session channel');
        }
        if (provider !== ANTIGRAVITY_PROVIDER_ID) {
          throw new AhpRpcError(AhpErrorCode.ProviderNotFound, `Unknown provider: ${provider}`);
        }
        if (this._sessions.has(sessionUri)) {
          throw new AhpRpcError(AhpErrorCode.SessionAlreadyExists, `Session already exists: ${sessionUri}`);
        }

        const workingDirs = Array.isArray(p.workingDirectories)
          ? (p.workingDirectories as string[])
          : [fsPathToUri(this._agent.defaultWorkingDirectory)];
        const primaryWorkingDir = workingDirs[0] ?? fsPathToUri(this._agent.defaultWorkingDirectory);
        const cwdPath = uriToFsPath(primaryWorkingDir, this._agent.defaultWorkingDirectory);
        const project: ProjectInfo = {
          uri: fsPathToUri(cwdPath),
          displayName: path.basename(cwdPath) || cwdPath,
        };

        const now = new Date().toISOString();
        const defaultChatUri = buildDefaultChatUri(sessionUri);
        const incomingConfig =
          p.config && typeof p.config === 'object' ? (p.config as Record<string, unknown>) : undefined;
        const { schema: configSchema, values: mergedConfigValues } =
          this._agent.resolveSessionConfigValues(incomingConfig);

        const defaultChatState: ChatState = {
          resource: defaultChatUri,
          title: 'New Antigravity Session',
          status: SessionStatus.Idle | SessionStatus.IsRead,
          modifiedAt: now,
          origin: { kind: ChatOriginKind.User },
          movable: false,
          interactivity: ChatInteractivity.Full,
          workingDirectories: workingDirs,
          turns: [],
        };

        const activeClients =
          p.activeClient && typeof p.activeClient === 'object'
            ? [p.activeClient as SessionState['activeClients'][number]]
            : [];

        const sessionState: SessionState = {
          provider: ANTIGRAVITY_PROVIDER_ID,
          title: 'New Antigravity Session',
          status: SessionStatus.Idle | SessionStatus.IsRead,
          project,
          workingDirectories: workingDirs,
          lifecycle: SessionLifecycle.Ready,
          activeClients,
          chats: [this._toChatSummary(defaultChatState)],
          defaultChat: defaultChatUri,
          config: {
            schema: configSchema,
            values: { ...mergedConfigValues },
          },
          inputNeeded: [],
        };

        const stored: StoredSession = {
          resource: sessionUri,
          createdAt: now,
          modifiedAt: now,
          state: sessionState,
          chats: new Map([[defaultChatUri, defaultChatState]]),
        };

        // Register the VS Code client tools MCP bridge for this session before starting ACP
        const mcpSpec = this._clientToolBridge.ensureSession(sessionUri, activeClients);

        // Eagerly create the backing Antigravity ACP session
        try {
          await this._agent.createChatSession({
            sessionUri,
            chatUri: defaultChatUri,
            workingDirectory: primaryWorkingDir,
            config: mergedConfigValues,
            mcpServers: mcpSpec ? [mcpSpec] : [],
          });
        } catch (err) {
          this._clientToolBridge.removeSession(sessionUri);
          throw err;
        }

        this._sessions.set(sessionUri, stored);
        this._chatToSession.set(defaultChatUri, sessionUri);

        this._broadcastNotification(ROOT_STATE_URI, 'root/sessionAdded', {
          channel: ROOT_STATE_URI,
          summary: this._toSessionSummary(stored),
        });
        this._broadcastAction(ROOT_STATE_URI, {
          type: ActionType.RootActiveSessionsChanged,
          activeSessions: this._sessions.size,
        });

        return null;
      }

      case 'disposeSession': {
        const sessionUri = typeof p.channel === 'string' ? p.channel : '';
        const stored = this._sessions.get(sessionUri);
        if (stored) {
          this._cancelPendingClientTools(
            (pending) => pending.sessionUri === sessionUri,
            'Session was disposed.',
            'disposed',
          );
          this._clientToolBridge.removeSession(sessionUri);
          for (const chatUri of stored.chats.keys()) {
            await this._agent.disposeChatSession(chatUri);
            this._chatToSession.delete(chatUri);
          }
          this._sessions.delete(sessionUri);
          this._broadcastNotification(ROOT_STATE_URI, 'root/sessionRemoved', {
            channel: ROOT_STATE_URI,
            session: sessionUri,
          });
          this._broadcastAction(ROOT_STATE_URI, {
            type: ActionType.RootActiveSessionsChanged,
            activeSessions: this._sessions.size,
          });
        }
        return null;
      }

      case 'fetchTurns':
        return {};

      // Local filesystem resource* commands for folder browsing & file previews
      case 'resourceList':
        return this._handleResourceList(p);
      case 'resourceResolve':
        return this._handleResourceResolve(p);
      case 'resourceRead':
        return this._handleResourceRead(p);
      case 'resourceWrite':
        return this._handleResourceWrite(p);
      case 'resourceMkdir':
        return this._handleResourceMkdir(p);
      case 'resourceRequest':
        return {};

      default:
        this._log(`[AhpServer] Unhandled RPC method: ${method}`);
        throw new AhpRpcError(JsonRpcErrorCode.MethodNotFound, `Method not found: ${method}`);
    }
  }

  private _handleDispatchAction(
    client: ConnectedClient,
    channel: AhpUri,
    clientSeq: number,
    action: StateAction,
  ): void {
    const origin: ActionOrigin = { clientId: client.clientId, clientSeq };

    // Handle session-level actions
    const session = this._sessions.get(channel);
    if (session) {
      switch (action.type) {
        case ActionType.SessionActiveClientSet: {
          const ac = action.activeClient as SessionState['activeClients'][number] | undefined;
          if (ac?.clientId) {
            const idx = session.state.activeClients.findIndex((c) => c.clientId === ac.clientId);
            if (idx >= 0) {
              session.state.activeClients[idx] = ac;
            } else {
              session.state.activeClients.push(ac);
            }
            this._clientToolBridge.updateSessionClients(session.resource, session.state.activeClients);
          }
          this._broadcastAction(channel, action, origin);
          return;
        }
        case ActionType.SessionActiveClientRemoved: {
          const cid = action.clientId as string | undefined;
          if (cid) {
            const idx = session.state.activeClients.findIndex((c) => c.clientId === cid);
            if (idx >= 0) {
              session.state.activeClients.splice(idx, 1);
            }
            this._clientToolBridge.updateSessionClients(session.resource, session.state.activeClients);
            this._cancelPendingClientTools(
              (pending) => pending.sessionUri === session.resource && pending.clientId === cid,
              'The VS Code client detached before completing the tool call.',
              'disconnected',
            );
          }
          this._broadcastAction(channel, action, origin);
          return;
        }
        case ActionType.SessionTitleChanged: {
          if (typeof action.title === 'string') {
            session.state.title = action.title;
            const defaultChat = session.state.defaultChat
              ? session.chats.get(session.state.defaultChat)
              : undefined;
            if (defaultChat) {
              defaultChat.title = action.title;
              this._syncChatSummaryInSession(session, defaultChat);
            }
            this._touchSessionSummary(session, { title: action.title });
          }
          this._broadcastAction(channel, action, origin);
          return;
        }
        case ActionType.SessionIsReadChanged: {
          const isRead = Boolean(action.isRead);
          session.state.status = setStatusFlag(session.state.status, SessionStatus.IsRead, isRead);
          this._touchSessionSummary(session, { status: session.state.status });
          this._broadcastAction(channel, action, origin);
          return;
        }
        case ActionType.SessionIsArchivedChanged: {
          const isArchived = Boolean(action.isArchived);
          session.state.status = setStatusFlag(
            session.state.status,
            SessionStatus.IsArchived,
            isArchived,
          );
          this._touchSessionSummary(session, { status: session.state.status });
          this._broadcastAction(channel, action, origin);
          return;
        }
        case ActionType.SessionConfigChanged: {
          const patch = this._extractConfigPatch(action);
          if (patch && session.state.config) {
            const nextValues = patch.replace
              ? { ...patch.entries }
              : { ...session.state.config.values, ...patch.entries };
            session.state.config.values = nextValues;

            if (session.state.defaultChat) {
              const defaultChat = session.chats.get(session.state.defaultChat);
              if (defaultChat?.config) {
                const updatedOwn = { ...defaultChat.config.values };
                for (const key of Object.keys(patch.entries)) {
                  delete updatedOwn[key];
                }
                if (patch.replace) {
                  defaultChat.config = undefined;
                } else if (Object.keys(updatedOwn).length === 0) {
                  defaultChat.config = undefined;
                } else {
                  defaultChat.config = { values: updatedOwn };
                }
              }

              const entriesToApply: Record<string, unknown> = patch.replace
                ? {
                    ...this._agent.resolveSessionConfigValues(nextValues).values,
                    ...patch.entries,
                  }
                : patch.entries;
              this._applyAgentConfigEntries(session.state.defaultChat, entriesToApply);
            }
          }
          this._broadcastAction(channel, action, origin);
          return;
        }
        default:
          this._broadcastAction(channel, action, origin);
          return;
      }
    }

    // Handle chat-level actions
    const ownerSessionUri = this._chatToSession.get(channel);
    const ownerSession = ownerSessionUri ? this._sessions.get(ownerSessionUri) : undefined;
    const chat = ownerSession?.chats.get(channel);
    if (!ownerSession || !chat) {
      this._broadcastAction(channel, action, origin, 'Unknown channel');
      return;
    }

    switch (action.type) {
      case ActionType.ChatTurnStarted: {
        const turnId = typeof action.turnId === 'string' ? action.turnId : crypto.randomUUID();
        const startedAt =
          typeof action.startedAt === 'string' ? action.startedAt : new Date().toISOString();
        const message = action.message as Message;
        const queuedMessageId =
          typeof action.queuedMessageId === 'string' ? action.queuedMessageId : undefined;

        this._startChatTurn(ownerSession, chat, {
          turnId,
          startedAt,
          message,
          queuedMessageId,
          origin,
          action,
        });
        return;
      }

      case ActionType.ChatTurnCancelled: {
        this._broadcastAction(channel, action, origin);
        this._cancelPendingClientTools(
          (pending) => pending.chatUri === channel,
          'The turn was cancelled.',
          'cancelled',
        );
        this._agent.cancelTurn(channel);
        return;
      }

      case ActionType.ChatToolCallConfirmed: {
        const toolCallId = typeof action.toolCallId === 'string' ? action.toolCallId : '';
        const approved = Boolean(action.approved);
        const selectedOptionId =
          typeof action.selectedOptionId === 'string' ? action.selectedOptionId : undefined;

        this._applyChatActionToState(chat, action);
        this._broadcastAction(channel, action, origin);

        const pendingClient = toolCallId ? this._pendingClientTools.get(toolCallId) : undefined;
        if (pendingClient) {
          this._syncClientToolInputNeeded(ownerSession, chat, pendingClient.turnId, toolCallId);
          if (!approved) {
            this._pendingClientTools.delete(toolCallId);
            pendingClient.resolve({
              success: false,
              pastTenseMessage: 'Cancelled',
              error: {
                message: 'The user declined to run this tool.',
                code: 'cancelled',
              },
            });
          }
        } else if (toolCallId) {
          this._agent.respondToPermission(toolCallId, approved, selectedOptionId);
        }
        return;
      }

      case ActionType.ChatToolCallContentChanged: {
        this._applyChatActionToState(chat, action);
        this._broadcastAction(channel, action, origin);
        return;
      }

      case ActionType.ChatToolCallComplete: {
        const toolCallId = typeof action.toolCallId === 'string' ? action.toolCallId : '';
        this._applyChatActionToState(chat, action);
        this._broadcastAction(channel, action, origin);

        const pendingClient = toolCallId ? this._pendingClientTools.get(toolCallId) : undefined;
        if (pendingClient) {
          this._pendingClientTools.delete(toolCallId);
          this._syncClientToolInputNeeded(ownerSession, chat, pendingClient.turnId, toolCallId);
          const result: ToolCallResult = (action.result as ToolCallResult | undefined) ?? {
            success: false,
            pastTenseMessage: 'Tool call returned no result',
            error: { message: 'Missing tool result from VS Code client.' },
          };
          pendingClient.resolve(result);
        }
        return;
      }

      case ActionType.ChatDraftChanged: {
        chat.draft = action.draft as Message | undefined;
        this._broadcastAction(channel, action, origin);
        return;
      }

      case ActionType.ChatPendingMessageSet: {
        const id = typeof action.id === 'string' ? action.id : '';
        const message =
          action.message && typeof action.message === 'object' ? (action.message as Message) : undefined;
        if (!id || !message) {
          this._broadcastAction(channel, action, origin, 'Invalid pending message');
          return;
        }
        const kind: PendingMessageKind = action.kind === 'steering' ? 'steering' : 'queued';
        const prevList = chat.queuedMessages ?? [];
        const existingIdx = prevList.findIndex((m) => m.id === id);
        const wasNew = existingIdx < 0;
        const wasEmpty = prevList.length === 0;
        const entry: PendingMessage = { id, kind, message };
        const nextList = prevList.slice();
        if (wasNew) {
          nextList.push(entry);
        } else {
          nextList[existingIdx] = entry;
        }
        chat.queuedMessages = nextList;
        if (kind === 'steering') {
          chat.steeringMessage = entry;
        } else if (chat.steeringMessage?.id === id) {
          chat.steeringMessage = undefined;
        }
        this._broadcastAction(channel, action, origin);

        const lastTurn = chat.turns.at(-1);
        if (
          !chat.activeTurn &&
          wasNew &&
          (wasEmpty || !lastTurn || lastTurn.state === TurnState.Complete)
        ) {
          this._tryConsumeNextQueuedMessage(ownerSession, chat);
        }
        return;
      }

      case ActionType.ChatPendingMessageRemoved: {
        const id = typeof action.id === 'string' ? action.id : '';
        const kind: PendingMessageKind = action.kind === 'steering' ? 'steering' : 'queued';
        if (id) {
          this._removePendingMessage(chat, id, kind);
        }
        this._broadcastAction(channel, action, origin);
        return;
      }

      case ActionType.ChatQueuedMessagesReordered: {
        const order = Array.isArray(action.order)
          ? action.order.filter((item): item is string => typeof item === 'string')
          : undefined;
        if (order && chat.queuedMessages) {
          const byId = new Map(chat.queuedMessages.map((m) => [m.id, m]));
          const seen = new Set<string>();
          const reordered: PendingMessage[] = [];
          for (const id of order) {
            const entry = byId.get(id);
            if (entry && !seen.has(id)) {
              seen.add(id);
              reordered.push(entry);
            }
          }
          for (const entry of chat.queuedMessages) {
            if (!seen.has(entry.id)) {
              reordered.push(entry);
            }
          }
          chat.queuedMessages = reordered;
        }
        this._broadcastAction(channel, action, origin);
        return;
      }

      case ActionType.ChatIsReadChanged: {
        chat.status = setStatusFlag(chat.status, SessionStatus.IsRead, Boolean(action.isRead));
        ownerSession.state.status = setStatusFlag(
          ownerSession.state.status,
          SessionStatus.IsRead,
          Boolean(action.isRead),
        );
        this._syncChatSummaryInSession(ownerSession, chat);
        this._touchSessionSummary(ownerSession, { status: ownerSession.state.status });
        this._broadcastAction(channel, action, origin);
        return;
      }

      case ActionType.ChatIsArchivedChanged: {
        chat.status = setStatusFlag(
          chat.status,
          SessionStatus.IsArchived,
          Boolean(action.isArchived),
        );
        ownerSession.state.status = setStatusFlag(
          ownerSession.state.status,
          SessionStatus.IsArchived,
          Boolean(action.isArchived),
        );
        this._syncChatSummaryInSession(ownerSession, chat);
        this._touchSessionSummary(ownerSession, { status: ownerSession.state.status });
        this._broadcastAction(channel, action, origin);
        return;
      }

      case ActionType.ChatInputAnswerChanged: {
        this._applyChatActionToState(chat, action);
        this._broadcastAction(channel, action, origin);
        return;
      }

      case ActionType.ChatInputCompleted: {
        const requestId = typeof action.requestId === 'string' ? action.requestId : '';
        const response = (action.response as ChatInputResponseKind | undefined) ?? ChatInputResponseKind.Cancel;

        this._applyChatActionToState(chat, action);
        this._broadcastAction(channel, action, origin);

        if (requestId) {
          const part = chat.activeTurn?.responseParts.find(
            (p): p is InputRequestResponsePart =>
              p.kind === ResponsePartKind.InputRequest && p.request.id === requestId,
          );
          const mergedAnswers = part?.request.answers ?? (action.answers as Record<string, ChatInputAnswer> | undefined);
          this._agent.respondToInputRequest(requestId, response, mergedAnswers);
        }
        return;
      }

      case ActionType.ChatConfigChanged: {
        const patch = this._extractConfigPatch(action);
        if (patch) {
          const prevChatValues = chat.config?.values ?? {};
          const nextChatValues =
            patch.replace || !chat.config
              ? { ...patch.entries }
              : { ...prevChatValues, ...patch.entries };
          chat.config = { values: nextChatValues };

          if (ownerSession.state.config && ownerSession.state.defaultChat === channel) {
            ownerSession.state.config.values = {
              ...ownerSession.state.config.values,
              ...patch.entries,
            };
          }

          const entriesToApply: Record<string, unknown> = { ...patch.entries };
          if (patch.replace) {
            const fallbackValues = this._agent.resolveSessionConfigValues(
              ownerSession.state.config?.values,
            ).values;
            for (const key of Object.keys(prevChatValues)) {
              if (!(key in entriesToApply) && key in fallbackValues) {
                entriesToApply[key] = fallbackValues[key];
              }
            }
          }
          this._applyAgentConfigEntries(channel, entriesToApply);
        }
        this._broadcastAction(channel, action, origin);
        return;
      }

      default:
        this._broadcastAction(channel, action, origin);
        return;
    }
  }

  private _handleAgentProgress(event: AgentProgressEvent): void {
    const session = this._sessions.get(event.sessionUri);
    const chat = session?.chats.get(event.chatUri);
    if (!session || !chat) {
      return;
    }

    for (const action of event.actions) {
      this._applyChatActionToState(chat, action);
      this._broadcastAction(event.chatUri, action);
    }

    const summaryChanges: Partial<SessionSummary> = {};
    let summaryDirty = false;

    if (event.title && event.title !== session.state.title) {
      session.state.title = event.title;
      chat.title = event.title;
      this._broadcastAction(session.resource, {
        type: ActionType.SessionTitleChanged,
        title: event.title,
      });
      summaryChanges.title = event.title;
      summaryDirty = true;
    }

    if (event.activity !== undefined) {
      const nextActivity = event.activity ?? undefined;
      if (chat.activity !== nextActivity) {
        chat.activity = nextActivity;
        session.state.activity = nextActivity;
        this._broadcastAction(event.chatUri, {
          type: ActionType.ChatActivityChanged,
          ...(nextActivity ? { activity: nextActivity } : {}),
        });
        summaryChanges.activity = nextActivity;
        summaryDirty = true;
      }
    }

    // Check if turn finished or errored
    const terminalAction = event.actions.find(
      (a) =>
        a.type === ActionType.ChatTurnComplete ||
        a.type === ActionType.ChatTurnCancelled ||
        a.type === ActionType.ChatError,
    );

    if (terminalAction) {
      this._cancelPendingClientTools(
        (pending) => pending.chatUri === event.chatUri,
        'The turn ended before the tool call completed.',
        'cancelled',
      );
      const nextStatus =
        terminalAction.type === ActionType.ChatError
          ? SessionStatus.Error
          : SessionStatus.Idle;
      chat.status = replaceActivity(chat.status, nextStatus);
      chat.activity = undefined;
      session.state.status = replaceActivity(session.state.status, nextStatus);
      session.state.activity = undefined;
      summaryChanges.status = session.state.status;
      summaryChanges.activity = undefined;
      summaryDirty = true;
    }

    chat.modifiedAt = new Date().toISOString();
    this._syncChatSummaryInSession(session, chat);

    if (summaryDirty) {
      this._touchSessionSummary(session, summaryChanges);
    }

    if (terminalAction?.type === ActionType.ChatTurnCancelled) {
      this._clearSteeringMessages(chat);
    } else if (terminalAction?.type === ActionType.ChatTurnComplete) {
      this._tryConsumeNextQueuedMessage(session, chat);
    }
  }

  private _startChatTurn(
    ownerSession: StoredSession,
    chat: ChatState,
    options: {
      readonly turnId: string;
      readonly startedAt: string;
      readonly message: Message;
      readonly queuedMessageId?: string;
      readonly origin?: ActionOrigin;
      readonly action?: StateAction;
    },
  ): void {
    const { turnId, startedAt, message, queuedMessageId, origin } = options;

    if (queuedMessageId !== undefined) {
      if (chat.steeringMessage?.id === queuedMessageId) {
        chat.steeringMessage = undefined;
      }
      if (chat.queuedMessages) {
        const remaining = chat.queuedMessages.filter((m) => m.id !== queuedMessageId);
        chat.queuedMessages = remaining.length > 0 ? remaining : undefined;
      }
    }

    chat.activeTurn = {
      id: turnId,
      startedAt,
      message,
      responseParts: [],
      usage: undefined,
    };
    if (origin) {
      chat.draft = undefined;
    }
    chat.status = replaceActivity(chat.status, SessionStatus.InProgress);
    chat.activity = 'Thinking…';
    chat.modifiedAt = startedAt;

    // Set initial session title from first prompt if still default
    if (chat.turns.length === 0 && ownerSession.state.title === 'New Antigravity Session') {
      const preview = message.text.trim().replace(/\s+/g, ' ').slice(0, 64);
      if (preview) {
        chat.title = preview;
        ownerSession.state.title = preview;
      }
    }

    ownerSession.state.status = replaceActivity(ownerSession.state.status, SessionStatus.InProgress);
    ownerSession.state.activity = chat.activity;

    const broadcastAction: StateAction = options.action ?? {
      type: ActionType.ChatTurnStarted,
      turnId,
      startedAt,
      message,
      ...(queuedMessageId !== undefined ? { queuedMessageId } : {}),
    };

    // Broadcast turnStarted first so subscribers see activeTurn before session summary updates
    this._broadcastAction(chat.resource, broadcastAction, origin);
    this._syncChatSummaryInSession(ownerSession, chat);
    this._touchSessionSummary(ownerSession, {
      title: ownerSession.state.title,
      status: ownerSession.state.status,
      activity: ownerSession.state.activity,
    });

    // Dispatch prompt to Antigravity ACP agent
    const mcpSpec = this._clientToolBridge.ensureSession(
      ownerSession.resource,
      ownerSession.state.activeClients,
    );
    const effectiveConfig: Record<string, unknown> = {
      ...(ownerSession.state.config?.values ?? {}),
      ...(chat.config?.values ?? {}),
    };
    void this._agent.sendMessage({
      sessionUri: ownerSession.resource,
      chatUri: chat.resource,
      turnId,
      message,
      workingDirectory: ownerSession.state.workingDirectories?.[0],
      config: effectiveConfig,
      mcpServers: mcpSpec ? [mcpSpec] : [],
    });
  }

  private _getSteeringMessages(chat: ChatState): PendingMessage[] {
    const steering = (chat.queuedMessages ?? []).filter((m) => m.kind === 'steering');
    if (
      chat.steeringMessage &&
      !(chat.queuedMessages ?? []).some((m) => m.id === chat.steeringMessage!.id)
    ) {
      return [chat.steeringMessage, ...steering];
    }
    return steering;
  }

  private _removePendingMessage(chat: ChatState, id: string, kind: PendingMessageKind): void {
    if (kind === 'steering' && chat.steeringMessage?.id === id) {
      chat.steeringMessage = undefined;
    }
    const list = chat.queuedMessages ?? [];
    const idx = list.findIndex((m) => m.id === id && (m.kind ?? 'queued') === kind);
    if (idx >= 0) {
      const next = list.slice();
      next.splice(idx, 1);
      chat.queuedMessages = next.length > 0 ? next : undefined;
    }
  }

  private _clearSteeringMessages(chat: ChatState): void {
    const steering = this._getSteeringMessages(chat);
    for (const entry of steering) {
      this._removePendingMessage(chat, entry.id, 'steering');
      this._broadcastAction(chat.resource, {
        type: ActionType.ChatPendingMessageRemoved,
        kind: 'steering',
        id: entry.id,
      });
    }
  }

  private _tryConsumeNextQueuedMessage(session: StoredSession, chat: ChatState): void {
    if (this._disposed || chat.activeTurn) {
      return;
    }
    const lastTurn = chat.turns.at(-1);
    if (
      lastTurn?.state === TurnState.Error &&
      lastTurn.responseParts.some((p) => p.kind === ResponsePartKind.Error && p.resumable)
    ) {
      return;
    }
    const nextPending =
      this._getSteeringMessages(chat)[0] ??
      chat.queuedMessages?.find((m) => m.kind !== 'steering');
    if (!nextPending) {
      return;
    }

    const turnId = crypto.randomUUID();
    const startedAt = new Date().toISOString();
    this._log(
      `[AhpServer] Draining ${nextPending.kind ?? 'queued'} message ${nextPending.id} into turn ${turnId} on ${chat.resource}`,
    );
    this._startChatTurn(session, chat, {
      turnId,
      startedAt,
      message: nextPending.message,
      queuedMessageId: nextPending.id,
    });
  }

  private _handlePermissionNeeded(event: AgentPermissionNeededEvent): void {
    const session = this._sessions.get(event.sessionUri);
    const chat = session?.chats.get(event.chatUri);
    if (!session || !chat) {
      return;
    }

    chat.status = replaceActivity(chat.status, SessionStatus.InputNeeded);
    session.state.status = replaceActivity(session.state.status, SessionStatus.InputNeeded);

    const part = chat.activeTurn?.responseParts.find(
      (p) => p.kind === ResponsePartKind.ToolCall && p.toolCall.toolCallId === event.toolCallId,
    );
    const toolCall: ToolCallState =
      part && part.kind === ResponsePartKind.ToolCall
        ? part.toolCall
        : {
            toolCallId: event.toolCallId,
            toolName: event.params.toolCall.name ?? 'tool',
            displayName: event.params.toolCall.title ?? event.params.toolCall.name ?? 'Tool',
            status: ToolCallStatus.PendingConfirmation,
            invocationMessage: event.params.toolCall.title ?? 'Tool permission requested',
            options: mapPermissionOptions(event.params.options),
          };

    const inputRequest = {
      id: `perm:${event.toolCallId}`,
      kind: 'toolConfirmation' as const,
      chat: event.chatUri,
      turnId: event.turnId,
      toolCall,
    };

    session.state.inputNeeded = [
      ...(session.state.inputNeeded ?? []).filter((r) => r.id !== inputRequest.id),
      inputRequest,
    ];

    this._broadcastAction(session.resource, {
      type: ActionType.SessionInputNeededSet,
      request: inputRequest,
    });
    this._syncChatSummaryInSession(session, chat);
    this._touchSessionSummary(session, { status: session.state.status });
  }

  private _handleInputRequested(event: AgentInputRequestedEvent): void {
    const session = this._sessions.get(event.sessionUri);
    const chat = session?.chats.get(event.chatUri);
    if (!session || !chat) {
      return;
    }

    chat.status = replaceActivity(chat.status, SessionStatus.InputNeeded);
    session.state.status = replaceActivity(session.state.status, SessionStatus.InputNeeded);

    const inputRequest = {
      id: `input:${event.request.id}`,
      kind: 'chatInput' as const,
      chat: event.chatUri,
      request: event.request,
    };

    session.state.inputNeeded = [
      ...(session.state.inputNeeded ?? []).filter((r) => r.id !== inputRequest.id),
      inputRequest,
    ];

    this._broadcastAction(session.resource, {
      type: ActionType.SessionInputNeededSet,
      request: inputRequest,
    });
    this._syncChatSummaryInSession(session, chat);
    this._touchSessionSummary(session, { status: session.state.status });
  }

  private _handleInputCleared(event: AgentInputClearedEvent): void {
    const session = this._sessions.get(event.sessionUri);
    if (!session) {
      return;
    }
    const id = `input:${event.requestId}`;
    session.state.inputNeeded = (session.state.inputNeeded ?? []).filter((r) => r.id !== id);
    this._broadcastAction(session.resource, {
      type: ActionType.SessionInputNeededRemoved,
      id,
    });

    if (!(session.state.inputNeeded ?? []).some((r) => r.kind !== 'toolClientExecution')) {
      const defaultChat = session.state.defaultChat
        ? session.chats.get(session.state.defaultChat)
        : undefined;
      if (defaultChat?.activeTurn) {
        defaultChat.status = replaceActivity(defaultChat.status, SessionStatus.InProgress);
        session.state.status = replaceActivity(session.state.status, SessionStatus.InProgress);
        this._syncChatSummaryInSession(session, defaultChat);
        this._touchSessionSummary(session, { status: session.state.status });
      }
    }
  }

  private _extractConfigPatch(
    action: StateAction,
  ): { entries: Record<string, unknown>; replace: boolean } | undefined {
    if (action.config && typeof action.config === 'object' && !Array.isArray(action.config)) {
      return {
        entries: action.config as Record<string, unknown>,
        replace: Boolean(action.replace),
      };
    }
    if (typeof action.key === 'string') {
      return {
        entries: { [action.key]: action.value },
        replace: false,
      };
    }
    return undefined;
  }

  private _applyAgentConfigEntries(chatUri: AhpUri, entries: Record<string, unknown>): void {
    if (Object.keys(entries).length === 0) {
      return;
    }
    void this._agent.setSessionConfigs(chatUri, entries).catch((err) => {
      this._log(
        `[AhpServer] Failed to apply session config (${Object.keys(entries).join(', ')}): ${err instanceof Error ? err.message : String(err)}`,
      );
    });
  }

  private _handleAgentConfigChanged(event: AgentConfigChangedEvent): void {
    const session = this._sessions.get(event.sessionUri);
    const chat = session?.chats.get(event.chatUri);
    if (!session || !chat) {
      return;
    }
    if (session.state.config) {
      session.state.config.values[event.key] = event.value;
    }
    this._broadcastAction(session.resource, {
      type: ActionType.SessionConfigChanged,
      config: { [event.key]: event.value },
    });
    if (chat.config) {
      chat.config.values[event.key] = event.value;
      this._broadcastAction(event.chatUri, {
        type: ActionType.ChatConfigChanged,
        config: { [event.key]: event.value },
      });
    }
  }

  private _handlePermissionCleared(event: AgentPermissionClearedEvent): void {
    const session = this._sessions.get(event.sessionUri);
    if (!session) {
      return;
    }
    const id = `perm:${event.toolCallId}`;
    session.state.inputNeeded = (session.state.inputNeeded ?? []).filter((r) => r.id !== id);
    this._broadcastAction(session.resource, {
      type: ActionType.SessionInputNeededRemoved,
      id,
    });

    if (!(session.state.inputNeeded ?? []).some((r) => r.kind !== 'toolClientExecution')) {
      const defaultChat = session.state.defaultChat
        ? session.chats.get(session.state.defaultChat)
        : undefined;
      if (defaultChat?.activeTurn) {
        defaultChat.status = replaceActivity(defaultChat.status, SessionStatus.InProgress);
        session.state.status = replaceActivity(session.state.status, SessionStatus.InProgress);
        this._syncChatSummaryInSession(session, defaultChat);
        this._touchSessionSummary(session, { status: session.state.status });
      }
    }
  }

  private async _executeClientTool(
    sessionUri: AhpUri,
    entry: BridgedClientToolEntry,
    args: Record<string, unknown>,
  ): Promise<ToolCallResult> {
    const session = this._sessions.get(sessionUri);
    if (!session) {
      return {
        success: false,
        pastTenseMessage: `Couldn't run ${entry.toolName}`,
        error: { message: 'Session is no longer active.', code: 'sessionNotFound' },
      };
    }

    const defaultChat = session.state.defaultChat
      ? session.chats.get(session.state.defaultChat)
      : undefined;
    const chat =
      (defaultChat?.activeTurn ? defaultChat : undefined) ??
      [...session.chats.values()].find((c) => Boolean(c.activeTurn));
    if (!chat || !chat.activeTurn) {
      return {
        success: false,
        pastTenseMessage: `Couldn't run ${entry.toolName}`,
        error: { message: 'No active turn is running for this session.', code: 'noActiveTurn' },
      };
    }

    const ownerClient =
      session.state.activeClients.find((c) => c.clientId === entry.clientId) ??
      session.state.activeClients.find((c) => c.tools?.some((t) => t.name === entry.toolName));
    if (!ownerClient) {
      return {
        success: false,
        pastTenseMessage: `Couldn't run ${entry.toolName}`,
        error: { message: 'No connected VS Code client provides this tool.', code: 'clientUnavailable' },
      };
    }

    const turnId = chat.activeTurn.id;
    const toolCallId = `client-tool-${crypto.randomUUID()}`;
    const displayName =
      typeof entry.definition.title === 'string' && entry.definition.title.trim().length > 0
        ? entry.definition.title.trim()
        : entry.toolName;
    const toolInputJson = JSON.stringify(args ?? {});
    const contributor: ToolCallContributor = {
      kind: ToolCallContributorKind.Client,
      clientId: ownerClient.clientId,
    };

    const autoApprove =
      (chat.config?.values?.[ANTIGRAVITY_AUTO_APPROVE_CONFIG_KEY] ??
        session.state.config?.values?.[ANTIGRAVITY_AUTO_APPROVE_CONFIG_KEY]) === 'autoApprove';

    this._log(
      `[AhpServer] Executing VS Code client tool "${entry.toolName}" (callId=${toolCallId}, clientId=${ownerClient.clientId}, autoApprove=${autoApprove})`,
    );

    const actions: StateAction[] = [
      {
        type: ActionType.ChatToolCallStart,
        turnId,
        toolCallId,
        toolName: entry.toolName,
        displayName,
        contributor,
      },
      {
        type: ActionType.ChatToolCallDelta,
        turnId,
        toolCallId,
        content: toolInputJson,
      },
      {
        type: ActionType.ChatToolCallReady,
        turnId,
        toolCallId,
        contributor,
        invocationMessage: `Running ${displayName}`,
        toolInput: toolInputJson,
        ...(autoApprove ? { confirmed: ToolCallConfirmationReason.Setting } : {}),
      },
    ];

    for (const action of actions) {
      this._applyChatActionToState(chat, action);
      this._broadcastAction(chat.resource, action);
    }

    this._syncClientToolInputNeeded(session, chat, turnId, toolCallId);

    return new Promise<ToolCallResult>((resolve) => {
      this._pendingClientTools.set(toolCallId, {
        toolCallId,
        sessionUri,
        chatUri: chat.resource,
        turnId,
        clientId: ownerClient.clientId,
        resolve,
      });
    });
  }

  private _syncClientToolInputNeeded(
    session: StoredSession,
    chat: ChatState,
    turnId: string,
    toolCallId: string,
  ): void {
    const confirmationId = `toolConfirmation:${chat.resource}:${turnId}:${toolCallId}`;
    const clientExecutionId = `toolClientExecution:${chat.resource}:${turnId}:${toolCallId}`;

    const turn =
      chat.activeTurn?.id === turnId
        ? chat.activeTurn
        : chat.turns.find((t) => t.id === turnId);
    const part = turn?.responseParts.find(
      (p) => p.kind === ResponsePartKind.ToolCall && p.toolCall.toolCallId === toolCallId,
    );
    const toolCall = part && part.kind === ResponsePartKind.ToolCall ? part.toolCall : undefined;

    if (toolCall && toolCall.status === ToolCallStatus.PendingConfirmation) {
      this._setSessionInputNeeded(session, {
        id: confirmationId,
        kind: 'toolConfirmation',
        chat: chat.resource,
        turnId,
        toolCall: structuredClone(toolCall),
      });
    } else {
      this._removeSessionInputNeeded(session, confirmationId);
    }

    if (
      toolCall &&
      toolCall.status === ToolCallStatus.Running &&
      toolCall.contributor?.kind === ToolCallContributorKind.Client
    ) {
      this._setSessionInputNeeded(session, {
        id: clientExecutionId,
        kind: 'toolClientExecution',
        chat: chat.resource,
        turnId,
        clientId: toolCall.contributor.clientId,
        toolCall: structuredClone(toolCall),
      });
    } else {
      this._removeSessionInputNeeded(session, clientExecutionId);
    }

    if (chat.activeTurn) {
      const hasBlockingInput = (session.state.inputNeeded ?? []).some(
        (r) => r.kind !== 'toolClientExecution',
      );
      const nextActivity = hasBlockingInput ? SessionStatus.InputNeeded : SessionStatus.InProgress;
      if ((chat.status & ACTIVITY_MASK) !== nextActivity) {
        chat.status = replaceActivity(chat.status, nextActivity);
        session.state.status = replaceActivity(session.state.status, nextActivity);
        this._syncChatSummaryInSession(session, chat);
        this._touchSessionSummary(session, { status: session.state.status });
      }
    }
  }

  private _setSessionInputNeeded(session: StoredSession, request: SessionInputRequest): void {
    const list = session.state.inputNeeded ?? [];
    const existing = list.find((r) => r.id === request.id);
    if (existing && JSON.stringify(existing) === JSON.stringify(request)) {
      return;
    }
    session.state.inputNeeded = [...list.filter((r) => r.id !== request.id), request];
    this._broadcastAction(session.resource, {
      type: ActionType.SessionInputNeededSet,
      request,
    });
  }

  private _removeSessionInputNeeded(session: StoredSession, id: string): void {
    const list = session.state.inputNeeded ?? [];
    if (!list.some((r) => r.id === id)) {
      return;
    }
    session.state.inputNeeded = list.filter((r) => r.id !== id);
    this._broadcastAction(session.resource, {
      type: ActionType.SessionInputNeededRemoved,
      id,
    });
  }

  private _cancelPendingClientTools(
    predicate: (pending: PendingClientToolExecution) => boolean,
    reasonMessage: string,
    code: string,
  ): void {
    for (const [toolCallId, pending] of [...this._pendingClientTools.entries()]) {
      if (!predicate(pending)) {
        continue;
      }
      this._pendingClientTools.delete(toolCallId);
      const session = this._sessions.get(pending.sessionUri);
      if (session) {
        this._removeSessionInputNeeded(
          session,
          `toolConfirmation:${pending.chatUri}:${pending.turnId}:${toolCallId}`,
        );
        this._removeSessionInputNeeded(
          session,
          `toolClientExecution:${pending.chatUri}:${pending.turnId}:${toolCallId}`,
        );
      }
      pending.resolve({
        success: false,
        pastTenseMessage: reasonMessage,
        error: { message: reasonMessage, code },
      });
    }
  }

  private _applyChatActionToState(chat: ChatState, action: StateAction): void {
    const active = chat.activeTurn;
    if (!active) {
      return;
    }

    switch (action.type) {
      case ActionType.ChatResponsePart: {
        if (action.part && typeof action.part === 'object') {
          active.responseParts.push(action.part as ChatState['turns'][number]['responseParts'][number]);
        }
        break;
      }

      case ActionType.ChatDelta: {
        const partId = action.partId as string;
        const content = (action.content as string) ?? '';
        const part = active.responseParts.find(
          (p) => p.kind === ResponsePartKind.Markdown && p.id === partId,
        );
        if (part && part.kind === ResponsePartKind.Markdown) {
          part.content += content;
        }
        break;
      }

      case ActionType.ChatReasoning: {
        const partId = action.partId as string;
        const content = (action.content as string) ?? '';
        const part = active.responseParts.find(
          (p) => p.kind === ResponsePartKind.Reasoning && p.id === partId,
        );
        if (part && part.kind === ResponsePartKind.Reasoning) {
          part.content += content;
          if (typeof action.duration === 'number') {
            part.duration = action.duration;
          }
        }
        break;
      }

      case ActionType.ChatToolCallStart: {
        const toolCall: ToolCallState = {
          toolCallId: action.toolCallId as string,
          toolName: action.toolName as string,
          displayName: action.displayName as string,
          ...(typeof action.intention === 'string' ? { intention: action.intention } : {}),
          ...(action.contributor && typeof action.contributor === 'object'
            ? { contributor: action.contributor as ToolCallContributor }
            : {}),
          status: ToolCallStatus.Streaming,
        };
        active.responseParts.push({ kind: ResponsePartKind.ToolCall, toolCall });
        break;
      }

      case ActionType.ChatToolCallDelta: {
        const part = active.responseParts.find(
          (p) => p.kind === ResponsePartKind.ToolCall && p.toolCall.toolCallId === action.toolCallId,
        );
        if (part && part.kind === ResponsePartKind.ToolCall && part.toolCall.status === ToolCallStatus.Streaming) {
          part.toolCall = {
            ...part.toolCall,
            ...(typeof action.content === 'string'
              ? { partialInput: (part.toolCall.partialInput ?? '') + action.content }
              : {}),
            ...(action.invocationMessage !== undefined
              ? { invocationMessage: action.invocationMessage as string }
              : {}),
          };
        }
        break;
      }

      case ActionType.ChatToolCallReady: {
        const part = active.responseParts.find(
          (p) => p.kind === ResponsePartKind.ToolCall && p.toolCall.toolCallId === action.toolCallId,
        );
        if (part && part.kind === ResponsePartKind.ToolCall) {
          const confirmed = action.confirmed as ToolCallConfirmationReason | undefined;
          part.toolCall = {
            ...part.toolCall,
            ...(part.toolCall.contributor
              ? {}
              : action.contributor && typeof action.contributor === 'object'
                ? { contributor: action.contributor as ToolCallContributor }
                : {}),
            status: confirmed ? ToolCallStatus.Running : ToolCallStatus.PendingConfirmation,
            invocationMessage: action.invocationMessage as string,
            ...(action.intention !== undefined ? { intention: action.intention as string } : {}),
            ...(action.toolInput !== undefined ? { toolInput: action.toolInput as string } : {}),
            ...(action.confirmationTitle !== undefined
              ? { confirmationTitle: action.confirmationTitle as string }
              : {}),
            ...(Array.isArray(action.options) ? { options: action.options as ConfirmationOption[] } : {}),
            ...(confirmed ? { confirmed } : {}),
          };
        }
        break;
      }

      case ActionType.ChatInputRequested: {
        const req = action.request as ChatInputRequest | undefined;
        if (!req?.id) {
          break;
        }
        const existingIdx = active.responseParts.findIndex(
          (p) => p.kind === ResponsePartKind.InputRequest && p.request.id === req.id && p.response === undefined,
        );
        const part: InputRequestResponsePart = {
          kind: ResponsePartKind.InputRequest,
          request: req,
        };
        if (existingIdx >= 0) {
          active.responseParts[existingIdx] = part;
        } else {
          active.responseParts.push(part);
        }
        break;
      }

      case ActionType.ChatInputAnswerChanged: {
        const requestId = typeof action.requestId === 'string' ? action.requestId : undefined;
        const questionId = typeof action.questionId === 'string' ? action.questionId : undefined;
        if (!requestId || !questionId) {
          break;
        }
        const part = active.responseParts.find(
          (p): p is InputRequestResponsePart =>
            p.kind === ResponsePartKind.InputRequest && p.request.id === requestId && p.response === undefined,
        );
        if (!part) {
          break;
        }
        const answers = { ...(part.request.answers ?? {}) };
        if (action.answer === undefined) {
          delete answers[questionId];
        } else {
          answers[questionId] = action.answer as ChatInputAnswer;
        }
        part.request = {
          ...part.request,
          answers: Object.keys(answers).length > 0 ? answers : undefined,
        };
        break;
      }

      case ActionType.ChatInputCompleted: {
        const requestId = typeof action.requestId === 'string' ? action.requestId : undefined;
        if (!requestId) {
          break;
        }
        const part = active.responseParts.find(
          (p): p is InputRequestResponsePart =>
            p.kind === ResponsePartKind.InputRequest && p.request.id === requestId && p.response === undefined,
        );
        if (!part) {
          break;
        }
        const mergedAnswers = {
          ...(part.request.answers ?? {}),
          ...((action.answers as Record<string, ChatInputAnswer> | undefined) ?? {}),
        };
        part.request = {
          ...part.request,
          answers: Object.keys(mergedAnswers).length > 0 ? mergedAnswers : undefined,
        };
        part.response = (action.response as ChatInputResponseKind | undefined) ?? ChatInputResponseKind.Cancel;
        break;
      }

      case ActionType.ChatToolCallConfirmed: {
        const part = active.responseParts.find(
          (p) => p.kind === ResponsePartKind.ToolCall && p.toolCall.toolCallId === action.toolCallId,
        );
        if (part && part.kind === ResponsePartKind.ToolCall) {
          if (action.approved) {
            part.toolCall = {
              ...part.toolCall,
              status: ToolCallStatus.Running,
              confirmed:
                (action.confirmed as ToolCallConfirmationReason | undefined) ??
                ToolCallConfirmationReason.UserAction,
            };
          } else {
            part.toolCall = {
              ...part.toolCall,
              status: ToolCallStatus.Cancelled,
              reason:
                (action.reason as ToolCallCancellationReason | undefined) ??
                ToolCallCancellationReason.Denied,
            };
          }
        }
        break;
      }

      case ActionType.ChatToolCallContentChanged: {
        const part = active.responseParts.find(
          (p) => p.kind === ResponsePartKind.ToolCall && p.toolCall.toolCallId === action.toolCallId,
        );
        if (part && part.kind === ResponsePartKind.ToolCall && Array.isArray(action.content)) {
          part.toolCall.content = action.content as ToolResultContent[];
        }
        break;
      }

      case ActionType.ChatToolCallComplete: {
        const part = active.responseParts.find(
          (p) => p.kind === ResponsePartKind.ToolCall && p.toolCall.toolCallId === action.toolCallId,
        );
        const result = action.result as ToolCallResult | undefined;
        if (part && part.kind === ResponsePartKind.ToolCall && result) {
          part.toolCall = {
            ...part.toolCall,
            status: ToolCallStatus.Completed,
            confirmed: part.toolCall.confirmed ?? ToolCallConfirmationReason.NotNeeded,
            success: result.success,
            pastTenseMessage: result.pastTenseMessage,
            ...(result.content ? { content: result.content } : {}),
            ...(result.error ? { error: result.error } : {}),
          };
        }
        break;
      }

      case ActionType.ChatUsage: {
        if (action.usage && typeof action.usage === 'object') {
          active.usage = { ...(active.usage ?? {}), ...(action.usage as UsageInfo) };
        }
        break;
      }

      case ActionType.ChatTurnComplete:
      case ActionType.ChatTurnCancelled:
      case ActionType.ChatError: {
        if (action.type === ActionType.ChatError && action.part && typeof action.part === 'object') {
          active.responseParts.push(action.part as ChatState['turns'][number]['responseParts'][number]);
        }
        const state =
          action.type === ActionType.ChatTurnComplete
            ? TurnState.Complete
            : action.type === ActionType.ChatTurnCancelled
              ? TurnState.Cancelled
              : TurnState.Error;
        chat.turns.push({
          id: active.id,
          startedAt: active.startedAt,
          duration: typeof action.duration === 'number' ? action.duration : undefined,
          message: active.message,
          responseParts: active.responseParts,
          usage: active.usage,
          state,
        });
        chat.activeTurn = undefined;
        break;
      }

      default:
        break;
    }
  }

  private _buildSnapshot(resource: AhpUri): Snapshot | undefined {
    if (resource === ROOT_STATE_URI) {
      const rootState: RootState = {
        agents: [this._agent.getAgentInfo()],
        activeSessions: this._sessions.size,
      };
      return { resource, state: rootState, fromSeq: this._serverSeq };
    }

    const session = this._sessions.get(resource);
    if (session) {
      return {
        resource,
        state: structuredClone(session.state),
        fromSeq: this._serverSeq,
      };
    }

    const ownerUri = this._chatToSession.get(resource);
    const chat = ownerUri ? this._sessions.get(ownerUri)?.chats.get(resource) : undefined;
    if (chat) {
      return {
        resource,
        state: structuredClone(chat),
        fromSeq: this._serverSeq,
      };
    }

    return undefined;
  }

  private _toChatSummary(chat: ChatState): ChatSummary {
    return {
      resource: chat.resource,
      title: chat.title,
      status: chat.status,
      ...(chat.activity ? { activity: chat.activity } : {}),
      modifiedAt: chat.modifiedAt,
      ...(chat.origin ? { origin: chat.origin } : {}),
      movable: chat.movable,
      interactivity: chat.interactivity,
      ...(chat.workingDirectories ? { workingDirectories: chat.workingDirectories } : {}),
    };
  }

  private _toSessionSummary(session: StoredSession): SessionSummary {
    return {
      resource: session.resource,
      provider: session.state.provider,
      title: session.state.title,
      status: session.state.status,
      ...(session.state.activity ? { activity: session.state.activity } : {}),
      ...(session.state.project ? { project: session.state.project } : {}),
      ...(session.state.workingDirectories
        ? { workingDirectories: session.state.workingDirectories }
        : {}),
      createdAt: session.createdAt,
      modifiedAt: session.modifiedAt,
      defaultChat: session.state.defaultChat,
      chats: session.state.chats.map((c) => ({
        resource: c.resource,
        title: c.title,
        origin: c.origin,
        interactivity: c.interactivity,
        status: c.status,
      })),
    };
  }

  private _syncChatSummaryInSession(session: StoredSession, chat: ChatState): void {
    const summary = this._toChatSummary(chat);
    const idx = session.state.chats.findIndex((c) => c.resource === chat.resource);
    if (idx >= 0) {
      session.state.chats[idx] = summary;
    } else {
      session.state.chats.push(summary);
    }
    this._broadcastAction(session.resource, {
      type: ActionType.SessionChatUpdated,
      chat: summary,
    });
  }

  private _touchSessionSummary(session: StoredSession, changes: Partial<SessionSummary>): void {
    session.modifiedAt = new Date().toISOString();
    this._broadcastNotification(ROOT_STATE_URI, 'root/sessionSummaryChanged', {
      channel: ROOT_STATE_URI,
      session: session.resource,
      changes: {
        ...changes,
        modifiedAt: session.modifiedAt,
        chats: session.state.chats.map((c) => ({
          resource: c.resource,
          title: c.title,
          origin: c.origin,
          interactivity: c.interactivity,
          status: c.status,
        })),
      },
    });
  }

  private _broadcastAction(
    channel: AhpUri,
    action: StateAction,
    origin?: ActionOrigin,
    rejectionReason?: string,
  ): void {
    this._serverSeq += 1;
    const envelope: ActionEnvelope = {
      channel,
      action,
      serverSeq: this._serverSeq,
      origin,
      ...(rejectionReason ? { rejectionReason } : {}),
    };
    this._broadcastNotification(channel, 'action', envelope);
  }

  private _broadcastNotification(channel: AhpUri, method: string, params: unknown): void {
    const payload = JSON.stringify({ jsonrpc: '2.0', method, params });
    for (const client of this._clients) {
      if (client.initialized && client.subscriptions.has(channel) && client.ws.readyState === WebSocket.OPEN) {
        client.ws.send(payload);
      }
    }
  }

  private _send(ws: WebSocket, msg: JsonRpcMessage): void {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(msg));
    }
  }

  // ---- Local filesystem resource* handlers --------------------------------

  private async _handleResourceList(p: Record<string, unknown>): Promise<{ entries: { name: string; type: 'file' | 'directory' }[] }> {
    const uri = typeof p.uri === 'string' ? p.uri : '';
    const fsPath = uriToFsPath(uri, '');
    if (!fsPath) {
      throw new AhpRpcError(AhpErrorCode.NotFound, `Invalid URI: ${uri}`);
    }
    try {
      const dirents = await fs.readdir(fsPath, { withFileTypes: true });
      const entries = dirents.map((d) => ({
        name: d.name,
        type: (d.isDirectory() ? 'directory' : 'file') as 'file' | 'directory',
      }));
      return { entries };
    } catch (err) {
      throw mapFsError(err, uri);
    }
  }

  private async _handleResourceResolve(p: Record<string, unknown>): Promise<Record<string, unknown>> {
    const uri = typeof p.uri === 'string' ? p.uri : '';
    const followSymlinks = p.followSymlinks !== false;
    const fsPath = uriToFsPath(uri, '');
    if (!fsPath) {
      throw new AhpRpcError(AhpErrorCode.NotFound, `Invalid URI: ${uri}`);
    }
    try {
      const st = followSymlinks ? await fs.stat(fsPath) : await fs.lstat(fsPath);
      const resolvedPath = followSymlinks ? await fs.realpath(fsPath).catch(() => fsPath) : fsPath;
      const type = st.isDirectory() ? 'directory' : st.isSymbolicLink() ? 'symlink' : 'file';
      return {
        uri: pathToFileURL(resolvedPath).toString(),
        type,
        size: st.size,
        mtime: st.mtime.toISOString(),
        ctime: st.ctime.toISOString(),
      };
    } catch (err) {
      throw mapFsError(err, uri);
    }
  }

  private async _handleResourceRead(p: Record<string, unknown>): Promise<Record<string, unknown>> {
    const uri = typeof p.uri === 'string' ? p.uri : '';
    const encoding = p.encoding === 'utf-8' ? 'utf-8' : 'base64';
    const fsPath = uriToFsPath(uri, '');
    if (!fsPath) {
      throw new AhpRpcError(AhpErrorCode.NotFound, `Invalid URI: ${uri}`);
    }
    try {
      const buf = await fs.readFile(fsPath);
      return {
        data: encoding === 'utf-8' ? buf.toString('utf-8') : buf.toString('base64'),
        encoding,
      };
    } catch (err) {
      throw mapFsError(err, uri);
    }
  }

  private async _handleResourceWrite(p: Record<string, unknown>): Promise<Record<string, never>> {
    const uri = typeof p.uri === 'string' ? p.uri : '';
    const data = typeof p.data === 'string' ? p.data : '';
    const encoding = p.encoding === 'base64' ? 'base64' : 'utf-8';
    const fsPath = uriToFsPath(uri, '');
    if (!fsPath) {
      throw new AhpRpcError(AhpErrorCode.NotFound, `Invalid URI: ${uri}`);
    }
    try {
      const buf = Buffer.from(data, encoding);
      await fs.writeFile(fsPath, buf);
      return {};
    } catch (err) {
      throw mapFsError(err, uri);
    }
  }

  private async _handleResourceMkdir(p: Record<string, unknown>): Promise<Record<string, never>> {
    const uri = typeof p.uri === 'string' ? p.uri : '';
    const fsPath = uriToFsPath(uri, '');
    if (!fsPath) {
      throw new AhpRpcError(AhpErrorCode.NotFound, `Invalid URI: ${uri}`);
    }
    try {
      await fs.mkdir(fsPath, { recursive: true });
      return {};
    } catch (err) {
      throw mapFsError(err, uri);
    }
  }
}

class AhpRpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(message);
    this.name = 'AhpRpcError';
  }
}

function mapFsError(err: unknown, uri: string): AhpRpcError {
  const code = (err as NodeJS.ErrnoException)?.code;
  if (code === 'ENOENT' || code === 'ENOTDIR') {
    return new AhpRpcError(AhpErrorCode.NotFound, `Not found: ${uri}`);
  }
  if (code === 'EACCES' || code === 'EPERM') {
    return new AhpRpcError(AhpErrorCode.PermissionDenied, `Permission denied: ${uri}`);
  }
  if (code === 'EEXIST') {
    return new AhpRpcError(AhpErrorCode.AlreadyExists, `Already exists: ${uri}`);
  }
  return new AhpRpcError(
    JsonRpcErrorCode.InternalError,
    err instanceof Error ? err.message : String(err),
  );
}

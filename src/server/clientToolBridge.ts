import * as crypto from 'crypto';
import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';
import {
  ToolResultContentType,
  type AhpUri,
  type SessionActiveClient,
  type ToolCallResult,
  type ToolDefinition,
} from '../protocol/ahpTypes';

/**
 * Loopback HTTP bridge serving VS Code's `activeClients[].tools` to the per-session
 * stdio MCP shim (`dist/mcp-bridge.js`) spawned by `agy acp`.
 *
 * Mirrors how VS Code's built-in Claude (`claudeClientToolMcpServer.ts`) and Codex
 * (`codexAgent.ts` `dynamicTools`) agents expose workbench tools such as the
 * Integrated Browser, Automations, Remote Sessions, and extension tools.
 */

export const VSCODE_MCP_SERVER_NAME = 'vscode';
export const VSCODE_MCP_TOOL_PREFIX = `mcp_${VSCODE_MCP_SERVER_NAME}_`;

const EXCLUDED_CLIENT_TOOL_NAMES = new Set([
  'toolSearch',
  'tool_search_tool',
]);

export interface AcpMcpServerSpec {
  readonly name: string;
  readonly command: string;
  readonly args: string[];
  readonly env: Array<{ readonly name: string; readonly value: string }>;
}

export interface BridgedClientToolEntry {
  readonly mcpName: string;
  readonly toolName: string;
  readonly clientId: string;
  readonly definition: ToolDefinition;
}

export interface McpToolCallResult {
  readonly content: Array<
    | { readonly type: 'text'; readonly text: string }
    | { readonly type: 'image'; readonly data: string; readonly mimeType: string }
  >;
  readonly isError?: boolean;
}

export type ClientToolExecutor = (
  sessionUri: AhpUri,
  entry: BridgedClientToolEntry,
  args: Record<string, unknown>,
) => Promise<ToolCallResult>;

function sanitizeMcpToolName(name: string): string {
  const sanitized = name.replace(/[^a-zA-Z0-9_-]/g, '_');
  return sanitized.length > 0 ? sanitized : 'tool';
}

const VALID_SCALAR_SCHEMA_TYPES = new Set([
  'string',
  'number',
  'integer',
  'boolean',
  'array',
  'object',
]);

function inferTypeFromValues(values: readonly unknown[]): string {
  for (const v of values) {
    if (v === null || v === undefined) {
      continue;
    }
    if (typeof v === 'string') {
      return 'string';
    }
    if (typeof v === 'boolean') {
      return 'boolean';
    }
    if (typeof v === 'number') {
      return Number.isInteger(v) ? 'integer' : 'number';
    }
    if (Array.isArray(v)) {
      return 'array';
    }
    if (typeof v === 'object') {
      return 'object';
    }
  }
  return 'string';
}

function sanitizeSchemaNode(raw: unknown, isRoot: boolean): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return isRoot ? { type: 'object', properties: {} } : { type: 'string' };
  }

  let obj = raw as Record<string, unknown>;
  const parentDescription =
    typeof obj.description === 'string' && obj.description.trim().length > 0
      ? obj.description
      : undefined;

  // Flatten `anyOf` / `oneOf` into the first non-null branch (Gemini rejects untyped union schemas)
  const unionBranches = Array.isArray(obj.anyOf)
    ? obj.anyOf
    : Array.isArray(obj.oneOf)
      ? obj.oneOf
      : undefined;
  if (unionBranches && unionBranches.length > 0 && obj.type === undefined && !obj.properties) {
    const nonNull = unionBranches.find(
      (b) => b && typeof b === 'object' && !Array.isArray(b) && (b as Record<string, unknown>).type !== 'null',
    );
    const sanitizedBranch = sanitizeSchemaNode(nonNull ?? unionBranches[0], isRoot);
    if (parentDescription && !sanitizedBranch.description) {
      sanitizedBranch.description = parentDescription;
    }
    return sanitizedBranch;
  }

  // Merge `allOf` branches into a single object schema
  if (Array.isArray(obj.allOf) && obj.allOf.length > 0) {
    const mergedProps: Record<string, unknown> = {};
    const mergedReq = new Set<string>();
    let mergedType = obj.type;
    for (const branch of obj.allOf) {
      if (!branch || typeof branch !== 'object' || Array.isArray(branch)) {
        continue;
      }
      const b = branch as Record<string, unknown>;
      if (mergedType === undefined && b.type !== undefined) {
        mergedType = b.type;
      }
      if (b.properties && typeof b.properties === 'object' && !Array.isArray(b.properties)) {
        Object.assign(mergedProps, b.properties as Record<string, unknown>);
      }
      if (Array.isArray(b.required)) {
        for (const r of b.required) {
          if (typeof r === 'string') {
            mergedReq.add(r);
          }
        }
      }
    }
    obj = {
      ...obj,
      ...(mergedType !== undefined ? { type: mergedType } : {}),
      ...(Object.keys(mergedProps).length > 0 ? { properties: mergedProps } : {}),
      ...(mergedReq.size > 0 ? { required: [...mergedReq] } : {}),
    };
  }

  let resolvedType: string | undefined;
  if (Array.isArray(obj.type)) {
    const nonNullTypes = obj.type.filter(
      (t): t is string => typeof t === 'string' && VALID_SCALAR_SCHEMA_TYPES.has(t),
    );
    if (nonNullTypes.includes('string') && nonNullTypes.length > 1) {
      resolvedType = 'string';
    } else {
      resolvedType = nonNullTypes[0];
    }
  } else if (typeof obj.type === 'string' && VALID_SCALAR_SCHEMA_TYPES.has(obj.type)) {
    resolvedType = obj.type;
  }

  if (!resolvedType) {
    if (obj.properties && typeof obj.properties === 'object' && !Array.isArray(obj.properties)) {
      resolvedType = 'object';
    } else if (obj.items !== undefined) {
      resolvedType = 'array';
    } else if (Array.isArray(obj.enum)) {
      resolvedType = inferTypeFromValues(obj.enum);
    } else if (obj.const !== undefined) {
      resolvedType = inferTypeFromValues([obj.const]);
    } else {
      resolvedType = isRoot ? 'object' : 'string';
    }
  }

  if (isRoot) {
    resolvedType = 'object';
  }

  const out: Record<string, unknown> = { type: resolvedType };
  if (parentDescription) {
    out.description = parentDescription;
  }

  if (resolvedType === 'string') {
    const rawEnum = Array.isArray(obj.enum)
      ? obj.enum
      : obj.const !== undefined
        ? [obj.const]
        : undefined;
    if (rawEnum) {
      const stringEnum = [
        ...new Set(rawEnum.filter((v): v is string => typeof v === 'string')),
      ];
      if (stringEnum.length > 0) {
        out.enum = stringEnum;
      }
    }
  }

  if (resolvedType === 'number' || resolvedType === 'integer') {
    if (typeof obj.minimum === 'number' && Number.isFinite(obj.minimum)) {
      out.minimum = obj.minimum;
    }
    if (typeof obj.maximum === 'number' && Number.isFinite(obj.maximum)) {
      out.maximum = obj.maximum;
    }
  }

  if (resolvedType === 'array') {
    const rawItems = Array.isArray(obj.items) ? obj.items[0] : obj.items;
    out.items = sanitizeSchemaNode(rawItems, false);
  }

  if (resolvedType === 'object') {
    const sanitizedProps: Record<string, Record<string, unknown>> = {};
    if (obj.properties && typeof obj.properties === 'object' && !Array.isArray(obj.properties)) {
      for (const [key, propSchema] of Object.entries(obj.properties as Record<string, unknown>)) {
        sanitizedProps[key] = sanitizeSchemaNode(propSchema, false);
      }
    }
    if (isRoot || Object.keys(sanitizedProps).length > 0) {
      out.properties = sanitizedProps;
    }
    if (Array.isArray(obj.required)) {
      const validRequired = obj.required.filter(
        (r): r is string => typeof r === 'string' && Object.prototype.hasOwnProperty.call(sanitizedProps, r),
      );
      if (validRequired.length > 0) {
        out.required = validRequired;
      }
    }
  }

  return out;
}

export function normalizeInputSchema(schema: unknown): Record<string, unknown> {
  return sanitizeSchemaNode(schema, true);
}

export function resolveMcpBridgeScriptPath(): string {
  const candidates = [
    path.join(__dirname, 'mcp-bridge.js'),
    path.resolve(__dirname, '../../dist/mcp-bridge.js'),
    path.resolve(__dirname, '../dist/mcp-bridge.js'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return candidates[0];
}

export function toolCallResultToMcpResult(result: ToolCallResult): McpToolCallResult {
  const content: McpToolCallResult['content'] = [];

  if (Array.isArray(result.content)) {
    for (const part of result.content) {
      if (part.type === ToolResultContentType.Text && typeof part.text === 'string') {
        content.push({ type: 'text', text: part.text });
      } else if (
        part.type === ToolResultContentType.EmbeddedResource &&
        typeof part.data === 'string' &&
        typeof part.contentType === 'string'
      ) {
        if (part.contentType.startsWith('image/')) {
          content.push({
            type: 'image',
            data: part.data,
            mimeType: part.contentType,
          });
        } else {
          try {
            const decoded = Buffer.from(part.data, 'base64').toString('utf8');
            content.push({ type: 'text', text: decoded });
          } catch {
            content.push({ type: 'text', text: `[Binary ${part.contentType}]` });
          }
        }
      } else if (typeof part.text === 'string' && part.text.length > 0) {
        content.push({ type: 'text', text: part.text });
      }
    }
  }

  if (!result.success) {
    const errMsg =
      result.error?.message ||
      (typeof result.pastTenseMessage === 'string'
        ? result.pastTenseMessage
        : result.pastTenseMessage?.markdown) ||
      'VS Code tool execution failed';
    if (content.length === 0) {
      content.push({ type: 'text', text: errMsg });
    }
    return { content, isError: true };
  }

  if (content.length === 0) {
    const fallback =
      typeof result.pastTenseMessage === 'string'
        ? result.pastTenseMessage
        : result.pastTenseMessage?.markdown ?? 'Completed';
    content.push({ type: 'text', text: fallback });
  }

  return { content };
}

interface SessionBridgeState {
  readonly sessionUri: AhpUri;
  toolsByMcpName: Map<string, BridgedClientToolEntry>;
  readonly sseClients: Set<http.ServerResponse>;
}

export class ClientToolBridge {
  private readonly _token = crypto.randomBytes(24).toString('hex');
  private readonly _sessionsByKey = new Map<string, SessionBridgeState>();
  private readonly _keyBySessionUri = new Map<AhpUri, string>();
  private _server: http.Server | undefined;
  private _port = 0;

  constructor(
    private readonly _executor: ClientToolExecutor,
    private readonly _log: (line: string) => void = () => {},
  ) {}

  get baseUrl(): string {
    return `http://127.0.0.1:${this._port}`;
  }

  async start(): Promise<void> {
    if (this._server) {
      return;
    }

    await new Promise<void>((resolve, reject) => {
      const server = http.createServer((req, res) => {
        void this._handleHttpRequest(req, res);
      });
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        if (addr && typeof addr === 'object') {
          this._port = addr.port;
        }
        this._server = server;
        this._log(`[ClientToolBridge] Listening on ${this.baseUrl}`);
        resolve();
      });
    });
  }

  dispose(): void {
    for (const [, state] of this._sessionsByKey) {
      for (const res of state.sseClients) {
        try {
          res.end();
        } catch {
          // ignore
        }
      }
      state.sseClients.clear();
    }
    this._sessionsByKey.clear();
    this._keyBySessionUri.clear();
    if (this._server) {
      try {
        this._server.close();
      } catch {
        // ignore
      }
      this._server = undefined;
    }
  }

  ensureSession(sessionUri: AhpUri, activeClients: readonly SessionActiveClient[]): AcpMcpServerSpec | undefined {
    const key = this._getOrCreateSessionKey(sessionUri);
    this.updateSessionClients(sessionUri, activeClients);

    if (!this._server || this._port === 0) {
      return undefined;
    }

    const scriptPath = resolveMcpBridgeScriptPath();
    return {
      name: VSCODE_MCP_SERVER_NAME,
      command: process.execPath,
      args: [scriptPath],
      env: [
        { name: 'ELECTRON_RUN_AS_NODE', value: '1' },
        { name: 'VSCODE_AGY_BRIDGE_URL', value: this.baseUrl },
        { name: 'VSCODE_AGY_BRIDGE_TOKEN', value: this._token },
        { name: 'VSCODE_AGY_SESSION_KEY', value: key },
      ],
    };
  }

  updateSessionClients(sessionUri: AhpUri, activeClients: readonly SessionActiveClient[]): void {
    const key = this._getOrCreateSessionKey(sessionUri);
    const state = this._sessionsByKey.get(key)!;

    const nextMap = new Map<string, BridgedClientToolEntry>();
    for (const client of activeClients) {
      if (!client?.clientId || !Array.isArray(client.tools)) {
        continue;
      }
      for (const def of client.tools) {
        if (!def?.name || EXCLUDED_CLIENT_TOOL_NAMES.has(def.name)) {
          continue;
        }
        const mcpName = sanitizeMcpToolName(def.name);
        if (nextMap.has(mcpName)) {
          continue;
        }
        nextMap.set(mcpName, {
          mcpName,
          toolName: def.name,
          clientId: client.clientId,
          definition: def,
        });
      }
    }

    const prevSig = [...state.toolsByMcpName.keys()].sort().join(',');
    const nextSig = [...nextMap.keys()].sort().join(',');
    state.toolsByMcpName = nextMap;

    if (prevSig !== nextSig) {
      this._log(
        `[ClientToolBridge] Session ${sessionUri} client tools updated (${nextMap.size}): ${[...nextMap.keys()].join(', ') || '(none)'}`,
      );
      for (const res of state.sseClients) {
        try {
          res.write('event: tools_changed\ndata: {}\n\n');
        } catch {
          state.sseClients.delete(res);
        }
      }
    }
  }

  removeSession(sessionUri: AhpUri): void {
    const key = this._keyBySessionUri.get(sessionUri);
    if (!key) {
      return;
    }
    this._keyBySessionUri.delete(sessionUri);
    const state = this._sessionsByKey.get(key);
    if (state) {
      for (const res of state.sseClients) {
        try {
          res.end();
        } catch {
          // ignore
        }
      }
      state.sseClients.clear();
      this._sessionsByKey.delete(key);
    }
  }

  getToolsForSession(sessionUri: AhpUri): readonly BridgedClientToolEntry[] {
    const key = this._keyBySessionUri.get(sessionUri);
    const state = key ? this._sessionsByKey.get(key) : undefined;
    return state ? [...state.toolsByMcpName.values()] : [];
  }

  private _getOrCreateSessionKey(sessionUri: AhpUri): string {
    let key = this._keyBySessionUri.get(sessionUri);
    if (!key) {
      key = crypto.randomUUID();
      this._keyBySessionUri.set(sessionUri, key);
      this._sessionsByKey.set(key, {
        sessionUri,
        toolsByMcpName: new Map(),
        sseClients: new Set(),
      });
    }
    return key;
  }

  private async _handleHttpRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    const auth = req.headers.authorization;
    if (auth !== `Bearer ${this._token}`) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Unauthorized' }));
      return;
    }

    const parsed = new URL(req.url ?? '/', this.baseUrl);
    const match = /^\/sessions\/([^/]+)\/(tools|events|call)$/.exec(parsed.pathname);
    if (!match) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Not found' }));
      return;
    }

    const sessionKey = decodeURIComponent(match[1]);
    const action = match[2];
    const state = this._sessionsByKey.get(sessionKey);
    if (!state) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Unknown session' }));
      return;
    }

    if (action === 'tools' && req.method === 'GET') {
      const tools = [...state.toolsByMcpName.values()].map((entry) => ({
        name: entry.mcpName,
        description: entry.definition.description ?? '',
        inputSchema: normalizeInputSchema(entry.definition.inputSchema),
      }));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ tools }));
      return;
    }

    if (action === 'events' && req.method === 'GET') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      res.write(': connected\n\n');
      state.sseClients.add(res);
      req.on('close', () => {
        state.sseClients.delete(res);
      });
      return;
    }

    if (action === 'call' && req.method === 'POST') {
      let bodyText = '';
      for await (const chunk of req) {
        bodyText += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      }
      let payload: { name?: string; arguments?: Record<string, unknown> };
      try {
        payload = JSON.parse(bodyText) as { name?: string; arguments?: Record<string, unknown> };
      } catch {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Invalid JSON' }));
        return;
      }

      const mcpName = typeof payload.name === 'string' ? payload.name : '';
      const entry = state.toolsByMcpName.get(mcpName);
      if (!entry) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            content: [{ type: 'text', text: `VS Code tool "${mcpName}" is not currently available.` }],
            isError: true,
          }),
        );
        return;
      }

      const args =
        payload.arguments && typeof payload.arguments === 'object' && !Array.isArray(payload.arguments)
          ? payload.arguments
          : {};

      try {
        const toolResult = await this._executor(state.sessionUri, entry, args);
        const mcpResult = toolCallResultToMcpResult(toolResult);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(mcpResult));
      } catch (err) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            content: [
              {
                type: 'text',
                text: `Tool "${entry.toolName}" failed: ${err instanceof Error ? err.message : String(err)}`,
              },
            ],
            isError: true,
          }),
        );
      }
      return;
    }

    res.writeHead(405, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Method not allowed' }));
  }
}

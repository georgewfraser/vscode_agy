import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';
import * as vscode from 'vscode';

/**
 * Loopback HTTP bridge exposing VS Code's Integrated Browser tools (`vscode.lm.tools`)
 * to `agy acp` via the per-session stdio MCP shim (`out/mcpBridge.js`).
 */

export const VSCODE_MCP_SERVER_NAME = 'vscode';
export const VSCODE_MCP_TOOL_PREFIX = `mcp_${VSCODE_MCP_SERVER_NAME}_`;

export const INTEGRATED_BROWSER_TOOL_IDS = new Set([
  'open_browser_page',
  'read_page',
  'screenshot_page',
  'navigate_page',
  'click_element',
  'drag_element',
  'hover_element',
  'type_in_page',
  'run_playwright_code',
  'handle_dialog',
  'list_browser_pages',
]);

export interface AcpMcpServerSpec {
  readonly name: string;
  readonly command: string;
  readonly args: string[];
  readonly env: Array<{ readonly name: string; readonly value: string }>;
}

export interface McpToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
}

export interface McpToolCallResult {
  readonly content: Array<
    | { readonly type: 'text'; readonly text: string }
    | { readonly type: 'image'; readonly data: string; readonly mimeType: string }
  >;
  readonly isError?: boolean;
}

export interface ActiveToolInvocationContext {
  readonly toolInvocationToken: vscode.ChatParticipantToolToken;
  readonly chatRequestId?: string;
  readonly token: vscode.CancellationToken;
  readonly autoApprove: boolean;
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

export function sanitizeSchemaNode(raw: unknown, isRoot: boolean): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return isRoot ? { type: 'object', properties: {} } : { type: 'string' };
  }

  const obj = raw as Record<string, unknown>;
  const parentDescription =
    typeof obj.description === 'string' && obj.description.trim().length > 0
      ? obj.description
      : undefined;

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

  let resolvedType: string | undefined;
  if (typeof obj.type === 'string' && VALID_SCALAR_SCHEMA_TYPES.has(obj.type)) {
    resolvedType = obj.type;
  } else if (Array.isArray(obj.type)) {
    const nonNull = obj.type.find(
      (t): t is string => typeof t === 'string' && VALID_SCALAR_SCHEMA_TYPES.has(t),
    );
    resolvedType = nonNull;
  }

  if (!resolvedType) {
    if (obj.properties && typeof obj.properties === 'object') {
      resolvedType = 'object';
    } else if (obj.items !== undefined) {
      resolvedType = 'array';
    } else if (Array.isArray(obj.enum) && obj.enum.length > 0) {
      resolvedType = inferTypeFromValues(obj.enum);
    } else if (obj.const !== undefined) {
      resolvedType = inferTypeFromValues([obj.const]);
    } else {
      resolvedType = isRoot ? 'object' : 'string';
    }
  }

  const out: Record<string, unknown> = { type: resolvedType };
  if (parentDescription) {
    out.description = parentDescription;
  }

  if (resolvedType === 'object') {
    const rawProps = obj.properties && typeof obj.properties === 'object' && !Array.isArray(obj.properties)
      ? (obj.properties as Record<string, unknown>)
      : {};
    const sanitizedProps: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(rawProps)) {
      sanitizedProps[k] = sanitizeSchemaNode(v, false);
    }
    out.properties = sanitizedProps;
    if (Array.isArray(obj.required)) {
      const validRequired = obj.required.filter(
        (r): r is string => typeof r === 'string' && Object.prototype.hasOwnProperty.call(sanitizedProps, r),
      );
      if (validRequired.length > 0) {
        out.required = validRequired;
      }
    }
  } else if (resolvedType === 'array') {
    out.items = sanitizeSchemaNode(obj.items, false);
  }

  if (Array.isArray(obj.enum) && obj.enum.length > 0) {
    const enumValues = obj.enum.filter((v) => v !== null && v !== undefined);
    if (enumValues.length > 0) {
      out.enum = enumValues;
    }
  } else if (obj.const !== undefined && obj.const !== null) {
    out.enum = [obj.const];
  }

  return out;
}

export function extractTextFromToolResult(result: vscode.LanguageModelToolResult): string {
  const parts: string[] = [];
  for (const part of result.content) {
    if (part instanceof vscode.LanguageModelTextPart && part.value) {
      parts.push(part.value);
    } else if (part instanceof vscode.LanguageModelDataPart && !part.mimeType.startsWith('image/')) {
      parts.push(Buffer.from(part.data).toString('utf8'));
    }
  }
  return parts.join('\n').trim();
}

export function languageModelToolResultToMcpResult(
  result: vscode.LanguageModelToolResult,
): McpToolCallResult {
  const content: McpToolCallResult['content'] = [];
  for (const part of result.content) {
    if (part instanceof vscode.LanguageModelTextPart) {
      content.push({ type: 'text', text: part.value });
    } else if (part instanceof vscode.LanguageModelDataPart) {
      if (part.mimeType.startsWith('image/')) {
        content.push({
          type: 'image',
          data: Buffer.from(part.data).toString('base64'),
          mimeType: part.mimeType,
        });
      } else {
        content.push({
          type: 'text',
          text: Buffer.from(part.data).toString('utf8'),
        });
      }
    } else if (part && typeof part === 'object' && 'value' in part) {
      const val = (part as { value: unknown }).value;
      content.push({
        type: 'text',
        text: typeof val === 'string' ? val : JSON.stringify(val),
      });
    }
  }

  const hasError = Boolean((result as { hasError?: boolean }).hasError);
  if (content.length === 0) {
    content.push({ type: 'text', text: hasError ? 'VS Code browser tool failed.' : 'Completed.' });
  }
  return hasError ? { content, isError: true } : { content };
}

export function isBridgedVsCodeToolName(name: string | undefined, title?: string): boolean {
  if (name && name.startsWith(VSCODE_MCP_TOOL_PREFIX)) {
    return true;
  }
  if (title && title.includes(VSCODE_MCP_TOOL_PREFIX)) {
    return true;
  }
  return false;
}

export function resolveMcpBridgeScriptPath(): string {
  const candidate = path.join(__dirname, 'mcpBridge.js');
  if (fs.existsSync(candidate)) {
    return candidate;
  }
  return path.resolve(__dirname, '../out/mcpBridge.js');
}

export function listIntegratedBrowserMcpTools(
  allTools: readonly vscode.LanguageModelToolInformation[] = vscode.lm.tools,
): McpToolDefinition[] {
  const tools: McpToolDefinition[] = [];
  for (const tool of allTools) {
    if (!INTEGRATED_BROWSER_TOOL_IDS.has(tool.name)) {
      continue;
    }
    let description = tool.description || `VS Code Integrated Browser tool: ${tool.name}`;
    if (tool.name === 'open_browser_page') {
      description += '\n\nOpens pages directly inside VS Code\'s built-in Integrated Browser tab. Prefer this tool when the user asks to open or interact with a page in VS Code\'s browser, or omit `url` to prompt the user to share an existing browser tab.';
    } else if (tool.name === 'list_browser_pages') {
      description += '\n\nReturns the page IDs, titles, and URLs of VS Code Integrated Browser tabs currently shared with the agent via "Share with Agent".';
    }
    tools.push({
      name: tool.name,
      description,
      inputSchema: sanitizeSchemaNode(tool.inputSchema, true),
    });
  }
  return tools;
}

export async function getSharedBrowserPagesPromptContext(
  token: vscode.CancellationToken,
): Promise<string | undefined> {
  if (!vscode.lm.tools.some((t) => t.name === 'list_browser_pages')) {
    return undefined;
  }
  try {
    // Pass toolInvocationToken: undefined so VS Code doesn't render a visible
    // "List Browser Pages" tool card on every turn while still listing all
    // shared/unshared Integrated Browser tabs in the editor window.
    const result = await vscode.lm.invokeTool(
      'list_browser_pages',
      { input: {}, toolInvocationToken: undefined },
      token,
    );
    const text = extractTextFromToolResult(result);
    if (!text || text === 'No browser pages are currently open.') {
      return undefined;
    }
    const shareHint = text.includes('open but not shared')
      ? '\nNote: You can call `mcp_vscode_open_browser_page` (omitting `url` to prompt the user to share an existing tab, or passing a URL to open/reuse a tab in VS Code\'s built-in Integrated Browser).'
      : '';
    return `[VS Code Integrated Browser]\n${text}${shareHint}\nUse the \`mcp_vscode_*\` Integrated Browser tools (\`open_browser_page\`, \`read_page\`, \`screenshot_page\`, \`navigate_page\`, \`click_element\`, \`type_in_page\`, \`hover_element\`, \`drag_element\`, \`handle_dialog\`, \`run_playwright_code\`, \`list_browser_pages\`) to interact with VS Code's built-in browser.`;
  } catch {
    return undefined;
  }
}

export type BrowserToolInvoker = (
  toolName: string,
  args: Record<string, unknown>,
  ctx: ActiveToolInvocationContext | undefined,
) => Promise<McpToolCallResult>;

export class VsCodeBrowserBridge implements vscode.Disposable {
  private readonly _token = crypto.randomBytes(24).toString('hex');
  private readonly _activeContexts = new Map<string, ActiveToolInvocationContext>();
  private _server: http.Server | undefined;
  private _port = 0;

  constructor(
    private readonly _log: (line: string) => void = () => {},
    private readonly _listTools: () => McpToolDefinition[] = () => listIntegratedBrowserMcpTools(),
    private readonly _invokeTool: BrowserToolInvoker = (name, args, ctx) => this._defaultInvokeTool(name, args, ctx),
  ) {}

  get baseUrl(): string {
    return `http://127.0.0.1:${this._port}`;
  }

  get token(): string {
    return this._token;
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
        this._log(`[BrowserBridge] Listening on ${this.baseUrl}`);
        resolve();
      });
    });
  }

  createMcpServerSpec(sessionKey: string): AcpMcpServerSpec | undefined {
    if (!this._server || this._port === 0) {
      return undefined;
    }
    return {
      name: VSCODE_MCP_SERVER_NAME,
      command: process.execPath,
      args: [resolveMcpBridgeScriptPath()],
      env: [
        { name: 'ELECTRON_RUN_AS_NODE', value: '1' },
        { name: 'VSCODE_AGY_BRIDGE_URL', value: this.baseUrl },
        { name: 'VSCODE_AGY_BRIDGE_TOKEN', value: this._token },
        { name: 'VSCODE_AGY_SESSION_KEY', value: sessionKey },
      ],
    };
  }

  setActiveContext(sessionKey: string, ctx: ActiveToolInvocationContext | undefined): void {
    if (ctx) {
      this._activeContexts.set(sessionKey, ctx);
    } else {
      this._activeContexts.delete(sessionKey);
    }
  }

  dispose(): void {
    this._activeContexts.clear();
    if (this._server) {
      try {
        this._server.close();
      } catch {
        // ignore
      }
      this._server = undefined;
      this._port = 0;
    }
  }

  private async _defaultInvokeTool(
    toolName: string,
    args: Record<string, unknown>,
    ctx: ActiveToolInvocationContext | undefined,
  ): Promise<McpToolCallResult> {
    if (!INTEGRATED_BROWSER_TOOL_IDS.has(toolName)) {
      return {
        content: [{ type: 'text', text: `Unknown VS Code browser tool: ${toolName}` }],
        isError: true,
      };
    }

    const useNativeChatContext = Boolean(ctx?.toolInvocationToken);
    const options: vscode.LanguageModelToolInvocationOptions<Record<string, unknown>> = {
      input: args,
      toolInvocationToken: useNativeChatContext ? ctx!.toolInvocationToken : undefined,
      chatRequestId: useNativeChatContext ? ctx!.chatRequestId : undefined,
      preToolUseResult: ctx?.autoApprove ? { permissionDecision: 'allow' } : undefined,
    };

    try {
      const result = await vscode.lm.invokeTool(toolName, options, ctx?.token);
      return languageModelToolResultToMcpResult(result);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        content: [{ type: 'text', text: message || 'VS Code browser tool failed.' }],
        isError: true,
      };
    }
  }

  private async _handleHttpRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const auth = req.headers.authorization;
    if (auth !== `Bearer ${this._token}`) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Unauthorized' }));
      return;
    }

    const url = new URL(req.url ?? '/', this.baseUrl);
    const match = /^\/sessions\/([^/]+)\/(tools|call)$/.exec(url.pathname);
    if (!match) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Not found' }));
      return;
    }

    const sessionKey = decodeURIComponent(match[1]);
    const action = match[2];

    if (req.method === 'GET' && action === 'tools') {
      const tools = this._listTools();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ tools }));
      return;
    }

    if (req.method === 'POST' && action === 'call') {
      const bodyText = await new Promise<string>((resolve) => {
        let data = '';
        req.setEncoding('utf8');
        req.on('data', (chunk) => {
          data += chunk;
        });
        req.on('end', () => resolve(data));
      });

      let parsed: { name?: unknown; arguments?: unknown };
      try {
        parsed = JSON.parse(bodyText || '{}') as { name?: unknown; arguments?: unknown };
      } catch {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Invalid JSON body' }));
        return;
      }

      const name = typeof parsed.name === 'string' ? parsed.name : '';
      const args =
        parsed.arguments && typeof parsed.arguments === 'object' && !Array.isArray(parsed.arguments)
          ? (parsed.arguments as Record<string, unknown>)
          : {};
      const ctx = this._activeContexts.get(sessionKey);
      this._log(`[BrowserBridge] Invoking ${name} (sessionKey=${sessionKey}, hasChatContext=${Boolean(ctx?.toolInvocationToken)})`);

      const result = await this._invokeTool(name, args, ctx);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(result));
      return;
    }

    res.writeHead(405, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Method not allowed' }));
  }
}

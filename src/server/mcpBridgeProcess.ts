import * as http from 'http';
import * as readline from 'readline';

/**
 * Standalone stdio MCP server shim spawned by `agy acp` via `session/new.mcpServers`.
 *
 * Bridges MCP JSON-RPC 2.0 over stdin/stdout to our extension host's loopback
 * HTTP `ClientToolBridge` server so Antigravity can list and invoke VS Code's
 * built-in and extension client tools (Integrated Browser, Automations, etc.).
 */

const bridgeUrl = process.env.VSCODE_AGY_BRIDGE_URL ?? '';
const bridgeToken = process.env.VSCODE_AGY_BRIDGE_TOKEN ?? '';
const sessionKey = process.env.VSCODE_AGY_SESSION_KEY ?? '';

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

function writeMessage(msg: unknown): void {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

function httpJsonRequest<T>(
  method: 'GET' | 'POST',
  urlPath: string,
  body?: unknown,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const parsed = new URL(urlPath, bridgeUrl);
    const payload = body !== undefined ? JSON.stringify(body) : undefined;
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: parsed.port,
        path: `${parsed.pathname}${parsed.search}`,
        method,
        headers: {
          Authorization: `Bearer ${bridgeToken}`,
          ...(payload !== undefined
            ? {
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(payload),
              }
            : {}),
        },
      },
      (res) => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          data += chunk;
        });
        res.on('end', () => {
          const status = res.statusCode ?? 500;
          if (status < 200 || status >= 300) {
            reject(new Error(`Bridge HTTP ${status}: ${data || 'Request failed'}`));
            return;
          }
          try {
            resolve((data ? JSON.parse(data) : {}) as T);
          } catch (err) {
            reject(err);
          }
        });
      },
    );
    req.on('error', reject);
    if (payload !== undefined) {
      req.write(payload);
    }
    req.end();
  });
}

function connectToolChangeStream(): void {
  if (!bridgeUrl || !sessionKey) {
    return;
  }
  const parsed = new URL(`/sessions/${encodeURIComponent(sessionKey)}/events`, bridgeUrl);
  const req = http.request(
    {
      hostname: parsed.hostname,
      port: parsed.port,
      path: `${parsed.pathname}${parsed.search}`,
      method: 'GET',
      headers: {
        Authorization: `Bearer ${bridgeToken}`,
        Accept: 'text/event-stream',
      },
    },
    (res) => {
      res.setEncoding('utf8');
      let buf = '';
      res.on('data', (chunk) => {
        buf += chunk;
        let idx: number;
        while ((idx = buf.indexOf('\n\n')) >= 0) {
          const frame = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          if (frame.includes('event: tools_changed')) {
            writeMessage({
              jsonrpc: '2.0',
              method: 'notifications/tools/list_changed',
            });
          }
        }
      });
    },
  );
  req.on('error', () => {
    // Ignore transient SSE errors; tools/list still queries live state.
  });
  req.end();
}

async function handleRequest(req: JsonRpcRequest): Promise<void> {
  if (!req.method) {
    return;
  }
  const hasId = req.id !== undefined && req.id !== null;

  if (!hasId) {
    // Notifications such as `notifications/initialized` require no response.
    return;
  }

  try {
    switch (req.method) {
      case 'initialize': {
        writeMessage({
          jsonrpc: '2.0',
          id: req.id,
          result: {
            protocolVersion: '2024-11-05',
            capabilities: {
              tools: {
                listChanged: true,
              },
            },
            serverInfo: {
              name: 'vscode-client-tools',
              version: '0.1.0',
            },
          },
        });
        connectToolChangeStream();
        return;
      }

      case 'ping': {
        writeMessage({ jsonrpc: '2.0', id: req.id, result: {} });
        return;
      }

      case 'tools/list': {
        const res = await httpJsonRequest<{ tools: unknown[] }>(
          'GET',
          `/sessions/${encodeURIComponent(sessionKey)}/tools`,
        );
        writeMessage({
          jsonrpc: '2.0',
          id: req.id,
          result: {
            tools: Array.isArray(res.tools) ? res.tools : [],
          },
        });
        return;
      }

      case 'tools/call': {
        const name = typeof req.params?.name === 'string' ? req.params.name : '';
        const args =
          req.params?.arguments && typeof req.params.arguments === 'object'
            ? req.params.arguments
            : {};
        if (!name) {
          writeMessage({
            jsonrpc: '2.0',
            id: req.id,
            result: {
              content: [{ type: 'text', text: 'Missing tool name' }],
              isError: true,
            },
          });
          return;
        }
        const result = await httpJsonRequest<{ content: unknown[]; isError?: boolean }>(
          'POST',
          `/sessions/${encodeURIComponent(sessionKey)}/call`,
          { name, arguments: args },
        );
        writeMessage({
          jsonrpc: '2.0',
          id: req.id,
          result,
        });
        return;
      }

      default: {
        writeMessage({
          jsonrpc: '2.0',
          id: req.id,
          error: {
            code: -32601,
            message: `Method not found: ${req.method}`,
          },
        });
      }
    }
  } catch (err) {
    writeMessage({
      jsonrpc: '2.0',
      id: req.id,
      error: {
        code: -32603,
        message: err instanceof Error ? err.message : String(err),
      },
    });
  }
}

const rl = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
});

rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) {
    return;
  }
  let parsed: JsonRpcRequest;
  try {
    parsed = JSON.parse(trimmed) as JsonRpcRequest;
  } catch {
    return;
  }
  void handleRequest(parsed);
});

rl.on('close', () => {
  process.exit(0);
});

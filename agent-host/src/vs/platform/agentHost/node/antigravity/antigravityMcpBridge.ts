/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as http from 'http';
import * as readline from 'readline';

/**
 * Standalone stdio MCP server shim spawned by `agy acp` via `mcpServers`.
 *
 * Bridges MCP JSON-RPC 2.0 over stdin/stdout to the Agent Host's loopback HTTP
 * `AntigravityClientToolBridge` server so Antigravity can invoke VS Code client
 * tools (such as the Integrated Browser and Share with Agent).
 */

const bridgeUrl = process.env.VSCODE_AGY_BRIDGE_URL ?? '';
const bridgeToken = process.env.VSCODE_AGY_BRIDGE_TOKEN ?? '';
const sessionKey = process.env.VSCODE_AGY_SESSION_KEY ?? '';

let initialized = false;
let lastToolsRevision: number | undefined;
let latestServerRevision = -1;
let lastNotifiedRevision = -1;
let shuttingDown = false;
let activeEventReq: http.ClientRequest | undefined;
let reconnectTimer: ReturnType<typeof setTimeout> | undefined;

interface JsonRpcRequest {
	jsonrpc?: string;
	id?: string | number | null;
	method?: string;
	params?: Record<string, unknown>;
}

function writeMessage(msg: unknown): void {
	process.stdout.write(`${JSON.stringify(msg)}\n`);
}

function maybeEmitToolsListChanged(): void {
	if (!initialized || lastToolsRevision === undefined) {
		return;
	}
	if (latestServerRevision > lastToolsRevision && latestServerRevision > lastNotifiedRevision) {
		lastNotifiedRevision = latestServerRevision;
		writeMessage({
			jsonrpc: '2.0',
			method: 'notifications/tools/list_changed',
		});
	}
}

function scheduleEventReconnect(): void {
	if (shuttingDown || reconnectTimer) {
		return;
	}
	reconnectTimer = setTimeout(() => {
		reconnectTimer = undefined;
		connectEventStream();
	}, 1000);
	reconnectTimer.unref?.();
}

function connectEventStream(): void {
	if (shuttingDown || !bridgeUrl || !sessionKey) {
		return;
	}
	let parsed: URL;
	try {
		parsed = new URL(`/sessions/${encodeURIComponent(sessionKey)}/events`, bridgeUrl);
	} catch {
		return;
	}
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
			if ((res.statusCode ?? 500) < 200 || (res.statusCode ?? 500) >= 300) {
				res.resume();
				scheduleEventReconnect();
				return;
			}
			let buf = '';
			res.setEncoding('utf8');
			res.on('data', (chunk: string) => {
				buf += chunk;
				let nl: number;
				while ((nl = buf.indexOf('\n')) >= 0) {
					const line = buf.slice(0, nl).trim();
					buf = buf.slice(nl + 1);
					if (line.startsWith('data:')) {
						const rev = Number(line.slice(5).trim());
						if (Number.isFinite(rev) && rev > latestServerRevision) {
							latestServerRevision = rev;
							maybeEmitToolsListChanged();
						}
					}
				}
			});
			res.on('end', () => {
				if (activeEventReq === req) {
					activeEventReq = undefined;
				}
				scheduleEventReconnect();
			});
			res.on('error', () => {
				if (activeEventReq === req) {
					activeEventReq = undefined;
				}
				scheduleEventReconnect();
			});
		},
	);
	req.on('error', () => {
		if (activeEventReq === req) {
			activeEventReq = undefined;
		}
		scheduleEventReconnect();
	});
	activeEventReq = req;
	req.end();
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

async function handleRequest(req: JsonRpcRequest): Promise<void> {
	if (!req.method) {
		return;
	}
	const hasId = req.id !== undefined && req.id !== null;
	if (!hasId) {
		if (req.method === 'notifications/initialized') {
			initialized = true;
			maybeEmitToolsListChanged();
		}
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
				return;
			}

			case 'ping': {
				writeMessage({ jsonrpc: '2.0', id: req.id, result: {} });
				return;
			}

			case 'tools/list': {
				initialized = true;
				const res = await httpJsonRequest<{ tools: unknown[]; revision?: number }>(
					'GET',
					`/sessions/${encodeURIComponent(sessionKey)}/tools`,
				);
				if (typeof res.revision === 'number' && Number.isFinite(res.revision)) {
					lastToolsRevision = res.revision;
				} else if (lastToolsRevision === undefined) {
					lastToolsRevision = 0;
				}
				writeMessage({
					jsonrpc: '2.0',
					id: req.id,
					result: {
						tools: Array.isArray(res.tools) ? res.tools : [],
					},
				});
				maybeEmitToolsListChanged();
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

connectEventStream();

rl.on('close', () => {
	shuttingDown = true;
	if (reconnectTimer) {
		clearTimeout(reconnectTimer);
		reconnectTimer = undefined;
	}
	try {
		activeEventReq?.destroy();
	} catch {
		// ignore
	}
	process.exit(0);
});

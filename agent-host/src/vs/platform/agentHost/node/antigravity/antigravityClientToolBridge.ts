/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as http from 'http';
import { FileAccess } from '../../../../base/common/network.js';
import { Disposable } from '../../../../base/common/lifecycle.js';
import type { ILogService } from '../../../log/common/log.js';
import type { ToolCallResult, ToolDefinition } from '../../common/state/protocol/state.js';
import { ToolResultContentType } from '../../common/state/sessionState.js';

export const VSCODE_MCP_SERVER_NAME = 'vscode';
export const VSCODE_MCP_TOOL_PREFIX = `mcp_${VSCODE_MCP_SERVER_NAME}_`;
const VSCODE_MCP_TOOL_PREFIX_RE = new RegExp(`^${VSCODE_MCP_TOOL_PREFIX}(?:[0-9a-f]{8}_)?`);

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
		const props: Record<string, unknown> = {};
		if (obj.properties && typeof obj.properties === 'object' && !Array.isArray(obj.properties)) {
			for (const [key, val] of Object.entries(obj.properties as Record<string, unknown>)) {
				props[key] = sanitizeSchemaNode(val, false);
			}
		}
		out.properties = props;
		if (Array.isArray(obj.required)) {
			const validRequired = obj.required.filter(
				(r): r is string => typeof r === 'string' && Object.prototype.hasOwnProperty.call(props, r),
			);
			if (validRequired.length > 0) {
				out.required = validRequired;
			}
		}
	} else if (resolvedType === 'array') {
		out.items = sanitizeSchemaNode(obj.items, false);
	} else if (Array.isArray(obj.enum)) {
		const filtered = obj.enum.filter((v) => v !== null && v !== undefined);
		if (filtered.length > 0) {
			out.enum = filtered;
		}
	} else if (obj.const !== undefined && obj.const !== null) {
		out.enum = [obj.const];
	}

	return out;
}

export function isBridgedVsCodeToolName(name: string | undefined): boolean {
	return Boolean(name && name.startsWith(VSCODE_MCP_TOOL_PREFIX));
}

export function stripVsCodeMcpPrefix(name: string): string {
	return name.replace(VSCODE_MCP_TOOL_PREFIX_RE, '');
}

export function toolCallResultToMcpResult(result: ToolCallResult): McpToolCallResult {
	const content: McpToolCallResult['content'] = [];
	if (result.content) {
		for (const item of result.content) {
			if (item.type === ToolResultContentType.Text && typeof item.text === 'string') {
				content.push({ type: 'text', text: item.text });
			} else if (item.type === ToolResultContentType.Binary && item.mimeType?.startsWith('image/') && typeof item.data === 'string') {
				content.push({ type: 'image', data: item.data, mimeType: item.mimeType });
			} else if (item.type === ToolResultContentType.Markdown && typeof item.markdown === 'string') {
				content.push({ type: 'text', text: item.markdown });
			}
		}
	}
	if (content.length === 0) {
		if (result.error?.message) {
			content.push({ type: 'text', text: result.error.message });
		} else if (result.pastTenseMessage) {
			const msg = typeof result.pastTenseMessage === 'string'
				? result.pastTenseMessage
				: result.pastTenseMessage.markdown;
			content.push({ type: 'text', text: msg });
		} else {
			content.push({ type: 'text', text: result.success ? 'OK' : 'Tool failed' });
		}
	}
	return {
		content,
		...(result.success ? {} : { isError: true }),
	};
}

export interface IAntigravityClientToolDelegate {
	listTools(sessionKey: string): readonly ToolDefinition[];
	invokeTool(sessionKey: string, name: string, args: Record<string, unknown>): Promise<ToolCallResult>;
}

export class AntigravityClientToolBridge extends Disposable {
	private _server: http.Server | undefined;
	private _port = 0;
	private readonly _token = crypto.randomBytes(24).toString('hex');
	private readonly _toolsRevisions = new Map<string, number>();
	private readonly _eventStreams = new Map<string, Set<http.ServerResponse>>();

	constructor(
		private readonly _delegate: IAntigravityClientToolDelegate,
		private readonly _logService: ILogService,
	) {
		super();
	}

	getToolsRevision(sessionKey: string): number {
		return this._toolsRevisions.get(sessionKey) ?? 0;
	}

	notifyToolsChanged(sessionKey: string): number {
		const nextRevision = (this._toolsRevisions.get(sessionKey) ?? 0) + 1;
		this._toolsRevisions.set(sessionKey, nextRevision);
		const streams = this._eventStreams.get(sessionKey);
		if (streams && streams.size > 0) {
			const frame = `event: tools_changed\ndata: ${nextRevision}\n\n`;
			for (const res of [...streams]) {
				if (res.destroyed || res.writableEnded) {
					streams.delete(res);
					continue;
				}
				try {
					res.write(frame);
				} catch {
					streams.delete(res);
				}
			}
			if (streams.size === 0) {
				this._eventStreams.delete(sessionKey);
			}
		}
		return nextRevision;
	}

	clearSession(sessionKey: string): void {
		this._toolsRevisions.delete(sessionKey);
		const streams = this._eventStreams.get(sessionKey);
		if (streams) {
			this._eventStreams.delete(sessionKey);
			for (const res of streams) {
				try {
					res.end();
				} catch {
					// ignore
				}
			}
		}
	}

	async start(): Promise<void> {
		if (this._server) {
			return;
		}
		const server = http.createServer((req, res) => {
			void this._handleHttpRequest(req, res);
		});
		await new Promise<void>((resolve, reject) => {
			server.once('error', reject);
			server.listen(0, '127.0.0.1', () => {
				server.off('error', reject);
				const addr = server.address();
				if (addr && typeof addr === 'object') {
					this._port = addr.port;
				}
				this._server = server;
				resolve();
			});
		});
		this._logService.info(`[AntigravityClientToolBridge] Listening on http://127.0.0.1:${this._port}`);
	}

	buildMcpServerSpec(sessionKey: string): AcpMcpServerSpec | undefined {
		if (!this._server || this._port === 0) {
			return undefined;
		}
		const bridgeScript = FileAccess.asFileUri('vs/platform/agentHost/node/antigravityMcpBridge.js').fsPath;
		if (!fs.existsSync(bridgeScript)) {
			this._logService.warn(`[AntigravityClientToolBridge] MCP bridge script not found at ${bridgeScript}`);
			return undefined;
		}
		return {
			name: VSCODE_MCP_SERVER_NAME,
			command: process.execPath,
			args: [bridgeScript],
			env: [
				{ name: 'ELECTRON_RUN_AS_NODE', value: '1' },
				{ name: 'VSCODE_AGY_BRIDGE_URL', value: `http://127.0.0.1:${this._port}` },
				{ name: 'VSCODE_AGY_BRIDGE_TOKEN', value: this._token },
				{ name: 'VSCODE_AGY_SESSION_KEY', value: sessionKey },
			],
		};
	}

	private async _handleHttpRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
		const auth = req.headers.authorization;
		if (auth !== `Bearer ${this._token}`) {
			this._sendJson(res, 401, { error: 'Unauthorized' });
			return;
		}

		const url = new URL(req.url ?? '/', `http://127.0.0.1:${this._port}`);
		const match = /^\/sessions\/([^/]+)\/(tools|call|events)$/.exec(url.pathname);
		if (!match) {
			this._sendJson(res, 404, { error: 'Not found' });
			return;
		}
		const sessionKey = decodeURIComponent(match[1]);
		const endpoint = match[2];

		if (req.method === 'GET' && endpoint === 'events') {
			res.writeHead(200, {
				'Content-Type': 'text/event-stream',
				'Cache-Control': 'no-cache',
				Connection: 'keep-alive',
			});
			res.flushHeaders?.();
			let streams = this._eventStreams.get(sessionKey);
			if (!streams) {
				streams = new Set();
				this._eventStreams.set(sessionKey, streams);
			}
			streams.add(res);
			const cleanup = () => {
				const set = this._eventStreams.get(sessionKey);
				if (set) {
					set.delete(res);
					if (set.size === 0) {
						this._eventStreams.delete(sessionKey);
					}
				}
			};
			req.on('close', cleanup);
			res.on('close', cleanup);
			res.on('error', cleanup);
			// Publish the current revision immediately so any tool update that raced
			// between `tools/list` and `/events` subscription is never missed.
			res.write(`event: revision\ndata: ${this.getToolsRevision(sessionKey)}\n\n`);
			return;
		}

		if (req.method === 'GET' && endpoint === 'tools') {
			const revision = this.getToolsRevision(sessionKey);
			const rawTools = this._delegate.listTools(sessionKey);
			const tools: McpToolDefinition[] = rawTools.map((t) => ({
				name: t.name,
				description: t.description ?? '',
				inputSchema: sanitizeSchemaNode(t.inputSchema, true),
			}));
			this._sendJson(res, 200, { tools, revision });
			return;
		}

		if (req.method === 'POST' && endpoint === 'call') {
			try {
				const body = await this._readJsonBody(req);
				const name = typeof body.name === 'string' ? body.name : '';
				const args =
					body.arguments && typeof body.arguments === 'object' && !Array.isArray(body.arguments)
						? (body.arguments as Record<string, unknown>)
						: {};
				if (!name) {
					this._sendJson(res, 400, { error: 'Missing tool name' });
					return;
				}
				const result = await this._delegate.invokeTool(sessionKey, name, args);
				this._sendJson(res, 200, toolCallResultToMcpResult(result));
			} catch (err) {
				this._sendJson(res, 200, {
					content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }],
					isError: true,
				});
			}
			return;
		}

		this._sendJson(res, 405, { error: 'Method not allowed' });
	}

	private _readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
		return new Promise((resolve, reject) => {
			let data = '';
			req.setEncoding('utf8');
			req.on('data', (chunk) => {
				data += chunk;
			});
			req.on('end', () => {
				try {
					resolve((data ? JSON.parse(data) : {}) as Record<string, unknown>);
				} catch (err) {
					reject(err);
				}
			});
			req.on('error', reject);
		});
	}

	private _sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
		const body = JSON.stringify(payload);
		res.writeHead(status, {
			'Content-Type': 'application/json',
			'Content-Length': Buffer.byteLength(body),
		});
		res.end(body);
	}

	override dispose(): void {
		for (const streams of this._eventStreams.values()) {
			for (const res of streams) {
				try {
					res.end();
				} catch {
					// ignore
				}
			}
		}
		this._eventStreams.clear();
		this._toolsRevisions.clear();
		if (this._server) {
			try {
				this._server.close();
			} catch {
				// ignore
			}
			this._server = undefined;
		}
		super.dispose();
	}
}

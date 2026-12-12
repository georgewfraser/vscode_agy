/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { basename } from '../../../../base/common/resources.js';
import { URI } from '../../../../base/common/uri.js';
import {
	MessageAttachmentKind,
	type MessageAttachment,
	type TextSelection,
} from '../../common/state/protocol/state.js';
import type { AcpPromptContentBlock } from './acpClient.js';

const VSCODE_CONTEXT_SCHEME = 'vscode-context';
const ACP_RESOURCE_REPLAY_RE = /^\n?Content of (vscode-context:\/\/[^\n]+):\n([\s\S]*)$/;

function isTextualContentType(contentType: string): boolean {
	const type = contentType.toLowerCase().split(';', 1)[0].trim();
	return type.startsWith('text/')
		|| type === 'application/json'
		|| type === 'application/xml'
		|| type === 'application/javascript'
		|| type === 'application/typescript'
		|| type.endsWith('+json')
		|| type.endsWith('+xml');
}

function buildContextUri(kind: 'simple' | 'selection' | 'embedded', params: Record<string, string | undefined>): string {
	const search = new URLSearchParams();
	for (const [key, value] of Object.entries(params)) {
		if (value !== undefined && value.length > 0) {
			search.set(key, value);
		}
	}
	const query = search.toString();
	return `${VSCODE_CONTEXT_SCHEME}://${kind}${query ? `?${query}` : ''}`;
}

/**
 * Build ACP `session/prompt` content blocks from a VS Code turn prompt and its
 * protocol attachments.
 *
 * The user's prompt stays isolated in the primary `{ type: 'text' }` block,
 * while VS Code attachments (including ambient `displayKind: 'workspace'`
 * items like Browser Pages, explicit file/selection refs, pastes, and images)
 * are sent as native ACP `resource`, `resource_link`, or `image` blocks.
 *
 * On `session/load` replay, `agy acp` emits each block as a separate
 * `user_message_chunk`, keeping `Turn.message.text` strictly equal to what the
 * user typed while restoring structured `Turn.message.attachments`.
 */
export function buildAntigravityPromptBlocks(
	prompt: string,
	attachments: readonly MessageAttachment[] | undefined,
): AcpPromptContentBlock[] {
	const blocks: AcpPromptContentBlock[] = [{ type: 'text', text: prompt }];

	if (!attachments?.length) {
		return blocks;
	}

	for (const att of attachments) {
		if (att.type === MessageAttachmentKind.EmbeddedResource) {
			if (att.contentType?.startsWith('image/') && att.data) {
				blocks.push({
					type: 'image',
					data: att.data,
					mimeType: att.contentType,
				});
			} else if (att.contentType && isTextualContentType(att.contentType) && att.data) {
				let decoded: string;
				try {
					decoded = Buffer.from(att.data, 'base64').toString('utf8');
				} catch {
					continue;
				}
				if (decoded.length > 0) {
					blocks.push({
						type: 'resource',
						resource: {
							uri: buildContextUri('embedded', { label: att.label }),
							mimeType: att.contentType,
							text: decoded,
						},
					});
				}
			}
		} else if (att.type === MessageAttachmentKind.Resource) {
			if (att.displayKind === 'skill') {
				continue;
			}
			const uriStr = typeof att.uri === 'string' ? att.uri : String(att.uri);
			const parsed = URI.parse(uriStr);
			const label = att.label || basename(parsed) || uriStr;
			const range = att.selection?.range;
			if (range) {
				const endLine = range.end.character === 0 && range.end.line > range.start.line
					? range.end.line - 1
					: range.end.line;
				const displayPath = parsed.scheme === 'file' ? parsed.fsPath : uriStr;
				const lineSuffix = range.start.line === endLine
					? `(line ${range.start.line + 1})`
					: `(lines ${range.start.line + 1}-${endLine + 1})`;
				blocks.push({
					type: 'resource',
					resource: {
						uri: buildContextUri('selection', {
							uri: parsed.toString(),
							label,
							startLine: String(range.start.line),
							endLine: String(endLine),
						}),
						mimeType: 'text/plain',
						text: `Attached file: ${displayPath} ${lineSuffix}`,
					},
				});
			} else {
				blocks.push({
					type: 'resource_link',
					uri: parsed.toString(),
					name: label,
					...(att.contentType ? { mimeType: att.contentType } : {}),
				});
			}
		} else if (att.type === MessageAttachmentKind.Simple && att.modelRepresentation) {
			blocks.push({
				type: 'resource',
				resource: {
					uri: buildContextUri('simple', {
						label: att.label,
						displayKind: att.displayKind,
					}),
					mimeType: 'text/plain',
					text: att.modelRepresentation,
				},
			});
		}
	}

	return blocks;
}

export interface IParsedReplayedUserChunk {
	readonly text?: string;
	readonly attachment?: MessageAttachment;
}

function parseContextResourceChunk(uriString: string, body: string): MessageAttachment | undefined {
	let parsed: URL;
	try {
		parsed = new URL(uriString);
	} catch {
		return undefined;
	}
	if (parsed.protocol !== `${VSCODE_CONTEXT_SCHEME}:`) {
		return undefined;
	}
	const kind = parsed.hostname;
	const params = parsed.searchParams;

	if (kind === 'simple') {
		const label = params.get('label') ?? '';
		const displayKind = params.get('displayKind') ?? undefined;
		return {
			type: MessageAttachmentKind.Simple,
			label,
			modelRepresentation: body,
			...(displayKind ? { displayKind } : {}),
		};
	}

	if (kind === 'selection') {
		const targetUri = params.get('uri');
		if (!targetUri) {
			return undefined;
		}
		const label = params.get('label') ?? (basename(URI.parse(targetUri)) || targetUri);
		const startLine = Number(params.get('startLine'));
		const endLine = Number(params.get('endLine'));
		let selection: TextSelection | undefined;
		if (Number.isInteger(startLine) && startLine >= 0) {
			const safeEnd = Number.isInteger(endLine) && endLine >= startLine ? endLine : startLine;
			selection = {
				range: {
					start: { line: startLine, character: 0 },
					end: { line: safeEnd, character: 0 },
				},
			};
		}
		return {
			type: MessageAttachmentKind.Resource,
			uri: targetUri,
			label,
			displayKind: selection ? 'selection' : 'document',
			...(selection ? { selection } : {}),
		};
	}

	if (kind === 'embedded') {
		const label = params.get('label') ?? 'attachment';
		return {
			type: MessageAttachmentKind.Simple,
			label,
			modelRepresentation: body,
		};
	}

	return undefined;
}

/**
 * Classifies one replayed ACP `user_message_chunk` update as either user prompt
 * text or a structured protocol attachment originally sent via a `resource` or
 * `resource_link` content block.
 */
export function parseReplayedUserChunk(update: Record<string, unknown>): IParsedReplayedUserChunk {
	const content = update.content;
	if (content && typeof content === 'object') {
		const record = content as Record<string, unknown>;
		if (record.type === 'resource_link' && typeof record.uri === 'string') {
			const uriStr = record.uri;
			const name = typeof record.name === 'string' && record.name.length > 0
				? record.name
				: (basename(URI.parse(uriStr)) || uriStr);
			return {
				attachment: {
					type: MessageAttachmentKind.Resource,
					uri: uriStr,
					label: name,
					displayKind: 'document',
				},
			};
		}
		if (record.type === 'resource' && record.resource && typeof record.resource === 'object') {
			const res = record.resource as Record<string, unknown>;
			if (typeof res.uri === 'string' && typeof res.text === 'string') {
				const attachment = parseContextResourceChunk(res.uri, res.text);
				if (attachment) {
					return { attachment };
				}
			}
			return {};
		}
		if (record.type === 'text' && typeof record.text === 'string') {
			const match = ACP_RESOURCE_REPLAY_RE.exec(record.text);
			if (match) {
				const rawBody = match[2];
				const body = rawBody.endsWith('\n') ? rawBody.slice(0, -1) : rawBody;
				const attachment = parseContextResourceChunk(match[1], body);
				if (attachment) {
					return { attachment };
				}
			}
			return { text: record.text };
		}
		if (typeof record.text === 'string') {
			return { text: record.text };
		}
	}
	if (typeof content === 'string') {
		return { text: content };
	}
	if (typeof update.text === 'string') {
		return { text: update.text };
	}
	return {};
}

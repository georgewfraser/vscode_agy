/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Emitter } from '../../../../base/common/event.js';
import { Disposable } from '../../../../base/common/lifecycle.js';
import { observableValue } from '../../../../base/common/observable.js';
import { basename } from '../../../../base/common/resources.js';
import { URI } from '../../../../base/common/uri.js';
import { generateUuid } from '../../../../base/common/uuid.js';
import { localize } from '../../../../nls.js';
import { INativeEnvironmentService } from '../../../environment/common/environment.js';
import { IInstantiationService } from '../../../instantiation/common/instantiation.js';
import { ILogService } from '../../../log/common/log.js';
import {
	AgentPermissionKind,
	AgentSession,
	resolveAgentChatContext,
	type AgentChatMigrationResult,
	type AgentChatOperationContext,
	type AgentSignal,
	type IActiveClient,
	type IAgent,
	type IAgentChatConfigCompletionsParams,
	type IAgentChatContext,
	type IAgentChatMetadata,
	type IAgentChats,
	type IAgentCreateChatOptions,
	type IAgentCreateChatResult,
	type IAgentDescriptor,
	type IAgentDiscoveredChat,
	type IAgentListedChat,
	type IAgentMaterializeChatEvent,
	type IAgentModelInfo,
	type IAgentPermissionResponseContext,
	type IAgentResolveChatConfigParams,
} from '../../common/agent.js';
import { createSchema, platformSessionSchema, schemaProperty } from '../../common/agentHostSchema.js';
import { getReasoningEffortDescription, getReasoningEffortLabel, ReasoningEffortConfigKey } from '../../common/reasoningEffort.js';
import { SessionConfigKey, type AutoApproveLevel, type SessionMode } from '../../common/sessionConfigKeys.js';
import type { ResolveSessionConfigResult, SessionConfigCompletionsResult } from '../../common/state/protocol/commands.js';
import {
	ChatInputAnswerState,
	ChatInputAnswerValueKind,
	ChatInputQuestionKind,
	ChatInputResponseKind,
	ConfirmationOptionKind,
	ToolCallConfirmationReason,
	ToolCallContributorKind,
	ToolCallStatus,
	type ChatInputOption,
	type ChatInputQuestion,
	type ChatInputRequest,
	type ConfigSchema,
	type MessageAttachment,
	type ModelSelection,
	type ProtectedResourceMetadata,
	type ToolCallPendingConfirmationState,
	type ToolCallResult,
	type ToolDefinition,
} from '../../common/state/protocol/state.js';
import { ActionType, type ChatAction, type SessionAction } from '../../common/state/sessionActions.js';
import {
	createErrorResponsePart,
	ResponsePartKind,
	SessionStatus,
	ToolResultContentType,
	TurnState,
	withSessionStatusFlag,
	type ChatInputAnswer,
	type ClientPluginCustomization,
	type Customization,
	type PendingMessage,
	type ResponsePart,
	type ToolResultContent,
	type ToolResultFileEditContent,
	type Turn,
} from '../../common/state/sessionState.js';
import { IAgentConfigurationService } from '../agentConfigurationService.js';
import { FileEditTracker } from '../shared/fileEditTracker.js';
import {
	AntigravityAcpClient,
	resolveAgyExecutable,
	spawnAgyAcp,
	transportFromChildProcess,
	type AcpModeEntry,
	type AcpModelEntry,
	type AcpPromptContentBlock,
	type AcpPromptResult,
	type AcpRequestPermissionParams,
	type AcpSessionNewResult,
	type AcpSessionUpdateParams,
} from './acpClient.js';
import {
	AntigravityClientToolBridge,
	isBridgedVsCodeToolName,
	stripVsCodeMcpPrefix,
	type AcpMcpServerSpec,
} from './antigravityClientToolBridge.js';
import {
	buildAntigravityPromptBlocks,
	parseReplayedUserChunk,
} from './antigravityPromptContext.js';

export const ANTIGRAVITY_PROVIDER_ID = 'antigravity';
const DEFAULT_MODEL_ID = 'antigravity-default';

const EFFORT_SUFFIX_RE = /-(low|medium|high|xhigh|max)$/i;
const EFFORT_ORDER = ['low', 'medium', 'high', 'xhigh', 'max'];
const RECOMMENDED_PREFIX_RE = /^\(Recommended\)\s*/i;

const FILE_EDIT_TOOL_NAMES = new Set([
	'edit_file',
	'write_file',
	'write_to_file',
	'replace_file_content',
	'multi_replace_file_content',
]);

const SHELL_TOOL_NAMES = new Set([
	'run_command',
	'bash',
	'shell',
	'terminal',
]);

interface AgyCliSettings {
	readonly agentMode?: string;
	readonly toolPermission?: string;
}

interface CachedAntigravityCatalog {
	readonly version: 1;
	readonly updatedAt: number;
	readonly models: readonly AcpModelEntry[];
	readonly currentModelId?: string;
	readonly modes?: readonly AcpModeEntry[];
	readonly currentModeId?: string;
}

const MODEL_CACHE_FILENAME = 'antigravity-model-cache.json';

function readAgyCliSettings(
	settingsPath = path.join(os.homedir(), '.gemini', 'antigravity-cli', 'settings.json'),
): AgyCliSettings {
	try {
		const raw = fs.readFileSync(settingsPath, 'utf-8');
		const parsed = JSON.parse(raw) as Record<string, unknown>;
		if (!parsed || typeof parsed !== 'object') {
			return {};
		}
		return {
			agentMode: typeof parsed.agentMode === 'string' ? parsed.agentMode : undefined,
			toolPermission: typeof parsed.toolPermission === 'string' ? parsed.toolPermission : undefined,
		};
	} catch {
		return {};
	}
}

function resolveDefaultMode(agySettings: AgyCliSettings, currentAcpModeId?: string): SessionMode {
	if (agySettings.agentMode === 'plan' || currentAcpModeId === 'plan') {
		return 'plan';
	}
	return 'interactive';
}

function resolveDefaultAutoApprove(
	agySettings: AgyCliSettings,
	availableModes?: readonly AcpModeEntry[],
	currentAcpModeId?: string,
): AutoApproveLevel {
	const autoAvailable = !availableModes || availableModes.length === 0 || availableModes.some((m) => m.id === 'auto');
	if (agySettings.toolPermission === 'always-proceed') {
		return 'autoApprove';
	}
	if (agySettings.toolPermission === 'strict') {
		return 'default';
	}
	if (agySettings.agentMode === 'auto') {
		return autoAvailable ? 'assisted' : 'default';
	}
	if (agySettings.agentMode === '' || agySettings.agentMode === 'default' || agySettings.agentMode === 'accept-edits') {
		return 'default';
	}
	if (currentAcpModeId === 'auto' && autoAvailable) {
		return 'assisted';
	}
	return autoAvailable ? 'assisted' : 'default';
}

function resolveAcpModeIdForTurn(
	mode: SessionMode,
	autoApprove: AutoApproveLevel,
	availableModes: readonly AcpModeEntry[],
): string {
	const ids = new Set(availableModes.map((m) => m.id));
	const hasModes = ids.size > 0;
	if (mode === 'plan') {
		return !hasModes || ids.has('plan') ? 'plan' : (availableModes[0]?.id ?? 'default');
	}
	if (autoApprove === 'assisted') {
		if (!hasModes || ids.has('auto')) {
			return 'auto';
		}
		return ids.has('default') ? 'default' : (availableModes[0]?.id ?? 'default');
	}
	if (autoApprove === 'autoApprove') {
		if (ids.has('accept-edits')) {
			return 'accept-edits';
		}
		return !hasModes || ids.has('default') ? 'default' : (availableModes[0]?.id ?? 'default');
	}
	return !hasModes || ids.has('default') ? 'default' : (availableModes[0]?.id ?? 'default');
}

interface ParsedQuestion {
	readonly question: string;
	readonly options: readonly string[];
	readonly isMultiSelect: boolean;
}

interface PendingPermission {
	resolve(approved: boolean): void;
}

interface PendingUserInput {
	resolve(result: { response: ChatInputResponseKind; answers?: Record<string, ChatInputAnswer> }): void;
}

interface PendingClientToolCall {
	resolve(result: ToolCallResult): void;
	reject(err: Error): void;
}

interface ActiveTurnState {
	turnId: string;
	startedAt: number;
	readonly autoApprove: AutoApproveLevel;
	textPartId: string | undefined;
	reasoningPartId: string | undefined;
	partCounter: number;
	aborted: boolean;
	readonly steeringQueue: PendingMessage[];
	steeringCancelSent: boolean;
	readonly inFlightToolIds: Set<string>;
	readonly startedToolIds: Set<string>;
	readonly suppressedToolIds: Set<string>;
	readonly toolNames: Map<string, string>;
	readonly toolInputs: Map<string, unknown>;
	readonly toolEditPaths: Map<string, string>;
	readonly editTrackPromises: Map<string, Promise<void>>;
	pendingQuestions?: { readonly toolCallId: string; readonly questions: readonly ParsedQuestion[] };
	readonly handledQuestionIds: Set<string>;
	suppressPostQuestionMarkdown: boolean;
}

interface ActiveClientSlot {
	readonly clientId: string;
	readonly displayName?: string;
	tools: readonly ToolDefinition[];
	customizations: readonly ClientPluginCustomization[];
}

interface AntigravityChatEntry {
	readonly chatUri: URI;
	readonly chatKey: string;
	ownerSession: URI;
	storageUri: URI;
	workingDirectory: URI;
	additionalDirectories: readonly URI[];
	acpSessionId: string | undefined;
	currentModelId: string | undefined;
	currentModeId: string | undefined;
	selectedModel: ModelSelection | undefined;
	readonly createdAt: number;
	modifiedAt: number;
	readonly activeClients: Map<string, ActiveClientSlot>;
	clientToolsSignature: string;
	readonly fileEditTracker: FileEditTracker;
	activeTurn: ActiveTurnState | undefined;
	replayingHistory: boolean;
	readonly pendingClientTools: Map<string, PendingClientToolCall>;
	readonly earlyClientToolResults: Map<string, ToolCallResult>;
}

interface PersistedProviderData {
	readonly acpSessionId?: string;
	readonly cwd?: string;
}

interface AcpSessionListEntry {
	readonly sessionId: string;
	readonly cwd?: string;
	readonly title?: string;
	readonly updatedAt?: string;
}

interface AcpSessionListResult {
	readonly sessions?: readonly AcpSessionListEntry[];
	readonly nextCursor?: string;
}

function extractText(update: Record<string, unknown>): string {
	if (typeof update.content === 'string') {
		return update.content;
	}
	if (update.content && typeof update.content === 'object') {
		const text = (update.content as Record<string, unknown>).text;
		if (typeof text === 'string') {
			return text;
		}
	}
	return typeof update.text === 'string' ? update.text : '';
}

function formatToolName(rawName: string | undefined, kind: string | undefined): string {
	const normalized = rawName && isBridgedVsCodeToolName(rawName)
		? stripVsCodeMcpPrefix(rawName)
		: rawName;
	const name = normalized ?? kind ?? 'Tool';
	switch (name) {
		case 'read_file':
			return 'Read File';
		case 'write_file':
		case 'write_to_file':
			return 'Write File';
		case 'edit_file':
		case 'replace_file_content':
		case 'multi_replace_file_content':
			return 'Edit File';
		case 'run_command':
			return 'Run Command';
		case 'grep_search':
		case 'find_by_name':
		case 'list_dir':
			return 'Search Workspace';
		case 'search_web':
			return 'Web Search';
		default:
			return name.replace(/[_-]+/g, ' ').replace(/\b\w/g, (ch) => ch.toUpperCase());
	}
}

function extractTargetPath(rawInput: unknown, workingDirectory: string): string | undefined {
	if (!rawInput || typeof rawInput !== 'object') {
		return undefined;
	}
	const obj = rawInput as Record<string, unknown>;
	for (const key of ['Path', 'path', 'TargetFile', 'targetFile', 'file_path', 'filePath', 'AbsolutePath']) {
		const val = obj[key];
		if (typeof val === 'string' && val.trim().length > 0) {
			return path.isAbsolute(val) ? val : path.resolve(workingDirectory, val);
		}
	}
	return undefined;
}

function extractShellCommand(rawInput: unknown): string | undefined {
	if (!rawInput || typeof rawInput !== 'object') {
		return undefined;
	}
	const obj = rawInput as Record<string, unknown>;
	for (const key of ['CommandLine', 'command', 'cmd']) {
		if (typeof obj[key] === 'string' && obj[key].trim().length > 0) {
			return obj[key];
		}
	}
	return undefined;
}

function formatToolInput(raw: unknown): string | undefined {
	if (raw === undefined || raw === null) {
		return undefined;
	}
	if (typeof raw === 'string') {
		return raw;
	}
	if (typeof raw === 'object') {
		const obj = raw as Record<string, unknown>;
		for (const key of ['CommandLine', 'command', 'Path', 'path', 'TargetFile']) {
			if (typeof obj[key] === 'string') {
				return obj[key];
			}
		}
		try {
			const json = JSON.stringify(raw, null, 2);
			return json.length > 4000 ? `${json.slice(0, 4000)}\n…` : json;
		} catch {
			return String(raw);
		}
	}
	return String(raw);
}

function extractToolOutputText(update: Record<string, unknown>): string {
	const chunks: string[] = [];
	if (typeof update.rawOutput === 'string' && update.rawOutput.length > 0) {
		chunks.push(update.rawOutput);
	} else if (update.rawOutput && typeof update.rawOutput === 'object') {
		const obj = update.rawOutput as Record<string, unknown>;
		if (typeof obj.output === 'string' && obj.output.length > 0) {
			chunks.push(obj.output);
		} else if (typeof obj.content === 'string' && obj.content.length > 0) {
			chunks.push(obj.content);
		} else if (typeof obj.stdout === 'string' && obj.stdout.length > 0) {
			chunks.push(obj.stdout);
		}
	}
	if (Array.isArray(update.content)) {
		for (const item of update.content) {
			if (item && typeof item === 'object') {
				const rec = item as Record<string, unknown>;
				if (rec.type === 'content' && rec.content && typeof rec.content === 'object') {
					const inner = rec.content as Record<string, unknown>;
					if (typeof inner.text === 'string' && inner.text.length > 0) {
						chunks.push(inner.text);
					}
				} else if (typeof rec.text === 'string' && rec.text.length > 0) {
					chunks.push(rec.text);
				}
			}
		}
	}
	return chunks.join('\n').trim();
}

function parseQuestions(rawInput: unknown): ParsedQuestion[] | undefined {
	if (!rawInput || typeof rawInput !== 'object') {
		return undefined;
	}
	const obj = rawInput as Record<string, unknown>;
	if (!Array.isArray(obj.questions) || obj.questions.length === 0) {
		return undefined;
	}
	const out: ParsedQuestion[] = [];
	for (const item of obj.questions) {
		if (!item || typeof item !== 'object') {
			continue;
		}
		const q = item as Record<string, unknown>;
		const question = typeof q.question === 'string' ? q.question.trim() : '';
		if (!question) {
			continue;
		}
		const options: string[] = [];
		if (Array.isArray(q.options)) {
			for (const opt of q.options) {
				if (typeof opt === 'string' && opt.trim().length > 0) {
					options.push(opt.trim());
				} else if (opt && typeof opt === 'object' && typeof (opt as Record<string, unknown>).label === 'string') {
					const label = ((opt as Record<string, unknown>).label as string).trim();
					if (label) {
						options.push(label);
					}
				}
			}
		}
		out.push({
			question,
			options,
			isMultiSelect: Boolean(q.is_multi_select ?? q.multiSelect),
		});
	}
	return out.length > 0 ? out : undefined;
}

function formatPlanMarkdown(entries: unknown): string | undefined {
	if (!Array.isArray(entries) || entries.length === 0) {
		return undefined;
	}
	const lines: string[] = [];
	for (const item of entries) {
		if (!item || typeof item !== 'object') {
			continue;
		}
		const step = item as Record<string, unknown>;
		const title = typeof step.title === 'string' ? step.title.trim()
			: typeof step.content === 'string' ? step.content.trim()
				: '';
		if (!title) {
			continue;
		}
		const status = typeof step.status === 'string' ? step.status.toLowerCase() : 'pending';
		if (status === 'done' || status === 'completed') {
			lines.push(`- [x] ${title}`);
		} else if (status === 'in_progress' || status === 'in-progress') {
			lines.push(`- [ ] **${title}** *(in progress)*`);
		} else {
			lines.push(`- [ ] ${title}`);
		}
	}
	return lines.length > 0 ? lines.join('\n') : undefined;
}

function inferPermissionKind(toolName: string | undefined, kind: string | undefined): AgentPermissionKind {
	const name = (toolName ?? kind ?? '').toLowerCase();
	if (SHELL_TOOL_NAMES.has(name) || name.includes('command') || name.includes('exec') || name.includes('shell')) {
		return AgentPermissionKind.Shell;
	}
	if (FILE_EDIT_TOOL_NAMES.has(name) || name.includes('write') || name.includes('edit') || name.includes('delete')) {
		return AgentPermissionKind.Write;
	}
	if (name.includes('read') || name.includes('list') || name.includes('grep') || name.includes('find')) {
		return AgentPermissionKind.Read;
	}
	if (name.includes('web') || name.includes('url') || name.includes('http')) {
		return AgentPermissionKind.Url;
	}
	if (name.startsWith('mcp_')) {
		return AgentPermissionKind.Mcp;
	}
	return AgentPermissionKind.CustomTool;
}

function buildToolMeta(toolName: string | undefined, kind: string | undefined): Record<string, unknown> | undefined {
	const name = (toolName ?? kind ?? '').toLowerCase();
	if (SHELL_TOOL_NAMES.has(name)) {
		return { toolKind: 'terminal' };
	}
	return undefined;
}

function formatChatInputAnswer(answer: ChatInputAnswer | undefined): string {
	if (!answer || answer.state !== ChatInputAnswerState.Answered || !answer.value) {
		return '';
	}
	const val = answer.value;
	switch (val.kind) {
		case ChatInputAnswerValueKind.Text:
			return val.value.trim();
		case ChatInputAnswerValueKind.Number:
			return String(val.value);
		case ChatInputAnswerValueKind.Boolean:
			return val.value ? 'Yes' : 'No';
		case ChatInputAnswerValueKind.Selected: {
			const parts = [val.value, ...(val.freeformValues ?? [])].map((s) => s.trim()).filter(Boolean);
			return parts.join(', ');
		}
		case ChatInputAnswerValueKind.SelectedMany: {
			const parts = [...val.value, ...(val.freeformValues ?? [])].map((s) => s.trim()).filter(Boolean);
			return parts.join(', ');
		}
		default:
			return '';
	}
}

export class AntigravityAgent extends Disposable implements IAgent {
	readonly id = ANTIGRAVITY_PROVIDER_ID;
	readonly agentHostCapabilities = {
		workspaceConversion: true,
	} as const;

	private readonly _onDidChatProgress = this._register(new Emitter<AgentSignal>());
	readonly onDidChatProgress = this._onDidChatProgress.event;

	private readonly _onDidMaterializeChat = this._register(new Emitter<IAgentMaterializeChatEvent>());
	readonly onDidMaterializeChat = this._onDidMaterializeChat.event;

	private readonly _onDidChangeChatData = this._register(new Emitter<{ readonly chat: URI; readonly providerData: string }>());
	readonly onDidChangeChatData = this._onDidChangeChatData.event;

	private readonly _onDidSpawnChat = this._register(new Emitter<never>());
	readonly onDidSpawnChat = this._onDidSpawnChat.event;

	private readonly _onDidDiscoverChats = this._register(new Emitter<readonly IAgentDiscoveredChat[]>());
	readonly onDidDiscoverChats = this._onDidDiscoverChats.event;

	private readonly _models = observableValue<readonly IAgentModelInfo[]>(this, []);
	readonly models = this._models;

	private _client: AntigravityAcpClient | undefined;
	private _connectPromise: Promise<AntigravityAcpClient> | undefined;
	private _availableModes: AcpModeEntry[] = [
		{ id: 'default', name: 'Default' },
		{ id: 'accept-edits', name: 'Accept Edits' },
		{ id: 'auto', name: 'Auto' },
		{ id: 'plan', name: 'Plan' },
	];
	private _defaultAcpModeId: string | undefined;
	private _defaultAcpModelId: string | undefined;
	private _catalogLoaded = false;
	private _catalogPromise: Promise<void> | undefined;

	private readonly _chats = new Map<string, AntigravityChatEntry>();
	private readonly _chatsByAcpId = new Map<string, AntigravityChatEntry>();
	private readonly _acpSessionsById = new Map<string, AcpSessionListEntry>();
	private readonly _discoveredFingerprints = new Map<string, string>();
	private readonly _replayCollectors = new Map<string, Array<Record<string, unknown> & { readonly sessionUpdate: string }>>();
	private readonly _loadMessagesInFlight = new Map<string, Promise<readonly Turn[]>>();
	private readonly _pendingPermissions = new Map<string, PendingPermission>();
	private readonly _pendingUserInputs = new Map<string, PendingUserInput>();
	private readonly _clientToolBridge: AntigravityClientToolBridge;
	private _bridgeStartPromise: Promise<void> | undefined;
	private _discoveryInterval: ReturnType<typeof setInterval> | undefined;
	private _discoveryInFlight: Promise<void> | undefined;

	private readonly _environmentService: INativeEnvironmentService | undefined;

	constructor(
		@ILogService private readonly _logService: ILogService,
		@IAgentConfigurationService private readonly _configurationService: IAgentConfigurationService,
		@IInstantiationService private readonly _instantiationService: IInstantiationService,
	) {
		super();
		try {
			this._environmentService = this._instantiationService.invokeFunction(
				(accessor) => accessor.get(INativeEnvironmentService),
			);
		} catch {
			this._environmentService = undefined;
		}
		this._clientToolBridge = this._register(new AntigravityClientToolBridge(
			{
				listTools: (sessionKey) => this._listClientToolsForChat(sessionKey),
				invokeTool: (sessionKey, name, args) => this._invokeClientToolForChat(sessionKey, name, args),
			},
			this._logService,
		));

		// Seed immediately from disk cache if available (falling back to placeholder) so
		// pickers have real models at t=0ms while agy acp boots, then refresh live in the background.
		const cached = this._readCachedCatalog();
		if (cached && cached.models.length > 0) {
			this._defaultAcpModelId = cached.currentModelId;
			if (cached.modes?.length) {
				this._availableModes = [...cached.modes];
			}
			this._defaultAcpModeId = cached.currentModeId;
			const seededCatalog = this._buildModelCatalog(cached.models, this._defaultAcpModelId);
			this._models.set(seededCatalog, undefined);
			this._logService.info(`[Antigravity] Seeded ${seededCatalog.length} cached models (default=${this._defaultAcpModelId ?? 'none'})`);
		} else {
			this._models.set(this._buildModelCatalog([]), undefined);
		}
		void this.refreshModels();
	}

	getDescriptor(): IAgentDescriptor {
		return {
			provider: this.id,
			displayName: localize('antigravityAgent.displayName', "Antigravity"),
			description: localize('antigravityAgent.description', "Google Antigravity coding agent powered by agy acp"),
			capabilities: {
				multipleChats: { fork: true, sideChat: true },
				multipleWorkingDirectories: { immutablePrimary: true },
			},
		};
	}

	getProtectedResources(): ProtectedResourceMetadata[] {
		return [];
	}

	async authenticate(): Promise<boolean> {
		return true;
	}

	async refreshModels(): Promise<void> {
		if (this._catalogPromise) {
			return this._catalogPromise;
		}
		this._catalogPromise = this._loadCatalog().finally(() => {
			this._catalogPromise = undefined;
		});
		return this._catalogPromise;
	}

	private async _loadCatalog(): Promise<void> {
		try {
			const client = await this._ensureClient();
			const result = await client.request<AcpSessionNewResult>('session/new', {
				cwd: os.homedir(),
				mcpServers: [],
			});
			const entries = result?.models?.availableModels ?? [];
			this._defaultAcpModelId = result?.models?.currentModelId;
			if (result?.modes?.availableModes?.length) {
				this._availableModes = [...result.modes.availableModes];
			}
			this._defaultAcpModeId = result?.modes?.currentModeId;
			const catalog = this._buildModelCatalog(entries, this._defaultAcpModelId);
			this._models.set(catalog, undefined);
			this._catalogLoaded = true;
			if (entries.length > 0) {
				this._writeCachedCatalog(entries, this._defaultAcpModelId, this._availableModes, this._defaultAcpModeId);
			}
			this._logService.info(`[Antigravity] Discovered ${catalog.length} models (default=${this._defaultAcpModelId ?? 'none'})`);
			if (result?.sessionId) {
				void client.request('session/close', { sessionId: result.sessionId }).catch(() => undefined);
			}
		} catch (err) {
			this._logService.warn(`[Antigravity] Model catalog discovery failed: ${err instanceof Error ? err.message : String(err)}`);
		}
	}

	private _getModelCachePath(): string | undefined {
		const userDataPath = this._environmentService?.userDataPath;
		return userDataPath ? path.join(userDataPath, MODEL_CACHE_FILENAME) : undefined;
	}

	private _readCachedCatalog(): CachedAntigravityCatalog | undefined {
		const cachePath = this._getModelCachePath();
		if (!cachePath) {
			return undefined;
		}
		try {
			const raw = fs.readFileSync(cachePath, 'utf-8');
			const parsed = JSON.parse(raw) as Partial<CachedAntigravityCatalog>;
			if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.models)) {
				return undefined;
			}
			const models = parsed.models.filter(
				(entry): entry is AcpModelEntry =>
					Boolean(entry && typeof entry.modelId === 'string' && typeof entry.name === 'string'),
			);
			if (models.length === 0) {
				return undefined;
			}
			const modes = Array.isArray(parsed.modes)
				? parsed.modes.filter(
					(entry): entry is AcpModeEntry =>
						Boolean(entry && typeof entry.id === 'string' && typeof entry.name === 'string'),
				)
				: undefined;
			return {
				version: 1,
				updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : 0,
				models,
				currentModelId: typeof parsed.currentModelId === 'string' ? parsed.currentModelId : undefined,
				modes: modes && modes.length > 0 ? modes : undefined,
				currentModeId: typeof parsed.currentModeId === 'string' ? parsed.currentModeId : undefined,
			};
		} catch {
			return undefined;
		}
	}

	private _writeCachedCatalog(
		models: readonly AcpModelEntry[],
		currentModelId: string | undefined,
		modes: readonly AcpModeEntry[],
		currentModeId: string | undefined,
	): void {
		const cachePath = this._getModelCachePath();
		if (!cachePath || models.length === 0) {
			return;
		}
		try {
			fs.mkdirSync(path.dirname(cachePath), { recursive: true });
			const payload: CachedAntigravityCatalog = {
				version: 1,
				updatedAt: Date.now(),
				models,
				currentModelId,
				modes,
				currentModeId,
			};
			const tmpPath = `${cachePath}.tmp.${process.pid}`;
			fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2), 'utf-8');
			fs.renameSync(tmpPath, cachePath);
		} catch (err) {
			this._logService.trace(`[Antigravity] Failed to write model catalog cache: ${err instanceof Error ? err.message : String(err)}`);
		}
	}

	private _buildModelCatalog(entries: readonly AcpModelEntry[], defaultModelId?: string): IAgentModelInfo[] {
		const familyMap = new Map<string, { baseId: string; name: string; efforts: Set<string> }>();
		for (const entry of entries) {
			const match = EFFORT_SUFFIX_RE.exec(entry.modelId);
			const baseId = match ? entry.modelId.slice(0, -match[0].length) : entry.modelId;
			const effort = match ? match[1].toLowerCase() : undefined;
			const name = entry.name.replace(/\s*\((Low|Medium|High|XHigh|Max)\)\s*$/i, '').trim() || baseId;
			let group = familyMap.get(baseId);
			if (!group) {
				group = { baseId, name, efforts: new Set() };
				familyMap.set(baseId, group);
			}
			if (effort) {
				group.efforts.add(effort);
			}
		}

		const defaultConcrete = defaultModelId ?? entries[0]?.modelId;
		const defaultMatch = defaultConcrete ? EFFORT_SUFFIX_RE.exec(defaultConcrete) : null;
		const defaultBaseId = defaultConcrete
			? (defaultMatch ? defaultConcrete.slice(0, -defaultMatch[0].length) : defaultConcrete)
			: undefined;

		const models: IAgentModelInfo[] = [];
		for (const group of familyMap.values()) {
			const efforts = [...group.efforts].sort((a, b) => EFFORT_ORDER.indexOf(a) - EFFORT_ORDER.indexOf(b));
			const isDefault = group.baseId === defaultBaseId;
			const defaultEffort = isDefault && defaultMatch
				? defaultMatch[1].toLowerCase()
				: efforts.includes('medium')
					? 'medium'
					: efforts.includes('high')
						? 'high'
						: efforts[0];

			let configSchema: ConfigSchema | undefined;
			if (efforts.length > 0) {
				configSchema = {
					type: 'object',
					properties: {
						[ReasoningEffortConfigKey]: {
							type: 'string',
							title: localize('antigravity.modelThinkingLevel.title', "Effort Level"),
							description: localize('antigravity.modelThinkingLevel.description', "Controls how much reasoning effort Antigravity uses."),
							default: defaultEffort,
							enum: efforts,
							enumLabels: efforts.map(getReasoningEffortLabel),
							enumDescriptions: efforts.map(level => getReasoningEffortDescription(level) ?? ''),
						},
					},
				};
			}

			models.push({
				provider: this.id,
				id: group.baseId,
				name: group.name,
				maxContextWindow: 1_048_576,
				maxOutputTokens: 65_536,
				maxPromptTokens: 1_048_576,
				supportsVision: true,
				...(configSchema ? { configSchema } : {}),
			});
		}

		// Sort default model first so Agents Window picks it cleanly on first open.
		if (defaultBaseId) {
			models.sort((a, b) => (a.id === defaultBaseId ? -1 : b.id === defaultBaseId ? 1 : 0));
		}

		if (models.length === 0) {
			models.push({
				provider: this.id,
				id: DEFAULT_MODEL_ID,
				name: 'Antigravity Default',
				maxContextWindow: 1_048_576,
				maxOutputTokens: 65_536,
				maxPromptTokens: 1_048_576,
				supportsVision: true,
			});
		}
		return models;
	}

	private _resolveConcreteModelId(selection: ModelSelection | undefined): string | undefined {
		if (!selection?.id) {
			return undefined;
		}
		const requestedEffort = typeof selection.config?.[ReasoningEffortConfigKey] === 'string'
			? (selection.config[ReasoningEffortConfigKey] as string).toLowerCase()
			: undefined;

		if (selection.id === DEFAULT_MODEL_ID) {
			if (!this._defaultAcpModelId) {
				return undefined;
			}
			const defMatch = EFFORT_SUFFIX_RE.exec(this._defaultAcpModelId);
			const base = defMatch ? this._defaultAcpModelId.slice(0, -defMatch[0].length) : this._defaultAcpModelId;
			const eff = requestedEffort ?? (defMatch ? defMatch[1].toLowerCase() : undefined);
			return eff ? `${base}-${eff}` : base;
		}

		const suffixMatch = EFFORT_SUFFIX_RE.exec(selection.id);
		const base = suffixMatch ? selection.id.slice(0, -suffixMatch[0].length) : selection.id;
		let effort = requestedEffort ?? (suffixMatch ? suffixMatch[1].toLowerCase() : undefined);
		if (!effort) {
			const info = this._models.get().find((m) => m.id === base);
			const def = info?.configSchema?.properties?.[ReasoningEffortConfigKey]?.default;
			if (typeof def === 'string') {
				effort = def.toLowerCase();
			}
		}
		return effort ? `${base}-${effort}` : base;
	}

	private _buildConfigSchema() {
		const agySettings = readAgyCliSettings();
		const defaultMode = resolveDefaultMode(agySettings, this._defaultAcpModeId);
		const defaultAutoApprove = resolveDefaultAutoApprove(agySettings, this._availableModes, this._defaultAcpModeId);

		const schema = createSchema({
			[SessionConfigKey.Mode]: schemaProperty<SessionMode>({
				type: 'string',
				title: localize('antigravity.sessionConfig.mode', "Mode"),
				description: localize('antigravity.sessionConfig.modeDescription', "How Antigravity approaches this turn."),
				enum: ['interactive', 'plan'],
				enumLabels: [
					localize('antigravity.sessionConfig.mode.interactive', "Interactive"),
					localize('antigravity.sessionConfig.mode.plan', "Plan"),
				],
				enumDescriptions: [
					localize('antigravity.sessionConfig.mode.interactiveDescription', "Direct execution with tool use"),
					localize('antigravity.sessionConfig.mode.planDescription', "Design a plan before making edits"),
				],
				default: defaultMode,
				sessionMutable: true,
				chatMutable: true,
			}),
			[SessionConfigKey.AutoApprove]: schemaProperty<AutoApproveLevel>({
				type: 'string',
				title: localize('antigravity.sessionConfig.autoApprove', "Approvals"),
				description: localize('antigravity.sessionConfig.autoApproveDescription', "Antigravity tool approval preset."),
				enum: ['default', 'assisted', 'autoApprove'],
				enumLabels: [
					localize('antigravity.sessionConfig.autoApprove.default', "Request review"),
					localize('antigravity.sessionConfig.autoApprove.assisted', "Auto"),
					localize('antigravity.sessionConfig.autoApprove.bypass', "Turbo"),
				],
				enumDescriptions: [
					localize('antigravity.sessionConfig.autoApprove.defaultDescription', "Ask for approval before edits and terminal commands"),
					localize('antigravity.sessionConfig.autoApprove.assistedDescription', "Agent decides when to ask for review"),
					localize('antigravity.sessionConfig.autoApprove.bypassDescription', "Always proceed without asking for confirmation"),
				],
				default: defaultAutoApprove,
				sessionMutable: true,
				chatMutable: true,
			}),
			[SessionConfigKey.Permissions]: platformSessionSchema.definition[SessionConfigKey.Permissions],
			[SessionConfigKey.SensitiveEditLocations]: platformSessionSchema.definition[SessionConfigKey.SensitiveEditLocations],
		});

		return { schema, defaultMode, defaultAutoApprove };
	}

	async resolveChatConfig(params: IAgentResolveChatConfigParams): Promise<ResolveSessionConfigResult> {
		const { schema, defaultMode, defaultAutoApprove } = this._buildConfigSchema();
		const values = schema.validateOrDefault(params.config, {
			[SessionConfigKey.Mode]: defaultMode,
			[SessionConfigKey.AutoApprove]: defaultAutoApprove,
		});
		return {
			schema: schema.toProtocol(),
			values,
		};
	}

	getInheritedChatConfig(config: Readonly<Record<string, unknown>>): Record<string, unknown> | undefined {
		const inherited: Record<string, unknown> = {};
		for (const key of [SessionConfigKey.Mode, SessionConfigKey.AutoApprove, SessionConfigKey.Permissions]) {
			if (config[key] !== undefined) {
				inherited[key] = config[key];
			}
		}
		return Object.keys(inherited).length > 0 ? inherited : undefined;
	}

	async chatConfigCompletions(_params: IAgentChatConfigCompletionsParams): Promise<SessionConfigCompletionsResult> {
		return { items: [] };
	}

	async listChatsToMigrate(): Promise<AgentChatMigrationResult> {
		return this._listAcpChats();
	}

	async startChatDiscovery(): Promise<void> {
		if (!this._discoveryInterval && !this._store.isDisposed) {
			this._discoveryInterval = setInterval(() => {
				void this._emitDiscoveredAcpChats();
			}, 15_000);
			this._discoveryInterval.unref?.();
		}
		await this._emitDiscoveredAcpChats();
	}

	async discoverChat(session: URI): Promise<IAgentDiscoveredChat | undefined> {
		if (session.scheme !== this.id) {
			return undefined;
		}
		const targetId = AgentSession.id(session);
		const chats = await this._listAcpChats();
		const match = chats.find((c) => AgentSession.id(c.session) === targetId);
		return match ? { ...match, external: true } : undefined;
	}

	private async _listAcpSessions(): Promise<readonly AcpSessionListEntry[]> {
		try {
			const client = await this._ensureClient();
			const seen = new Set<string>();
			const out: AcpSessionListEntry[] = [];
			let cursor: string | undefined;
			for (let page = 0; page < 10; page++) {
				const res = await client.request<AcpSessionListResult>('session/list', cursor ? { cursor } : {});
				for (const item of res?.sessions ?? []) {
					if (item?.sessionId && !seen.has(item.sessionId)) {
						seen.add(item.sessionId);
						out.push(item);
						this._acpSessionsById.set(item.sessionId, item);
					}
				}
				if (!res?.nextCursor || res.nextCursor === cursor) {
					break;
				}
				cursor = res.nextCursor;
			}
			return out;
		} catch (err) {
			this._logService.warn(`[Antigravity] session/list failed: ${err instanceof Error ? err.message : String(err)}`);
			return [];
		}
	}

	private _toListedChat(item: AcpSessionListEntry): IAgentListedChat {
		const uri = AgentSession.uri(this.id, item.sessionId);
		const parsedTime = item.updatedAt ? Date.parse(item.updatedAt) : NaN;
		const modifiedTime = Number.isFinite(parsedTime) ? parsedTime : Date.now();
		return {
			session: uri,
			chat: uri,
			startTime: modifiedTime,
			modifiedTime,
			status: withSessionStatusFlag(SessionStatus.Idle, SessionStatus.IsRead, true),
			...(item.title ? { summary: item.title } : {}),
			...(item.cwd ? { workingDirectories: [URI.file(item.cwd)] } : {}),
		};
	}

	private async _listAcpChats(): Promise<readonly IAgentListedChat[]> {
		const sessions = await this._listAcpSessions();
		return sessions.map((item) => this._toListedChat(item));
	}

	private _emitDiscoveredAcpChats(): Promise<void> {
		if (this._store.isDisposed) {
			return Promise.resolve();
		}
		if (this._discoveryInFlight) {
			return this._discoveryInFlight;
		}
		const run = this._doEmitDiscoveredAcpChats().finally(() => {
			if (this._discoveryInFlight === run) {
				this._discoveryInFlight = undefined;
			}
		});
		this._discoveryInFlight = run;
		return run;
	}

	private async _doEmitDiscoveredAcpChats(): Promise<void> {
		if (this._store.isDisposed) {
			return;
		}
		const sessions = await this._listAcpSessions();
		if (this._store.isDisposed || sessions.length === 0) {
			return;
		}
		const changed: IAgentDiscoveredChat[] = [];
		for (const item of sessions) {
			const fingerprint = `${item.updatedAt ?? ''}|${item.title ?? ''}|${item.cwd ?? ''}`;
			if (this._discoveredFingerprints.get(item.sessionId) !== fingerprint) {
				this._discoveredFingerprints.set(item.sessionId, fingerprint);
				changed.push({ ...this._toListedChat(item), external: true });
			}
		}
		if (changed.length > 0) {
			this._onDidDiscoverChats.fire(changed);
		}
	}

	private _resolveNativeAcpSessionId(chatUri: URI, ownerSession?: URI): string | undefined {
		if (chatUri.scheme === this.id) {
			const id = AgentSession.id(chatUri);
			if (id) {
				return id;
			}
		}
		if (ownerSession && ownerSession.scheme === this.id) {
			const id = AgentSession.id(ownerSession);
			if (id) {
				return id;
			}
		}
		return undefined;
	}

	async getChatCustomizations(_chat: URI, _context: URI | IAgentChatContext, hostCustomizations?: readonly Customization[]): Promise<readonly Customization[]> {
		return hostCustomizations ?? [];
	}

	async getChatMetadata(chat: URI, context: URI | IAgentChatContext, providerData?: string): Promise<IAgentChatMetadata | undefined> {
		const entry = this._chats.get(chat.toString());
		if (entry) {
			return {
				chat,
				startTime: entry.createdAt,
				modifiedTime: entry.modifiedAt,
				workingDirectories: [entry.workingDirectory, ...entry.additionalDirectories],
				...(entry.selectedModel ? { model: entry.selectedModel } : {}),
			};
		}
		const resolved = resolveAgentChatContext(context, chat);
		const parsed = this._parseProviderData(providerData);
		const acpId = parsed?.acpSessionId ?? this._resolveNativeAcpSessionId(chat, resolved.owner.get());
		if (acpId) {
			let listed = this._acpSessionsById.get(acpId);
			if (!listed) {
				await this._listAcpSessions();
				listed = this._acpSessionsById.get(acpId);
			}
			if (listed) {
				const parsedTime = listed.updatedAt ? Date.parse(listed.updatedAt) : NaN;
				const modifiedTime = Number.isFinite(parsedTime) ? parsedTime : Date.now();
				const cwd = parsed?.cwd ?? listed.cwd;
				return {
					chat,
					startTime: modifiedTime,
					modifiedTime,
					...(listed.title ? { summary: listed.title } : {}),
					...(cwd ? { workingDirectories: [URI.file(cwd)] } : {}),
				};
			}
		}
		if (parsed?.cwd) {
			const now = Date.now();
			return {
				chat,
				startTime: now,
				modifiedTime: now,
				workingDirectories: [URI.file(parsed.cwd)],
			};
		}
		const now = Date.now();
		return {
			chat,
			startTime: now,
			modifiedTime: now,
			project: { name: basename(resolved.owner.get()) || 'Antigravity', uri: resolved.owner.get() },
		};
	}

	getOrCreateActiveClient(
		chat: URI,
		context: URI | IAgentChatContext,
		client: { readonly clientId: string; readonly displayName?: string },
	): IActiveClient {
		const entry = this._ensureChatEntry(chat, context);
		let slot = entry.activeClients.get(client.clientId);
		if (!slot) {
			slot = {
				clientId: client.clientId,
				displayName: client.displayName,
				tools: [],
				customizations: [],
			};
			entry.activeClients.set(client.clientId, slot);
		}
		const targetSlot = slot;
		const self = this;
		return {
			clientId: client.clientId,
			displayName: client.displayName,
			get tools() { return targetSlot.tools; },
			set tools(value: readonly ToolDefinition[]) {
				targetSlot.tools = value;
				self._syncClientToolsChanged(entry);
			},
			get customizations() { return targetSlot.customizations; },
			set customizations(value: readonly ClientPluginCustomization[]) {
				targetSlot.customizations = value;
			},
		};
	}

	removeActiveClient(chat: URI, _context: URI | IAgentChatContext, clientId: string): void {
		const entry = this._chats.get(chat.toString());
		if (entry && entry.activeClients.delete(clientId)) {
			this._syncClientToolsChanged(entry);
		}
	}

	onClientToolCallComplete(chat: URI, toolCallId: string, result: ToolCallResult): void {
		const entry = this._chats.get(chat.toString());
		if (!entry) {
			return;
		}
		const pending = entry.pendingClientTools.get(toolCallId);
		if (pending) {
			entry.pendingClientTools.delete(toolCallId);
			pending.resolve(result);
		} else {
			entry.earlyClientToolResults.set(toolCallId, result);
		}
	}

	respondToPermissionRequest(requestId: string, approved: boolean, _context?: IAgentPermissionResponseContext): void {
		const pending = this._pendingPermissions.get(requestId);
		if (pending) {
			this._pendingPermissions.delete(requestId);
			pending.resolve(approved);
		}
	}

	respondToUserInputRequest(requestId: string, response: ChatInputResponseKind, answers?: Record<string, ChatInputAnswer>): void {
		const pending = this._pendingUserInputs.get(requestId);
		if (pending) {
			this._pendingUserInputs.delete(requestId);
			pending.resolve({ response, answers });
		}
	}

	async setWorkingDirectory(chat: URI, context: URI | IAgentChatContext, workingDirectory: URI): Promise<void> {
		const entry = this._ensureChatEntry(chat, context);
		if (entry.workingDirectory.fsPath === workingDirectory.fsPath) {
			return;
		}
		entry.workingDirectory = workingDirectory;
		// Force fresh ACP session in the new working directory on the next turn.
		if (entry.acpSessionId) {
			this._chatsByAcpId.delete(entry.acpSessionId);
			entry.acpSessionId = undefined;
		}
		this._emitProviderDataChanged(entry);
	}

	async materializeChat(chat: URI, context: URI | IAgentChatContext, providerData: string | undefined): Promise<IAgentCreateChatResult | void> {
		const parsed = this._parseProviderData(providerData);
		const entry = this._ensureChatEntry(chat, context, parsed?.cwd ? URI.file(parsed.cwd) : undefined);
		if (parsed?.acpSessionId) {
			// Record the persisted ACP session ID without registering it in `_chatsByAcpId`,
			// so `_ensureAcpSession` calls `session/resume` / `session/load` on the active
			// `agy acp` process before the first post-restart turn.
			entry.acpSessionId = parsed.acpSessionId;
		}
		return {
			resolvedWorkingDirectory: entry.workingDirectory,
			providerData: this._serializeProviderData(entry),
		};
	}

	sendSteeringMessage(chat: URI, message: PendingMessage): boolean {
		const entry = this._chats.get(chat.toString());
		if (!entry?.activeTurn || entry.activeTurn.aborted) {
			return false;
		}
		if (!entry.activeTurn.steeringQueue.some((m) => m.id === message.id)) {
			entry.activeTurn.steeringQueue.push(message);
		}
		this._maybeTriggerSteeringCancel(entry);
		return true;
	}

	setPendingMessages(chat: URI, steeringMessage: PendingMessage | undefined, _queuedMessages: readonly PendingMessage[]): boolean {
		const entry = this._chats.get(chat.toString());
		if (!entry?.activeTurn || entry.activeTurn.aborted) {
			return false;
		}
		if (steeringMessage) {
			return this.sendSteeringMessage(chat, steeringMessage);
		}
		entry.activeTurn.steeringQueue.length = 0;
		return true;
	}

	withdrawSteeringMessage(chat: URI, messageId: string): void {
		const entry = this._chats.get(chat.toString());
		const queue = entry?.activeTurn?.steeringQueue;
		if (!queue) {
			return;
		}
		const idx = queue.findIndex((m) => m.id === messageId);
		if (idx !== -1) {
			queue.splice(idx, 1);
		}
	}

	readonly chats: IAgentChats = {
		createChat: async (chatUri: URI, context: AgentChatOperationContext, options?: IAgentCreateChatOptions): Promise<IAgentCreateChatResult> => {
			const workingDir = options?.workingDirectories?.[0] ?? URI.file(os.homedir());
			const entry = this._ensureChatEntry(chatUri, context, workingDir);
			entry.additionalDirectories = options?.workingDirectories ? options.workingDirectories.slice(1) : [];
			if (options?.model) {
				entry.selectedModel = options.model;
			}
			if (options?.activeClient) {
				const handle = this.getOrCreateActiveClient(chatUri, resolveAgentChatContext(context, chatUri), options.activeClient);
				handle.tools = options.activeClient.tools;
				handle.customizations = options.activeClient.customizations ?? [];
			}
			const providerData = this._serializeProviderData(entry);
			return {
				resolvedWorkingDirectory: entry.workingDirectory,
				providerData,
			};
		},

		disposeChat: async (chatUri: URI): Promise<void> => {
			const key = chatUri.toString();
			const entry = this._chats.get(key);
			if (!entry) {
				return;
			}
			await this._abortChat(entry);
			if (entry.acpSessionId) {
				this._chatsByAcpId.delete(entry.acpSessionId);
			}
			this._clientToolBridge.clearSession(entry.chatKey);
			entry.fileEditTracker.dispose();
			for (const pending of entry.pendingClientTools.values()) {
				pending.reject(new Error('Chat disposed'));
			}
			entry.pendingClientTools.clear();
			this._chats.delete(key);
		},

		releaseChat: async (chatUri: URI): Promise<void> => {
			const entry = this._chats.get(chatUri.toString());
			if (!entry) {
				return;
			}
			await this._abortChat(entry);
		},

		sendMessage: async (
			chatUri: URI,
			prompt: string,
			workingDirectoriesOrDirectory: readonly URI[] | URI | undefined,
			attachments?: readonly MessageAttachment[],
			turnId?: string,
			_senderClientId?: string,
			clientTypeOrContext?: unknown,
			contextArg?: URI | IAgentChatContext,
		): Promise<void> => {
			const operationContext = contextArg ?? (typeof clientTypeOrContext === 'string' ? undefined : (clientTypeOrContext as AgentChatOperationContext | undefined));
			const dirs = Array.isArray(workingDirectoriesOrDirectory)
				? workingDirectoriesOrDirectory
				: workingDirectoriesOrDirectory
					? [workingDirectoriesOrDirectory]
					: undefined;
			const entry = this._ensureChatEntry(chatUri, operationContext, dirs?.[0]);
			if (dirs && dirs.length > 0) {
				if (entry.workingDirectory.fsPath !== dirs[0].fsPath) {
					entry.workingDirectory = dirs[0];
					if (entry.acpSessionId) {
						this._chatsByAcpId.delete(entry.acpSessionId);
						entry.acpSessionId = undefined;
					}
				}
				entry.additionalDirectories = dirs.slice(1);
			}
			const effectiveTurnId = turnId ?? generateUuid();
			// Fire-and-forget turn execution: AgentService tracks turn completion via
			// ChatTurnComplete / ChatTurnCancelled / ChatError signals.
			void this._runTurn(entry, effectiveTurnId, prompt, attachments);
		},

		abort: async (chatUri: URI): Promise<void> => {
			const entry = this._chats.get(chatUri.toString());
			if (entry) {
				await this._abortChat(entry);
			}
		},

		getModel: (chatUri: URI): ModelSelection | undefined => {
			return this._chats.get(chatUri.toString())?.selectedModel;
		},

		changeModel: async (chatUri: URI, model: ModelSelection, context: AgentChatOperationContext): Promise<void> => {
			const entry = this._ensureChatEntry(chatUri, context);
			entry.selectedModel = model;
		},

		changeAgent: async (): Promise<void> => {
			// Antigravity currently runs as a single built-in agent.
		},

		getMessages: async (chatUri: URI, context: URI | IAgentChatContext): Promise<readonly Turn[]> => {
			return this._loadAcpMessages(chatUri, context);
		},
	};

	async shutdown(): Promise<void> {
		if (this._discoveryInterval) {
			clearInterval(this._discoveryInterval);
			this._discoveryInterval = undefined;
		}
		for (const entry of this._chats.values()) {
			await this._abortChat(entry);
			entry.fileEditTracker.dispose();
		}
		this._chats.clear();
		this._chatsByAcpId.clear();
		this._replayCollectors.clear();
		this._client?.dispose();
		this._client = undefined;
	}

	override dispose(): void {
		if (this._discoveryInterval) {
			clearInterval(this._discoveryInterval);
			this._discoveryInterval = undefined;
		}
		this._client?.dispose();
		this._client = undefined;
		for (const entry of this._chats.values()) {
			entry.fileEditTracker.dispose();
		}
		this._chats.clear();
		this._chatsByAcpId.clear();
		this._replayCollectors.clear();
		super.dispose();
	}

	// ---- Internal turn & ACP orchestration ----------------------------------

	private _ensureChatEntry(chatUri: URI, context?: AgentChatOperationContext, fallbackWorkingDir?: URI): AntigravityChatEntry {
		const key = chatUri.toString();
		const existing = this._chats.get(key);
		if (existing) {
			if (context) {
				const resolved = resolveAgentChatContext(context, chatUri);
				existing.ownerSession = resolved.owner.get();
				existing.storageUri = resolved.storage;
			}
			return existing;
		}
		const resolved = context ? resolveAgentChatContext(context, chatUri) : undefined;
		const ownerSession = resolved?.owner.get() ?? chatUri;
		const storageUri = resolved?.storage ?? ownerSession;
		const nativeAcpId = this._resolveNativeAcpSessionId(chatUri, ownerSession);
		const listedCwd = nativeAcpId ? this._acpSessionsById.get(nativeAcpId)?.cwd : undefined;
		const workingDirectory = fallbackWorkingDir ?? (listedCwd ? URI.file(listedCwd) : URI.file(os.homedir()));
		const now = Date.now();
		const entry: AntigravityChatEntry = {
			chatUri,
			chatKey: key,
			ownerSession,
			storageUri,
			workingDirectory,
			additionalDirectories: [],
			acpSessionId: nativeAcpId,
			currentModelId: undefined,
			currentModeId: undefined,
			selectedModel: undefined,
			createdAt: now,
			modifiedAt: now,
			activeClients: new Map(),
			clientToolsSignature: '',
			fileEditTracker: this._instantiationService.createInstance(
				FileEditTracker,
				{ storage: storageUri, chat: chatUri },
				() => entry.ownerSession.toString(),
				this.id,
				undefined,
			),
			activeTurn: undefined,
			replayingHistory: false,
			pendingClientTools: new Map(),
			earlyClientToolResults: new Map(),
		};
		this._chats.set(key, entry);
		return entry;
	}

	private _parseProviderData(providerData: string | undefined): PersistedProviderData | undefined {
		if (!providerData) {
			return undefined;
		}
		try {
			const parsed = JSON.parse(providerData) as PersistedProviderData;
			return parsed && typeof parsed === 'object' ? parsed : undefined;
		} catch {
			return undefined;
		}
	}

	private _serializeProviderData(entry: AntigravityChatEntry): string {
		return JSON.stringify({
			...(entry.acpSessionId ? { acpSessionId: entry.acpSessionId } : {}),
			cwd: entry.workingDirectory.fsPath,
		} satisfies PersistedProviderData);
	}

	private _emitProviderDataChanged(entry: AntigravityChatEntry): void {
		const providerData = this._serializeProviderData(entry);
		this._onDidChangeChatData.fire({ chat: entry.chatUri, providerData });
	}

	private async _ensureBridge(): Promise<void> {
		if (!this._bridgeStartPromise) {
			this._bridgeStartPromise = this._clientToolBridge.start().catch((err) => {
				this._bridgeStartPromise = undefined;
				throw err;
			});
		}
		await this._bridgeStartPromise;
	}

	private async _ensureClient(): Promise<AntigravityAcpClient> {
		if (this._client && !this._client.isDisposed) {
			return this._client;
		}
		if (this._connectPromise) {
			return this._connectPromise;
		}
		this._connectPromise = this._spawnAndInitializeClient().finally(() => {
			this._connectPromise = undefined;
		});
		return this._connectPromise;
	}

	private async _spawnAndInitializeClient(): Promise<AntigravityAcpClient> {
		const executable = resolveAgyExecutable(process.env['ANTIGRAVITY_CLI_EXECUTABLE']);
		const args: string[] = [];
		if (process.env['ANTIGRAVITY_SANDBOX'] === '1') {
			args.push('--sandbox');
		}
		if (process.env['ANTIGRAVITY_DANGEROUSLY_SKIP_PERMISSIONS'] === '1') {
			args.push('--dangerously-skip-permissions');
		}
		if (process.env['ANTIGRAVITY_GEMINI_DIR']) {
			args.push('--gemini-dir', process.env['ANTIGRAVITY_GEMINI_DIR']);
		}
		const acpAppDataDir = process.env['ANTIGRAVITY_ACP_APP_DATA_DIR'];
		if (acpAppDataDir && !path.isAbsolute(acpAppDataDir)) {
			args.push('--app-data-dir', acpAppDataDir);
		}
		const childEnv: NodeJS.ProcessEnv = { ...process.env };
		delete childEnv['ANTIGRAVITY_APP_DATA_DIR'];
		this._logService.info(`[Antigravity] Spawning ${executable} acp ${args.join(' ')}`.trim());
		const child = spawnAgyAcp(executable, args, os.homedir(), childEnv);
		const client = new AntigravityAcpClient(
			transportFromChildProcess(child),
			(line) => this._logService.trace(`[Antigravity] ${line}`),
		);

		client.onNotification('session/update', (params) => {
			this._handleSessionUpdate(params as AcpSessionUpdateParams);
		});
		client.onRequest('session/request_permission', (params) => {
			return this._handlePermissionRequest(params as AcpRequestPermissionParams);
		});
		client.on('exit', ({ code, signal }: { code: number | null; signal: NodeJS.Signals | null }) => {
			this._logService.warn(`[Antigravity] agy acp exited (code=${code}, signal=${signal})`);
			if (this._client === client) {
				this._client = undefined;
				this._chatsByAcpId.clear();
			}
		});

		await client.request('initialize', {
			protocolVersion: 1,
			clientCapabilities: {},
			clientInfo: {
				name: 'vscode-antigravity-agent-host',
				version: '0.3.0',
			},
		});
		this._client = client;
		return client;
	}

	private _readChatConfig(entry: AntigravityChatEntry): { mode: SessionMode; autoApprove: AutoApproveLevel } {
		const { schema, defaultMode, defaultAutoApprove } = this._buildConfigSchema();
		const raw = this._configurationService.getChatConfigValues({
			session: entry.ownerSession.toString(),
			chat: entry.chatUri.toString(),
		});
		const validated = schema.validateOrDefault(raw, {
			[SessionConfigKey.Mode]: defaultMode,
			[SessionConfigKey.AutoApprove]: defaultAutoApprove,
		});
		return {
			mode: (validated[SessionConfigKey.Mode] as SessionMode | undefined) ?? defaultMode,
			autoApprove: (validated[SessionConfigKey.AutoApprove] as AutoApproveLevel | undefined) ?? defaultAutoApprove,
		};
	}

	private async _ensureAcpSession(client: AntigravityAcpClient, entry: AntigravityChatEntry): Promise<string> {
		await this._ensureBridge();
		const mcpSpec = this._clientToolBridge.buildMcpServerSpec(entry.chatKey);
		const mcpServers: AcpMcpServerSpec[] = mcpSpec ? [mcpSpec] : [];
		const cwd = entry.workingDirectory.fsPath;
		const additionalDirectories = entry.additionalDirectories.map((u) => u.fsPath);
		const additionalDirsParam = additionalDirectories.length > 0 ? { additionalDirectories } : {};

		if (entry.acpSessionId) {
			if (this._chatsByAcpId.get(entry.acpSessionId) === entry) {
				return entry.acpSessionId;
			}
			// Try resuming persisted ACP session across host/process restarts.
			// Suppress replayed historical `session/update` notifications during load/resume.
			const persistedId = entry.acpSessionId;
			const clientToolCount = this._listClientToolsForChat(entry.chatKey).length;
			entry.replayingHistory = true;
			this._chatsByAcpId.set(persistedId, entry);
			try {
				try {
					await client.request('session/resume', {
						sessionId: persistedId,
						cwd,
						mcpServers,
						...additionalDirsParam,
					});
					this._logService.info(`[Antigravity] Resumed ACP session ${persistedId} (${clientToolCount} client tool(s))`);
					return persistedId;
				} catch {
					try {
						await client.request('session/load', {
							sessionId: persistedId,
							cwd,
							mcpServers,
							...additionalDirsParam,
						});
						this._logService.info(`[Antigravity] Loaded ACP session ${persistedId} (${clientToolCount} client tool(s))`);
						return persistedId;
					} catch (err) {
						this._logService.warn(`[Antigravity] Could not resume ACP session ${persistedId}, creating fresh session: ${err instanceof Error ? err.message : String(err)}`);
						this._chatsByAcpId.delete(persistedId);
						entry.acpSessionId = undefined;
					}
				}
			} finally {
				entry.replayingHistory = false;
			}
		}

		const created = await client.request<AcpSessionNewResult>('session/new', {
			cwd,
			mcpServers,
			...additionalDirsParam,
		});
		entry.acpSessionId = created.sessionId;
		entry.currentModelId = created.models?.currentModelId;
		entry.currentModeId = created.modes?.currentModeId;
		this._chatsByAcpId.set(created.sessionId, entry);

		if (!this._catalogLoaded && created.models?.availableModels?.length) {
			this._defaultAcpModelId = created.models.currentModelId;
			if (created.modes?.availableModes?.length) {
				this._availableModes = [...created.modes.availableModes];
			}
			this._defaultAcpModeId = created.modes?.currentModeId;
			this._models.set(this._buildModelCatalog(created.models.availableModels, this._defaultAcpModelId), undefined);
			this._catalogLoaded = true;
			this._writeCachedCatalog(created.models.availableModels, this._defaultAcpModelId, this._availableModes, this._defaultAcpModeId);
		}

		const providerData = this._serializeProviderData(entry);
		this._onDidMaterializeChat.fire({
			chat: entry.chatUri,
			result: {
				resolvedWorkingDirectory: entry.workingDirectory,
				providerData,
				backingSession: AgentSession.uri(this.id, created.sessionId),
			},
			workingDirectories: [entry.workingDirectory, ...entry.additionalDirectories],
			project: undefined,
		});
		this._emitProviderDataChanged(entry);
		return created.sessionId;
	}

	private async _loadAcpMessages(chatUri: URI, context: URI | IAgentChatContext): Promise<readonly Turn[]> {
		const resolved = resolveAgentChatContext(context, chatUri);
		const existing = this._chats.get(chatUri.toString());
		if (existing?.activeTurn) {
			return [];
		}
		const acpSessionId = existing?.acpSessionId ?? this._resolveNativeAcpSessionId(chatUri, resolved.owner.get());
		if (!acpSessionId) {
			return [];
		}
		const existingInFlight = this._loadMessagesInFlight.get(acpSessionId);
		if (existingInFlight) {
			return existingInFlight;
		}
		const loadPromise = this._doLoadAcpMessages(acpSessionId, chatUri, context, existing).finally(() => {
			if (this._loadMessagesInFlight.get(acpSessionId) === loadPromise) {
				this._loadMessagesInFlight.delete(acpSessionId);
			}
		});
		this._loadMessagesInFlight.set(acpSessionId, loadPromise);
		return loadPromise;
	}

	private async _doLoadAcpMessages(
		acpSessionId: string,
		chatUri: URI,
		context: URI | IAgentChatContext,
		existing: AntigravityChatEntry | undefined,
	): Promise<readonly Turn[]> {
		const listed = this._acpSessionsById.get(acpSessionId);
		const cwd = existing?.workingDirectory.fsPath ?? listed?.cwd ?? os.homedir();
		const entry = this._ensureChatEntry(chatUri, context, URI.file(cwd));
		entry.acpSessionId = acpSessionId;

		try {
			const client = await this._ensureClient();
			const collected: Array<Record<string, unknown> & { readonly sessionUpdate: string }> = [];

			// Read-only history replay: pass `mcpServers: []` and do not register `_chatsByAcpId`
			// here. Subscribing to a reopened chat happens before `session/activeClientSet` delivers
			// VS Code's built-in browser/client tools, so attaching MCP servers during replay would
			// lock in an empty tool catalog. Instead, `_ensureAcpSession` calls `session/resume`
			// with `mcpServers` when the first live turn starts (and `AntigravityClientToolBridge`
			// pushes `notifications/tools/list_changed` for any subsequent live tool updates).
			this._replayCollectors.set(acpSessionId, collected);
			try {
				const loaded = await client.request<AcpSessionNewResult>('session/load', {
					sessionId: acpSessionId,
					cwd,
					mcpServers: [],
				});
				if (loaded?.models?.currentModelId) {
					entry.currentModelId = loaded.models.currentModelId;
				}
				if (loaded?.modes?.currentModeId) {
					entry.currentModeId = loaded.modes.currentModeId;
				}
			} finally {
				if (this._replayCollectors.get(acpSessionId) === collected) {
					this._replayCollectors.delete(acpSessionId);
				}
			}

			const turns = this._replayUpdatesToTurns(acpSessionId, collected);
			this._logService.info(`[Antigravity] Loaded ${turns.length} turn(s) from agy session ${acpSessionId} (${collected.length} replay events)`);
			return turns;
		} catch (err) {
			this._logService.warn(`[Antigravity] session/load failed for ${acpSessionId}: ${err instanceof Error ? err.message : String(err)}`);
			return [];
		}
	}

	private _replayUpdatesToTurns(
		acpSessionId: string,
		updates: readonly (Record<string, unknown> & { readonly sessionUpdate: string })[],
	): Turn[] {
		interface MutableTurn {
			id: string;
			userText: string;
			attachments: MessageAttachment[];
			hasAssistantContent: boolean;
			parts: ResponsePart[];
			partCounter: number;
			activeMarkdown: { kind: ResponsePartKind.Markdown; id: string; content: string } | undefined;
			activeReasoning: { kind: ResponsePartKind.Reasoning; id: string; content: string } | undefined;
			toolParts: Map<string, { kind: ResponsePartKind.ToolCall; toolCall: Record<string, unknown> }>;
		}

		const turns: MutableTurn[] = [];
		let current: MutableTurn | undefined;

		const startTurn = (text: string): MutableTurn => {
			const next: MutableTurn = {
				id: `${acpSessionId}#turn#${turns.length + 1}`,
				userText: text,
				attachments: [],
				hasAssistantContent: false,
				parts: [],
				partCounter: 0,
				activeMarkdown: undefined,
				activeReasoning: undefined,
				toolParts: new Map(),
			};
			turns.push(next);
			current = next;
			return next;
		};

		const ensureTurn = (): MutableTurn => current ?? startTurn('');

		for (const update of updates) {
			switch (update.sessionUpdate) {
				case 'user_message_chunk': {
					const parsed = parseReplayedUserChunk(update);
					if (!current || current.hasAssistantContent) {
						startTurn('');
					}
					if (parsed.attachment) {
						current!.attachments.push(parsed.attachment);
					} else if (parsed.text) {
						current!.userText += parsed.text;
					}
					break;
				}

				case 'agent_thought_chunk': {
					const text = extractText(update);
					if (!text) {
						break;
					}
					const t = ensureTurn();
					t.hasAssistantContent = true;
					t.activeMarkdown = undefined;
					if (!t.activeReasoning) {
						t.activeReasoning = {
							kind: ResponsePartKind.Reasoning,
							id: `${t.id}#reasoning#${++t.partCounter}`,
							content: '',
						};
						t.parts.push(t.activeReasoning);
					}
					t.activeReasoning.content += text;
					break;
				}

				case 'agent_message_chunk': {
					const text = extractText(update);
					if (!text) {
						break;
					}
					const t = ensureTurn();
					t.hasAssistantContent = true;
					t.activeReasoning = undefined;
					if (!t.activeMarkdown) {
						t.activeMarkdown = {
							kind: ResponsePartKind.Markdown,
							id: `${t.id}#md#${++t.partCounter}`,
							content: '',
						};
						t.parts.push(t.activeMarkdown);
					}
					t.activeMarkdown.content += text;
					break;
				}

				case 'tool_call':
				case 'tool_call_update': {
					const toolCallId = typeof update.toolCallId === 'string' && update.toolCallId.length > 0
						? update.toolCallId
						: undefined;
					if (!toolCallId) {
						break;
					}
					const t = ensureTurn();
					t.hasAssistantContent = true;
					t.activeMarkdown = undefined;
					t.activeReasoning = undefined;

					const rawName = typeof update.name === 'string' ? update.name : undefined;
					const kind = typeof update.kind === 'string' ? update.kind : undefined;
					const title = typeof update.title === 'string' ? update.title : undefined;
					const status = typeof update.status === 'string' ? update.status : 'completed';
					const effectiveName = rawName ?? kind ?? 'tool';
					const rawInput = update.rawInput ?? update.args;
					const toolInput = formatToolInput(rawInput);
					const outputText = extractToolOutputText(update);
					const success = status !== 'failed' && status !== 'error' && status !== 'cancelled';
					const content: ToolResultContent[] = outputText
						? [{ type: ToolResultContentType.Text, text: outputText }]
						: [];

					let part = t.toolParts.get(toolCallId);
					if (!part) {
						part = {
							kind: ResponsePartKind.ToolCall,
							toolCall: {
								status: ToolCallStatus.Completed,
								toolCallId,
								toolName: effectiveName,
								displayName: formatToolName(effectiveName, kind),
								invocationMessage: title ?? formatToolName(effectiveName, kind),
								...(toolInput ? { toolInput } : {}),
								confirmed: ToolCallConfirmationReason.NotNeeded,
								success,
								...(content.length > 0 ? { content } : {}),
								...(title ? { pastTenseMessage: title } : {}),
								...(!success ? { error: { message: outputText || `Tool ${status}` } } : {}),
							},
						};
						t.toolParts.set(toolCallId, part);
						t.parts.push(part as unknown as ResponsePart);
					} else {
						if (title) {
							part.toolCall.invocationMessage = title;
							part.toolCall.pastTenseMessage = title;
						}
						if (toolInput) {
							part.toolCall.toolInput = toolInput;
						}
						part.toolCall.success = success;
						if (content.length > 0) {
							part.toolCall.content = content;
						}
						if (!success) {
							part.toolCall.error = { message: outputText || `Tool ${status}` };
						}
					}
					break;
				}
			}
		}

		return turns.map((t): Turn => ({
			id: t.id,
			message: {
				origin: { kind: 'user' },
				text: t.userText,
				...(t.attachments.length > 0 ? { attachments: t.attachments } : {}),
			},
			responseParts: t.parts,
			usage: undefined,
			state: TurnState.Complete,
		}));
	}

	private async _runTurn(
		entry: AntigravityChatEntry,
		turnId: string,
		initialPrompt: string,
		initialAttachments: readonly MessageAttachment[] | undefined,
	): Promise<void> {
		const startedAt = Date.now();
		const { mode, autoApprove } = this._readChatConfig(entry);
		const turn: ActiveTurnState = {
			turnId,
			startedAt,
			autoApprove,
			textPartId: undefined,
			reasoningPartId: undefined,
			partCounter: 0,
			aborted: false,
			steeringQueue: [],
			steeringCancelSent: false,
			inFlightToolIds: new Set(),
			startedToolIds: new Set(),
			suppressedToolIds: new Set(),
			toolNames: new Map(),
			toolInputs: new Map(),
			toolEditPaths: new Map(),
			editTrackPromises: new Map(),
			handledQuestionIds: new Set(),
			suppressPostQuestionMarkdown: false,
		};
		entry.activeTurn = turn;
		entry.modifiedAt = startedAt;

		try {
			const client = await this._ensureClient();
			const acpSessionId = await this._ensureAcpSession(client, entry);

			const targetModelId = this._resolveConcreteModelId(entry.selectedModel);
			if (targetModelId && targetModelId !== entry.currentModelId) {
				try {
					await client.request('session/set_model', {
						sessionId: acpSessionId,
						modelId: targetModelId,
					});
					entry.currentModelId = targetModelId;
				} catch (err) {
					this._logService.warn(`[Antigravity] session/set_model(${targetModelId}) failed: ${err instanceof Error ? err.message : String(err)}`);
				}
			}

			const targetModeId = resolveAcpModeIdForTurn(mode, autoApprove, this._availableModes);
			if (targetModeId && targetModeId !== entry.currentModeId) {
				try {
					await client.request('session/set_mode', {
						sessionId: acpSessionId,
						modeId: targetModeId,
					});
					entry.currentModeId = targetModeId;
				} catch (err) {
					this._logService.warn(`[Antigravity] session/set_mode(${targetModeId}) failed: ${err instanceof Error ? err.message : String(err)}`);
				}
			}

			let nextBlocks: AcpPromptContentBlock[] = this._buildPromptBlocks(initialPrompt, initialAttachments);

			// Loop to handle steering preemptions and ask_question follow-up rounds.
			while (!turn.aborted) {
				turn.steeringCancelSent = false;
				turn.inFlightToolIds.clear();
				turn.pendingQuestions = undefined;
				turn.suppressPostQuestionMarkdown = false;

				let result: AcpPromptResult;
				try {
					result = await client.request<AcpPromptResult>('session/prompt', {
						sessionId: acpSessionId,
						prompt: nextBlocks,
					});
				} catch (err) {
					if (turn.aborted) {
						break;
					}
					if (turn.steeringQueue.length > 0) {
						// Expected cancellation error from steering session/cancel.
						result = { stopReason: 'cancelled' };
					} else {
						throw err;
					}
				}

				if (turn.aborted) {
					break;
				}

				// If a steering message preempted this round, complete the superseded turn and
				// promote the steering message into its own visible protocol turn so the UI renders
				// the user's steered message bubble and clears the pending steering badge.
				if (turn.steeringQueue.length > 0) {
					const steered = turn.steeringQueue.shift()!;
					const prevTurnId = turn.turnId;
					const prevDuration = Math.max(0, Date.now() - turn.startedAt);
					this._fireChatAction(entry.chatUri, {
						type: ActionType.ChatTurnComplete,
						turnId: prevTurnId,
						duration: prevDuration,
					});

					const newTurnId = generateUuid();
					const newStartedAt = Date.now();
					turn.turnId = newTurnId;
					turn.startedAt = newStartedAt;
					turn.textPartId = undefined;
					turn.reasoningPartId = undefined;
					turn.partCounter = 0;
					turn.startedToolIds.clear();
					turn.suppressedToolIds.clear();
					turn.toolNames.clear();
					turn.toolInputs.clear();
					turn.toolEditPaths.clear();
					turn.editTrackPromises.clear();
					turn.handledQuestionIds.clear();
					entry.modifiedAt = newStartedAt;

					this._fireChatAction(entry.chatUri, {
						type: ActionType.ChatTurnStarted,
						turnId: newTurnId,
						startedAt: new Date(newStartedAt).toISOString(),
						message: steered.message,
						queuedMessageId: steered.id,
					});

					if (steered.message?.model) {
						entry.selectedModel = steered.message.model;
						const steeredModelId = this._resolveConcreteModelId(entry.selectedModel);
						if (steeredModelId && steeredModelId !== entry.currentModelId) {
							try {
								await client.request('session/set_model', {
									sessionId: acpSessionId,
									modelId: steeredModelId,
								});
								entry.currentModelId = steeredModelId;
							} catch (err) {
								this._logService.warn(`[Antigravity] session/set_model(${steeredModelId}) failed: ${err instanceof Error ? err.message : String(err)}`);
							}
						}
					}

					const steeredText = steered.message?.text ?? '';
					nextBlocks = this._buildPromptBlocks(steeredText, steered.message?.attachments);
					continue;
				}

				// If ask_question paused via ACP tool call, surface Question Carousel and continue with answers.
				if (turn.pendingQuestions) {
					const { toolCallId, questions } = turn.pendingQuestions;
					turn.pendingQuestions = undefined;
					turn.handledQuestionIds.add(toolCallId);
					const answerPrompt = await this._promptQuestionsViaInputRequest(entry, toolCallId, questions);
					if (!answerPrompt || turn.aborted) {
						break;
					}
					nextBlocks = [{ type: 'text', text: answerPrompt }];
					continue;
				}

				if (result?.stopReason === 'cancelled' && turn.steeringQueue.length === 0) {
					turn.aborted = true;
				}
				break;
			}

			entry.modifiedAt = Date.now();
			const duration = Math.max(0, Date.now() - turn.startedAt);
			if (turn.aborted) {
				this._fireChatAction(entry.chatUri, {
					type: ActionType.ChatTurnCancelled,
					turnId: turn.turnId,
					duration,
				});
			} else {
				this._fireChatAction(entry.chatUri, {
					type: ActionType.ChatTurnComplete,
					turnId: turn.turnId,
					duration,
				});
			}
		} catch (err) {
			const duration = Math.max(0, Date.now() - turn.startedAt);
			const message = err instanceof Error ? err.message : String(err);
			this._logService.error(`[Antigravity] Turn ${turn.turnId} failed: ${message}`);
			this._fireChatAction(entry.chatUri, {
				type: ActionType.ChatError,
				turnId: turn.turnId,
				duration,
				part: createErrorResponsePart({
					errorType: 'antigravity_error',
					message,
				}),
			});
		} finally {
			if (entry.activeTurn === turn) {
				entry.activeTurn = undefined;
			}
		}
	}

	private async _abortChat(entry: AntigravityChatEntry): Promise<void> {
		const turn = entry.activeTurn;
		if (!turn) {
			return;
		}
		turn.aborted = true;
		while (turn.steeringQueue.length > 0) {
			const steered = turn.steeringQueue.shift()!;
			this._onDidChatProgress.fire({
				kind: 'steering_consumed',
				chat: entry.chatUri,
				id: steered.id,
			});
		}
		if (entry.acpSessionId && this._client && !this._client.isDisposed) {
			try {
				this._client.notify('session/cancel', { sessionId: entry.acpSessionId });
			} catch {
				// ignore
			}
		}
	}

	private _maybeTriggerSteeringCancel(entry: AntigravityChatEntry): void {
		const turn = entry.activeTurn;
		if (!turn || turn.steeringQueue.length === 0 || turn.steeringCancelSent || turn.aborted) {
			return;
		}
		// Wait until in-flight tool calls finish before interrupting the turn.
		if (turn.inFlightToolIds.size > 0) {
			return;
		}
		if (entry.acpSessionId && this._client && !this._client.isDisposed) {
			turn.steeringCancelSent = true;
			this._logService.info(`[Antigravity] Steering preempting turn ${turn.turnId} via session/cancel`);
			this._client.notify('session/cancel', { sessionId: entry.acpSessionId });
		}
	}

	private _buildPromptBlocks(
		prompt: string,
		attachments: readonly MessageAttachment[] | undefined,
	): AcpPromptContentBlock[] {
		return buildAntigravityPromptBlocks(prompt, attachments);
	}

	private _handleSessionUpdate(params: AcpSessionUpdateParams): void {
		if (!params?.sessionId || !params.update) {
			return;
		}
		const collector = this._replayCollectors.get(params.sessionId);
		if (collector) {
			collector.push(params.update);
			return;
		}
		const entry = this._chatsByAcpId.get(params.sessionId);
		const turn = entry?.activeTurn;
		if (!entry || entry.replayingHistory || !turn || turn.aborted) {
			return;
		}
		const update = params.update;
		switch (update.sessionUpdate) {
			case 'agent_thought_chunk': {
				const text = extractText(update);
				if (!text) {
					break;
				}
				// Reset active markdown block so subsequent text starts a fresh part after reasoning.
				turn.textPartId = undefined;
				if (!turn.reasoningPartId) {
					turn.reasoningPartId = `${turn.turnId}#reasoning#${++turn.partCounter}`;
					this._fireChatAction(entry.chatUri, {
						type: ActionType.ChatResponsePart,
						turnId: turn.turnId,
						part: {
							kind: ResponsePartKind.Reasoning,
							id: turn.reasoningPartId,
							content: '',
						},
					});
				}
				this._fireChatAction(entry.chatUri, {
					type: ActionType.ChatReasoning,
					turnId: turn.turnId,
					partId: turn.reasoningPartId,
					content: text,
				});
				this._maybeTriggerSteeringCancel(entry);
				break;
			}

			case 'agent_message_chunk': {
				if (turn.suppressPostQuestionMarkdown) {
					break;
				}
				const text = extractText(update);
				if (!text) {
					break;
				}
				turn.reasoningPartId = undefined;
				if (!turn.textPartId) {
					turn.textPartId = `${turn.turnId}#md#${++turn.partCounter}`;
					this._fireChatAction(entry.chatUri, {
						type: ActionType.ChatResponsePart,
						turnId: turn.turnId,
						part: {
							kind: ResponsePartKind.Markdown,
							id: turn.textPartId,
							content: '',
						},
					});
				}
				this._fireChatAction(entry.chatUri, {
					type: ActionType.ChatDelta,
					turnId: turn.turnId,
					partId: turn.textPartId,
					content: text,
				});
				this._maybeTriggerSteeringCancel(entry);
				break;
			}

			case 'plan': {
				const md = formatPlanMarkdown(update.entries);
				if (md) {
					turn.reasoningPartId = undefined;
					turn.textPartId = undefined;
					const partId = `${turn.turnId}#plan#${++turn.partCounter}`;
					this._fireChatAction(entry.chatUri, {
						type: ActionType.ChatResponsePart,
						turnId: turn.turnId,
						part: {
							kind: ResponsePartKind.Markdown,
							id: partId,
							content: `**Plan**\n${md}\n`,
						},
					});
				}
				break;
			}

			case 'tool_call':
			case 'tool_call_update': {
				void this._handleToolCallUpdate(entry, turn, update);
				break;
			}

			case 'session_info_update': {
				if (typeof update.title === 'string' && update.title.trim().length > 0) {
					this._fireSessionAction(entry.ownerSession, {
						type: ActionType.SessionTitleChanged,
						title: update.title.trim(),
					});
				}
				break;
			}
		}
	}

	private async _handleToolCallUpdate(
		entry: AntigravityChatEntry,
		turn: ActiveTurnState,
		update: Record<string, unknown>,
	): Promise<void> {
		const toolCallId = typeof update.toolCallId === 'string' ? update.toolCallId : '';
		if (!toolCallId) {
			return;
		}
		const rawName = typeof update.name === 'string' ? update.name : undefined;
		const title = typeof update.title === 'string' ? update.title : undefined;
		const kind = typeof update.kind === 'string' ? update.kind : undefined;
		const status = typeof update.status === 'string' ? update.status : 'in_progress';
		const effectiveName = rawName ?? turn.toolNames.get(toolCallId) ?? title ?? kind ?? 'tool';
		if (rawName) {
			turn.toolNames.set(toolCallId, rawName);
		}
		if (update.rawInput !== undefined) {
			turn.toolInputs.set(toolCallId, update.rawInput);
		}

		// Track in-flight tools for steering yield even if the card is suppressed.
		const isTerminal = status === 'completed' || status === 'failed' || status === 'cancelled';
		if (isTerminal) {
			turn.inFlightToolIds.delete(toolCallId);
		} else {
			turn.inFlightToolIds.add(toolCallId);
		}

		// Suppress duplicate ACP cards for client tools (our MCP bridge emits the native client tool card).
		if (isBridgedVsCodeToolName(rawName) || isBridgedVsCodeToolName(title) || turn.suppressedToolIds.has(toolCallId)) {
			turn.suppressedToolIds.add(toolCallId);
			if (isTerminal) {
				this._maybeTriggerSteeringCancel(entry);
			}
			return;
		}

		// Intercept ask_question tool calls so they render as a native Question Carousel.
		if (effectiveName === 'ask_question' || effectiveName === 'ask_user') {
			const parsed = parseQuestions(update.rawInput ?? turn.toolInputs.get(toolCallId));
			if (parsed && !turn.handledQuestionIds.has(toolCallId) && !turn.pendingQuestions) {
				turn.pendingQuestions = { toolCallId, questions: parsed };
				turn.suppressPostQuestionMarkdown = true;
			}
			turn.suppressedToolIds.add(toolCallId);
			return;
		}

		// Close any open text/reasoning part so tool cards interleave cleanly in order.
		turn.textPartId = undefined;
		turn.reasoningPartId = undefined;

		const rawInput = update.rawInput ?? turn.toolInputs.get(toolCallId);
		const displayName = formatToolName(effectiveName, kind);
		const meta = buildToolMeta(effectiveName, kind);

		// Snapshot file content before edit tools modify disk so Changes view / This Turn diffs work.
		if (!turn.startedToolIds.has(toolCallId)) {
			turn.startedToolIds.add(toolCallId);
			if (FILE_EDIT_TOOL_NAMES.has(effectiveName)) {
				const targetPath = extractTargetPath(rawInput, entry.workingDirectory.fsPath);
				if (targetPath) {
					turn.toolEditPaths.set(toolCallId, targetPath);
					const p = entry.fileEditTracker.trackEditStart(targetPath, undefined, rawInput).catch((err) => {
						this._logService.trace(`[Antigravity] trackEditStart(${targetPath}) skipped: ${err instanceof Error ? err.message : String(err)}`);
					});
					turn.editTrackPromises.set(toolCallId, p);
				}
			}
			this._fireChatAction(entry.chatUri, {
				type: ActionType.ChatToolCallStart,
				turnId: turn.turnId,
				toolCallId,
				toolName: effectiveName,
				displayName,
				...(meta ? { _meta: meta } : {}),
			});
			const inputStr = formatToolInput(rawInput);
			const invocationMessage = title || (inputStr ? `${displayName}: ${inputStr.slice(0, 120)}` : displayName);
			this._fireChatAction(entry.chatUri, {
				type: ActionType.ChatToolCallReady,
				turnId: turn.turnId,
				toolCallId,
				invocationMessage,
				...(inputStr ? { toolInput: inputStr } : {}),
				confirmed: ToolCallConfirmationReason.NotNeeded,
				...(meta ? { _meta: meta } : {}),
			});
		}

		if (isTerminal) {
			const content: ToolResultContent[] = [];
			const editPath = turn.toolEditPaths.get(toolCallId);
			if (editPath) {
				turn.toolEditPaths.delete(toolCallId);
				const startPromise = turn.editTrackPromises.get(toolCallId);
				turn.editTrackPromises.delete(toolCallId);
				if (startPromise) {
					await startPromise;
				}
				try {
					await entry.fileEditTracker.completeEdit(editPath, rawInput);
					const fileEdit: ToolResultFileEditContent | undefined = await entry.fileEditTracker.takeCompletedEdit(
						turn.turnId,
						toolCallId,
						editPath,
						effectiveName,
						rawInput,
						entry.currentModelId,
						false,
						undefined,
						entry.chatUri.toString(),
					);
					if (fileEdit) {
						content.push(fileEdit);
					}
				} catch (err) {
					this._logService.trace(`[Antigravity] completeEdit(${editPath}) failed: ${err instanceof Error ? err.message : String(err)}`);
				}
			}

			const outputText = extractToolOutputText(update);
			if (outputText) {
				content.push({ type: ToolResultContentType.Text, text: outputText });
			}

			const success = status === 'completed';
			this._fireChatAction(entry.chatUri, {
				type: ActionType.ChatToolCallComplete,
				turnId: turn.turnId,
				toolCallId,
				result: {
					success,
					...(content.length > 0 ? { content } : {}),
					...(title ? { pastTenseMessage: title } : {}),
					...(!success ? { error: { message: outputText || `Tool ${status}` } } : {}),
				},
			});
			this._maybeTriggerSteeringCancel(entry);
		}
	}

	private async _handlePermissionRequest(params: AcpRequestPermissionParams): Promise<{ result: unknown }> {
		const entry = this._chatsByAcpId.get(params.sessionId);
		const turn = entry?.activeTurn;
		const allowOption = params.options.find((o) => o.kind === 'allow_once' || o.kind === 'allow_always') ?? params.options[0];
		const rejectOption = params.options.find((o) => o.kind === 'reject_once' || o.kind === 'reject_always') ?? params.options[params.options.length - 1];

		if (!entry || !turn || turn.aborted) {
			return { result: { outcome: { outcome: 'cancelled' } } };
		}

		// Auto-approve bridged VS Code client tools on the ACP side (VS Code handles its own confirmation if needed).
		if (isBridgedVsCodeToolName(params.toolCall.name) || isBridgedVsCodeToolName(params.toolCall.title)) {
			return {
				result: allowOption
					? { outcome: { outcome: 'selected', optionId: allowOption.optionId } }
					: { outcome: { outcome: 'cancelled' } },
			};
		}

		// If steering wants to yield, decline new tool approvals cleanly so the turn can wind down.
		if (turn.steeringQueue.length > 0) {
			return {
				result: rejectOption
					? { outcome: { outcome: 'selected', optionId: rejectOption.optionId } }
					: { outcome: { outcome: 'cancelled' } },
			};
		}

		// Turbo / Allow all preset proceeds immediately.
		if (turn.autoApprove === 'autoApprove' && allowOption) {
			return { result: { outcome: { outcome: 'selected', optionId: allowOption.optionId } } };
		}

		const toolCallId = params.toolCall.toolCallId || generateUuid();
		const toolName = params.toolCall.name ?? params.toolCall.kind ?? 'tool';
		const displayName = formatToolName(toolName, params.toolCall.kind);
		const inputStr = formatToolInput(params.toolCall.rawInput);
		const shellCommand = extractShellCommand(params.toolCall.rawInput);
		const permissionPath = extractTargetPath(params.toolCall.rawInput, entry.workingDirectory.fsPath);
		const permissionKind = inferPermissionKind(toolName, params.toolCall.kind);

		if (!turn.startedToolIds.has(toolCallId)) {
			turn.startedToolIds.add(toolCallId);
			this._fireChatAction(entry.chatUri, {
				type: ActionType.ChatToolCallStart,
				turnId: turn.turnId,
				toolCallId,
				toolName,
				displayName,
			});
		}

		const state: ToolCallPendingConfirmationState = {
			status: ToolCallStatus.PendingConfirmation,
			toolCallId,
			toolName,
			displayName,
			invocationMessage: params.toolCall.title || displayName,
			...(inputStr ? { toolInput: inputStr } : {}),
			confirmationTitle: localize('antigravity.confirmTool.title', "Allow {0}?", displayName),
			options: [
				{ id: 'approve', label: localize('antigravity.confirmTool.allow', "Allow"), kind: ConfirmationOptionKind.Approve },
				{ id: 'deny', label: localize('antigravity.confirmTool.deny', "Deny"), kind: ConfirmationOptionKind.Deny },
			],
		};

		const approved = await new Promise<boolean>((resolve) => {
			this._pendingPermissions.set(toolCallId, { resolve });
			this._onDidChatProgress.fire({
				kind: 'pending_confirmation',
				chat: entry.chatUri,
				state,
				permissionKind,
				...(permissionPath ? { permissionPath } : {}),
				...(shellCommand ? { shellCommand, shellLanguage: 'bash' } : {}),
			});
		});

		if (approved && allowOption) {
			return { result: { outcome: { outcome: 'selected', optionId: allowOption.optionId } } };
		}
		if (!approved && rejectOption) {
			return { result: { outcome: { outcome: 'selected', optionId: rejectOption.optionId } } };
		}
		return { result: { outcome: { outcome: 'cancelled' } } };
	}

	private async _promptQuestionsViaInputRequest(
		entry: AntigravityChatEntry,
		toolCallId: string,
		questions: readonly ParsedQuestion[],
	): Promise<string | undefined> {
		const requestId = `ask-${toolCallId}-${generateUuid()}`;
		const chatQuestions: ChatInputQuestion[] = questions.map((q, idx) => {
			const id = `q-${idx}`;
			const options: ChatInputOption[] = q.options.map((opt) => {
				const clean = opt.replace(RECOMMENDED_PREFIX_RE, '').trim();
				return { id: clean, label: opt };
			});
			if (options.length === 0) {
				return {
					id,
					kind: ChatInputQuestionKind.Text,
					title: localize('antigravity.question.title', "Question {0}", idx + 1),
					message: q.question,
				};
			}
			return q.isMultiSelect
				? {
					id,
					kind: ChatInputQuestionKind.MultiSelect,
					title: localize('antigravity.question.title', "Question {0}", idx + 1),
					message: q.question,
					options,
					allowFreeformInput: true,
				}
				: {
					id,
					kind: ChatInputQuestionKind.SingleSelect,
					title: localize('antigravity.question.title', "Question {0}", idx + 1),
					message: q.question,
					options,
					allowFreeformInput: true,
				};
		});

		const request: ChatInputRequest = {
			id: requestId,
			questions: chatQuestions,
		};

		const reply = await new Promise<{ response: ChatInputResponseKind; answers?: Record<string, ChatInputAnswer> }>((resolve) => {
			this._pendingUserInputs.set(requestId, { resolve });
			this._fireChatAction(entry.chatUri, {
				type: ActionType.ChatInputRequested,
				request,
			});
		});

		if (reply.response !== ChatInputResponseKind.Accept || !reply.answers) {
			return undefined;
		}
		const lines: string[] = ['Here are my answers to your questions:'];
		for (let i = 0; i < questions.length; i++) {
			const answer = formatChatInputAnswer(reply.answers[`q-${i}`]);
			lines.push(`${i + 1}. ${questions[i].question}\n   Answer: ${answer || '(skipped)'}`);
		}
		return lines.join('\n');
	}

	// ---- Client tool bridge (Integrated Browser, etc.) ----------------------

	private _computeClientToolsSignature(entry: AntigravityChatEntry): string {
		const tools = this._listClientToolsForChat(entry.chatKey);
		if (tools.length === 0) {
			return '';
		}
		return JSON.stringify(tools.map((t) => [t.name, t.description ?? '', t.inputSchema ?? null]));
	}

	private _syncClientToolsChanged(entry: AntigravityChatEntry): void {
		const nextSig = this._computeClientToolsSignature(entry);
		if (nextSig === entry.clientToolsSignature) {
			return;
		}
		entry.clientToolsSignature = nextSig;
		const count = this._listClientToolsForChat(entry.chatKey).length;
		this._logService.info(`[Antigravity] Client tools updated for ${entry.chatKey}: ${count} tool(s)`);
		this._clientToolBridge.notifyToolsChanged(entry.chatKey);
	}

	private _listClientToolsForChat(chatKey: string): readonly ToolDefinition[] {
		const entry = this._chats.get(chatKey);
		if (!entry) {
			return [];
		}
		const seen = new Set<string>();
		const tools: ToolDefinition[] = [];
		for (const slot of entry.activeClients.values()) {
			for (const tool of slot.tools) {
				if (!seen.has(tool.name)) {
					seen.add(tool.name);
					tools.push(tool);
				}
			}
		}
		return tools;
	}

	private _findClientOwnerOfTool(entry: AntigravityChatEntry, toolName: string): string | undefined {
		for (const slot of entry.activeClients.values()) {
			if (slot.tools.some((t) => t.name === toolName)) {
				return slot.clientId;
			}
		}
		return undefined;
	}

	private async _invokeClientToolForChat(
		chatKey: string,
		toolName: string,
		args: Record<string, unknown>,
	): Promise<ToolCallResult> {
		const entry = this._chats.get(chatKey);
		const turn = entry?.activeTurn;
		if (!entry || !turn) {
			return { success: false, error: { message: 'No active turn for client tool invocation' } };
		}
		const clientId = this._findClientOwnerOfTool(entry, toolName);
		if (!clientId) {
			return { success: false, error: { message: `Client tool '${toolName}' is not available on any connected client` } };
		}

		const toolCallId = `client-${generateUuid()}`;
		const contributor = { kind: ToolCallContributorKind.Client, clientId } as const;
		const toolInput = JSON.stringify(args);

		turn.textPartId = undefined;
		turn.reasoningPartId = undefined;

		const resultPromise = new Promise<ToolCallResult>((resolve, reject) => {
			const early = entry.earlyClientToolResults.get(toolCallId);
			if (early) {
				entry.earlyClientToolResults.delete(toolCallId);
				resolve(early);
				return;
			}
			entry.pendingClientTools.set(toolCallId, { resolve, reject });
		});

		this._fireChatAction(entry.chatUri, {
			type: ActionType.ChatToolCallStart,
			turnId: turn.turnId,
			toolCallId,
			toolName,
			displayName: formatToolName(toolName, undefined),
			contributor,
		});
		this._fireChatAction(entry.chatUri, {
			type: ActionType.ChatToolCallReady,
			turnId: turn.turnId,
			toolCallId,
			contributor,
			invocationMessage: formatToolName(toolName, undefined),
			toolInput,
			confirmed: ToolCallConfirmationReason.NotNeeded,
		});

		return resultPromise;
	}

	private _fireChatAction(chatUri: URI, action: ChatAction): void {
		this._onDidChatProgress.fire({
			kind: 'action',
			resource: chatUri,
			action,
		});
	}

	private _fireSessionAction(sessionUri: URI, action: SessionAction): void {
		this._onDidChatProgress.fire({
			kind: 'action',
			resource: sessionUri,
			action,
		});
	}
}

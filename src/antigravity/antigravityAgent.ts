import * as crypto from 'crypto';
import { execFile } from 'child_process';
import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { promisify } from 'util';
import {
  ANTIGRAVITY_PROVIDER_ID,
  ActionType,
  ChatInputAnswerState,
  ChatInputAnswerValueKind,
  ChatInputResponseKind,
  MessageAttachmentKind,
  PolicyState,
  ResponsePartKind,
  ToolCallConfirmationReason,
  type AgentInfo,
  type AhpUri,
  type ChatInputAnswer,
  type ChatInputRequest,
  type ConfigSchema,
  type Message,
  type ModelSelection,
  type SessionModelInfo,
  type StateAction,
} from '../protocol/ahpTypes';
import {
  AntigravityAcpClient,
  spawnAgyAcp,
  transportFromChildProcess,
  type AcpConfigOption,
  type AcpModeEntry,
  type AcpModelEntry,
  type AcpPromptContentBlock,
  type AcpPromptResult,
  type AcpRequestPermissionParams,
  type AcpSessionListEntry,
  type AcpSessionNewResult,
  type AcpSessionUpdateParams,
} from './acpClient';
import {
  buildAskQuestionInputRequest,
  createTurnMapState,
  finalizeTurnMapState,
  formatInputAnswersForAgent,
  mapAcpPermissionRequest,
  mapAcpSessionUpdate,
  resetTurnPromptSegment,
  type AntigravityTurnMapState,
} from './eventMapper';
import { VSCODE_MCP_TOOL_PREFIX, type AcpMcpServerSpec } from '../server/clientToolBridge';

const execFileAsync = promisify(execFile);

/**
 * Antigravity delegate agent backed by `agy acp`.
 * Closely mirrors VS Code's `CodexAgent` (`src/vs/platform/agentHost/node/codex/codexAgent.ts`),
 * delegating session lifecycle, model discovery, streaming turns, and tool approvals
 * to Google Antigravity CLI over the Agent Client Protocol.
 */

export interface AntigravityAgentConfig {
  readonly cliExecutable?: string | null;
  readonly defaultMode?: string;
  readonly sandbox?: boolean;
  readonly dangerouslySkipPermissions?: boolean;
  readonly defaultWorkingDirectory?: string;
}

export interface PendingPermissionEntry {
  readonly toolCallId: string;
  readonly sessionUri: AhpUri;
  readonly chatUri: AhpUri;
  readonly turnId: string;
  readonly params: AcpRequestPermissionParams;
  resolve(outcome: { outcome: 'selected'; optionId: string } | { outcome: 'cancelled' }): void;
}

export interface PendingInputRequestEntry {
  readonly requestId: string;
  readonly sessionUri: AhpUri;
  readonly chatUri: AhpUri;
  readonly turnId: string;
  readonly request: ChatInputRequest;
  resolve(result: { response: ChatInputResponseKind; answers?: Record<string, ChatInputAnswer> }): void;
}

interface ActiveChatBinding {
  readonly sessionUri: AhpUri;
  readonly chatUri: AhpUri;
  readonly acpSessionId: string;
  cwd: string;
  currentModelId?: string;
  currentModeId?: string;
  sessionMode: AntigravitySessionMode;
  autoApprove: AntigravityAutoApproveLevel;
  activeTurn?: AntigravityTurnMapState;
  pendingPermission?: PendingPermissionEntry;
  pendingInput?: PendingInputRequestEntry;
}

export interface AgentProgressEvent {
  readonly sessionUri: AhpUri;
  readonly chatUri: AhpUri;
  readonly actions: StateAction[];
  readonly title?: string;
  readonly activity?: string | null;
}

export interface AgentPermissionNeededEvent {
  readonly sessionUri: AhpUri;
  readonly chatUri: AhpUri;
  readonly turnId: string;
  readonly toolCallId: string;
  readonly params: AcpRequestPermissionParams;
}

export interface AgentPermissionClearedEvent {
  readonly sessionUri: AhpUri;
  readonly toolCallId: string;
}

export interface AgentInputRequestedEvent {
  readonly sessionUri: AhpUri;
  readonly chatUri: AhpUri;
  readonly turnId: string;
  readonly request: ChatInputRequest;
}

export interface AgentInputClearedEvent {
  readonly sessionUri: AhpUri;
  readonly requestId: string;
}

export interface AgentConfigChangedEvent {
  readonly sessionUri: AhpUri;
  readonly chatUri: AhpUri;
  readonly key: string;
  readonly value: unknown;
}

export const ANTIGRAVITY_MODE_CONFIG_KEY = 'mode';
export const ANTIGRAVITY_AUTO_APPROVE_CONFIG_KEY = 'autoApprove';
export const ANTIGRAVITY_THINKING_LEVEL_KEY = 'thinkingLevel';
export const ANTIGRAVITY_DEFAULT_MODEL_ALIAS = 'default';

export type AntigravitySessionMode = 'interactive' | 'plan';
export type AntigravityAutoApproveLevel = 'default' | 'autoApprove';

function defaultSessionModeFromConfig(config: AntigravityAgentConfig): AntigravitySessionMode {
  return config.defaultMode === 'plan' ? 'plan' : 'interactive';
}

function defaultAutoApproveFromConfig(config: AntigravityAgentConfig): AntigravityAutoApproveLevel {
  if (config.dangerouslySkipPermissions || config.defaultMode === 'auto') {
    return 'autoApprove';
  }
  return 'default';
}

function normalizeSessionMode(value: unknown, fallback: AntigravitySessionMode): AntigravitySessionMode {
  return value === 'plan' || value === 'interactive' ? value : fallback;
}

function normalizeAutoApprove(value: unknown, fallback: AntigravityAutoApproveLevel): AntigravityAutoApproveLevel {
  return value === 'default' || value === 'autoApprove' ? value : fallback;
}

const EFFORT_SUFFIX_RE = /-(low|medium|high|xhigh|max)$/i;

const EFFORT_LABELS: Record<string, string> = {
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra High',
  max: 'Max',
};

const EFFORT_ORDER = ['low', 'medium', 'high', 'xhigh', 'max'];

const DEFAULT_MODES: readonly AcpModeEntry[] = [
  { id: 'default', name: 'Default', description: 'Ask before edits and commands, per your permission settings.' },
  { id: 'accept-edits', name: 'Accept edits', description: 'Approve file edits in the workspace without asking.' },
  { id: 'auto', name: 'Auto', description: 'Approve edits and safe commands; ask before irreversible actions.' },
  { id: 'plan', name: 'Plan', description: 'Plan carefully before executing a task.' },
];

export function resolveAgyExecutable(configuredPath?: string | null): string {
  if (configuredPath && configuredPath.trim().length > 0) {
    return configuredPath.trim();
  }

  const candidates = [
    path.join(os.homedir(), '.gemini', 'bin', 'agy'),
    '/opt/homebrew/bin/agy',
    '/usr/local/bin/agy',
  ];

  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    } catch {
      // continue
    }
  }

  return 'agy';
}

export function uriToFsPath(uri: string | undefined, fallback: string): string {
  if (!uri) {
    return fallback;
  }
  if (uri.startsWith('file://')) {
    try {
      return fileURLToPath(uri);
    } catch {
      return fallback;
    }
  }
  return uri;
}

export function fsPathToUri(fsPath: string): string {
  return pathToFileURL(fsPath).toString();
}

export class AntigravityAgent extends EventEmitter {
  private _client: AntigravityAcpClient | undefined;
  private _connectPromise: Promise<AntigravityAcpClient> | undefined;
  private _models: SessionModelInfo[] = [];
  private _modes: AcpModeEntry[] = [...DEFAULT_MODES];
  private _defaultModelId: string | undefined;
  private _configOptions: AcpConfigOption[] = [];
  private _disposed = false;

  private readonly _bindingsByChat = new Map<AhpUri, ActiveChatBinding>();
  private readonly _bindingsByAcpSession = new Map<string, ActiveChatBinding>();
  private readonly _pendingPermissions = new Map<string, PendingPermissionEntry>();
  private readonly _pendingInputs = new Map<string, PendingInputRequestEntry>();

  constructor(
    private _config: AntigravityAgentConfig,
    private readonly _log: (line: string) => void = () => {},
  ) {
    super();
  }

  get models(): readonly SessionModelInfo[] {
    return this._models;
  }

  get defaultModelId(): string | undefined {
    return this._defaultModelId;
  }

  get defaultWorkingDirectory(): string {
    return this._config.defaultWorkingDirectory ?? os.homedir();
  }

  updateConfig(config: AntigravityAgentConfig): void {
    this._config = { ...this._config, ...config };
  }

  getAgentInfo(): AgentInfo {
    return {
      provider: ANTIGRAVITY_PROVIDER_ID,
      displayName: 'Antigravity',
      description: 'Google Antigravity coding agent powered by `agy acp`',
      models: [...this._models],
      capabilities: {
        multipleWorkingDirectories: {
          immutablePrimary: true,
        },
      },
    };
  }

  getSessionConfigSchema(): { schema: ConfigSchema; values: Record<string, unknown> } {
    const defaultMode = defaultSessionModeFromConfig(this._config);
    const defaultAutoApprove = defaultAutoApproveFromConfig(this._config);
    return {
      schema: {
        type: 'object',
        properties: {
          [ANTIGRAVITY_MODE_CONFIG_KEY]: {
            type: 'string',
            title: 'Mode',
            description: 'Antigravity execution mode for this session.',
            default: defaultMode,
            enum: ['interactive', 'plan'],
            enumLabels: ['Interactive', 'Plan'],
            enumDescriptions: [
              'Execute tasks interactively with Antigravity.',
              'Plan carefully before making edits or running commands.',
            ],
            sessionMutable: true,
            chatMutable: true,
          },
          [ANTIGRAVITY_AUTO_APPROVE_CONFIG_KEY]: {
            type: 'string',
            title: 'Permissions',
            description: 'How Antigravity handles tool call approvals.',
            default: defaultAutoApprove,
            enum: ['default', 'autoApprove'],
            enumLabels: ['Default permissions', 'Allow all'],
            enumDescriptions: [
              'Ask before edits and commands, per your permission settings.',
              'Run all tool calls without asking for approval.',
            ],
            sessionMutable: true,
            chatMutable: true,
          },
        },
      },
      values: {
        [ANTIGRAVITY_MODE_CONFIG_KEY]: defaultMode,
        [ANTIGRAVITY_AUTO_APPROVE_CONFIG_KEY]: defaultAutoApprove,
      },
    };
  }

  resolveSessionConfigValues(incoming?: Record<string, unknown>): {
    schema: ConfigSchema;
    values: Record<string, unknown>;
  } {
    const base = this.getSessionConfigSchema();
    const values: Record<string, unknown> = { ...base.values };
    if (incoming) {
      for (const [key, prop] of Object.entries(base.schema.properties)) {
        if (!(key in incoming)) {
          continue;
        }
        const candidate = incoming[key];
        if (prop.enum && prop.enum.length > 0) {
          if (prop.enum.includes(candidate as string)) {
            values[key] = candidate;
          }
        } else if (candidate !== undefined) {
          values[key] = candidate;
        }
      }
    }
    return { schema: base.schema, values };
  }

  private _resolveAcpModeId(
    sessionMode: AntigravitySessionMode,
    autoApprove: AntigravityAutoApproveLevel,
  ): string {
    const availableIds = new Set(this._modes.map((m) => m.id));
    if (sessionMode === 'plan' && availableIds.has('plan')) {
      return 'plan';
    }
    if (autoApprove === 'autoApprove') {
      if (availableIds.has('auto')) {
        return 'auto';
      }
      if (availableIds.has('accept-edits')) {
        return 'accept-edits';
      }
    }
    if (this._config.defaultMode === 'accept-edits' && availableIds.has('accept-edits')) {
      return 'accept-edits';
    }
    return availableIds.has('default') ? 'default' : (this._modes[0]?.id ?? 'default');
  }

  async initialize(): Promise<void> {
    const client = await this._ensureClient();
    await this._discoverCatalog(client);
  }

  async listExternalSessions(): Promise<readonly AcpSessionListEntry[]> {
    try {
      const client = await this._ensureClient();
      const res = await client.request<{ sessions?: AcpSessionListEntry[] }>('session/list', {});
      return res?.sessions ?? [];
    } catch (err) {
      this._log(`[AntigravityAgent] session/list failed: ${err instanceof Error ? err.message : String(err)}`);
      return [];
    }
  }

  async createChatSession(options: {
    sessionUri: AhpUri;
    chatUri: AhpUri;
    workingDirectory?: AhpUri;
    config?: Record<string, unknown>;
    existingAcpSessionId?: string;
    mcpServers?: readonly AcpMcpServerSpec[];
  }): Promise<{ acpSessionId: string; cwd: string }> {
    const client = await this._ensureClient();
    const cwd = uriToFsPath(options.workingDirectory, this.defaultWorkingDirectory);
    const mcpServers = options.mcpServers ? [...options.mcpServers] : [];

    let acpSessionId = options.existingAcpSessionId;
    let currentModelId = this._defaultModelId;
    const sessionMode = normalizeSessionMode(
      options.config?.[ANTIGRAVITY_MODE_CONFIG_KEY],
      defaultSessionModeFromConfig(this._config),
    );
    const autoApprove = normalizeAutoApprove(
      options.config?.[ANTIGRAVITY_AUTO_APPROVE_CONFIG_KEY],
      defaultAutoApproveFromConfig(this._config),
    );
    let currentModeId = this._resolveAcpModeId(sessionMode, autoApprove);

    if (acpSessionId) {
      try {
        await client.request('session/resume', { sessionId: acpSessionId, cwd });
      } catch {
        await client.request('session/load', { sessionId: acpSessionId, cwd, mcpServers });
      }
      await this._applyMode(client, acpSessionId, currentModeId);
    } else {
      const res = await client.request<AcpSessionNewResult>('session/new', {
        cwd,
        mcpServers,
      });
      acpSessionId = res.sessionId;
      this._ingestCatalogFromSessionNew(res);
      currentModelId = res.models?.currentModelId ?? this._defaultModelId;
      currentModeId = this._resolveAcpModeId(sessionMode, autoApprove);
      if (currentModeId && currentModeId !== res.modes?.currentModeId) {
        await this._applyMode(client, acpSessionId, currentModeId);
      }
    }

    const binding: ActiveChatBinding = {
      sessionUri: options.sessionUri,
      chatUri: options.chatUri,
      acpSessionId,
      cwd,
      currentModelId,
      currentModeId,
      sessionMode,
      autoApprove,
    };

    this._bindingsByChat.set(options.chatUri, binding);
    this._bindingsByAcpSession.set(acpSessionId, binding);
    this._log(`[AntigravityAgent] Bound chat ${options.chatUri} -> acpSession ${acpSessionId} (cwd=${cwd})`);
    return { acpSessionId, cwd };
  }

  async setSessionConfig(chatUri: AhpUri, key: string, value: unknown): Promise<void> {
    await this.setSessionConfigs(chatUri, { [key]: value });
  }

  async setSessionConfigs(chatUri: AhpUri, entries: Record<string, unknown>): Promise<void> {
    const binding = this._bindingsByChat.get(chatUri);
    if (!binding) {
      return;
    }

    let modeOrApprovalChanged = false;
    const otherEntries: Array<[string, string]> = [];

    for (const [key, value] of Object.entries(entries)) {
      if (typeof value !== 'string') {
        continue;
      }
      if (key === ANTIGRAVITY_MODE_CONFIG_KEY) {
        binding.sessionMode = normalizeSessionMode(value, binding.sessionMode);
        modeOrApprovalChanged = true;
      } else if (key === ANTIGRAVITY_AUTO_APPROVE_CONFIG_KEY) {
        binding.autoApprove = normalizeAutoApprove(value, binding.autoApprove);
        modeOrApprovalChanged = true;
      } else {
        otherEntries.push([key, value]);
      }
    }

    if (!modeOrApprovalChanged && otherEntries.length === 0) {
      return;
    }

    const client = await this._ensureClient();
    if (modeOrApprovalChanged) {
      const nextAcpMode = this._resolveAcpModeId(binding.sessionMode, binding.autoApprove);
      if (nextAcpMode !== binding.currentModeId) {
        await this._applyMode(client, binding.acpSessionId, nextAcpMode);
        binding.currentModeId = nextAcpMode;
      }
      this._log(
        `[AntigravityAgent] Updated session config (${Object.keys(entries).join(', ')}) -> mode=${binding.sessionMode}, autoApprove=${binding.autoApprove}, acpMode=${nextAcpMode}`,
      );
    }

    for (const [key, value] of otherEntries) {
      try {
        await client.request('session/set_config_option', {
          sessionId: binding.acpSessionId,
          configId: key,
          value,
        });
      } catch (err) {
        this._log(
          `[AntigravityAgent] Ignoring unsupported session config option ${key}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }

  async sendMessage(options: {
    sessionUri: AhpUri;
    chatUri: AhpUri;
    turnId: string;
    message: Message;
    workingDirectory?: AhpUri;
    config?: Record<string, unknown>;
    mcpServers?: readonly AcpMcpServerSpec[];
  }): Promise<void> {
    let binding = this._bindingsByChat.get(options.chatUri);
    if (!binding) {
      await this.createChatSession({
        sessionUri: options.sessionUri,
        chatUri: options.chatUri,
        workingDirectory: options.workingDirectory,
        config: options.config,
        mcpServers: options.mcpServers,
      });
      binding = this._bindingsByChat.get(options.chatUri)!;
    }

    const client = await this._ensureClient();

    // Apply model selection if requested
    if (options.message.model?.id) {
      await this._applyModelSelection(client, binding, options.message.model);
    }

    const mapState = createTurnMapState(options.turnId);
    binding.activeTurn = mapState;

    let nextPromptBlocks = await this._buildPromptBlocks(options.message);
    let lastResult: AcpPromptResult | undefined;
    let cancelledByUser = false;
    const MAX_INTERACTIVE_ROUNDS = 8;

    try {
      for (let round = 0; round < MAX_INTERACTIVE_ROUNDS; round++) {
        if (round > 0) {
          resetTurnPromptSegment(mapState);
        }

        lastResult = await client.request<AcpPromptResult>('session/prompt', {
          sessionId: binding.acpSessionId,
          prompt: nextPromptBlocks,
        });

        if (lastResult?.stopReason === 'cancelled') {
          cancelledByUser = true;
          break;
        }

        // 1. If Antigravity called `ask_question`, present VS Code's native interactive Question Carousel
        //    and feed the user's answer right back into the same turn.
        if (mapState.pendingQuestions && mapState.pendingQuestions.questions.length > 0) {
          const captured = mapState.pendingQuestions;
          mapState.handledQuestionToolCallIds.add(captured.toolCallId);
          mapState.pendingQuestions = undefined;
          const requestId = `ask-${crypto.randomUUID()}`;
          const inputReq = buildAskQuestionInputRequest(requestId, captured.questions);
          const inputResult = await this._awaitChatInputRequest(binding, options.turnId, inputReq);
          const answerText = formatInputAnswersForAgent(
            captured.questions,
            inputResult.response,
            inputResult.answers,
          );
          if (!answerText) {
            if (inputResult.response === ChatInputResponseKind.Cancel) {
              cancelledByUser = true;
            }
            break;
          }
          nextPromptBlocks = [{ type: 'text', text: answerText }];
          continue;
        }

        // 2. If in Plan Mode and Antigravity produced a plan, present VS Code's native Plan Review card
        //    with "Implement Plan" / "Approve Plan Only" / revision feedback actions.
        const planContent = mapState.accumulatedMarkdown.trim();
        if (binding.sessionMode === 'plan' && planContent.length > 0) {
          const requestId = `plan-review-${crypto.randomUUID()}`;
          const answerQuestionId = 'planAction';
          const planReviewReq: ChatInputRequest = {
            id: requestId,
            planReview: {
              title: 'Review Plan',
              content: planContent,
              canProvideFeedback: true,
              answerQuestionId,
              actions: [
                {
                  id: 'interactive',
                  label: 'Implement Plan',
                  description: 'Switch to Interactive mode and implement this plan.',
                  default: true,
                },
                {
                  id: 'exit_only',
                  label: 'Approve Plan Only',
                  description: 'Approve the plan without executing it.',
                },
              ],
            },
            _meta: { purpose: 'planReview' },
          };

          const reviewResult = await this._awaitChatInputRequest(binding, options.turnId, planReviewReq);
          if (reviewResult.response !== ChatInputResponseKind.Accept) {
            if (reviewResult.response === ChatInputResponseKind.Cancel) {
              cancelledByUser = true;
            }
            break;
          }

          const actionAns = reviewResult.answers?.[answerQuestionId];
          let actionId: string | undefined;
          let feedback: string | undefined;
          if (actionAns && actionAns.state !== ChatInputAnswerState.Skipped) {
            if (actionAns.value.kind === ChatInputAnswerValueKind.Selected) {
              actionId = actionAns.value.value;
              feedback = actionAns.value.freeformValues?.find((v) => v.trim().length > 0)?.trim();
            } else if (actionAns.value.kind === ChatInputAnswerValueKind.Text) {
              feedback = actionAns.value.value.trim();
            }
          }

          if (actionId === 'exit_only') {
            break;
          }

          if (actionId === 'interactive') {
            binding.sessionMode = 'interactive';
            const nextAcpMode = this._resolveAcpModeId(binding.sessionMode, binding.autoApprove);
            if (nextAcpMode !== binding.currentModeId) {
              await this._applyMode(client, binding.acpSessionId, nextAcpMode);
              binding.currentModeId = nextAcpMode;
            }
            this.emit('configChanged', {
              sessionUri: binding.sessionUri,
              chatUri: binding.chatUri,
              key: ANTIGRAVITY_MODE_CONFIG_KEY,
              value: 'interactive',
            } satisfies AgentConfigChangedEvent);
            const implementPrompt = feedback
              ? `Proceed with implementing the approved plan, incorporating this feedback:\n\n${feedback}`
              : 'Proceed with implementing the approved plan.';
            nextPromptBlocks = [{ type: 'text', text: implementPrompt }];
            continue;
          }

          if (feedback) {
            nextPromptBlocks = [
              {
                type: 'text',
                text: `Please revise the plan based on this feedback:\n\n${feedback}`,
              },
            ];
            continue;
          }

          break;
        }

        break;
      }

      const finalActions = finalizeTurnMapState(mapState);
      if (lastResult?.usage) {
        finalActions.push({
          type: ActionType.ChatUsage,
          turnId: options.turnId,
          usage: {
            inputTokens: lastResult.usage.inputTokens,
            outputTokens: lastResult.usage.outputTokens,
            cacheReadTokens: lastResult.usage.cachedReadTokens,
            model: binding.currentModelId,
          },
        });
      }

      const duration = Math.max(0, Date.now() - mapState.startedAtMs);
      if (cancelledByUser || lastResult?.stopReason === 'cancelled') {
        finalActions.push({
          type: ActionType.ChatTurnCancelled,
          turnId: options.turnId,
          duration,
        });
      } else {
        finalActions.push({
          type: ActionType.ChatTurnComplete,
          turnId: options.turnId,
          duration,
        });
      }

      binding.activeTurn = undefined;
      this.emit('progress', {
        sessionUri: binding.sessionUri,
        chatUri: binding.chatUri,
        actions: finalActions,
        activity: null,
      } satisfies AgentProgressEvent);
    } catch (err) {
      const finalActions = finalizeTurnMapState(mapState);
      const duration = Math.max(0, Date.now() - mapState.startedAtMs);
      const message = err instanceof Error ? err.message : String(err);
      finalActions.push({
        type: ActionType.ChatError,
        turnId: options.turnId,
        duration,
        part: {
          kind: ResponsePartKind.Error,
          error: {
            errorType: 'antigravity_error',
            message,
          },
        },
      });
      binding.activeTurn = undefined;
      this.emit('progress', {
        sessionUri: binding.sessionUri,
        chatUri: binding.chatUri,
        actions: finalActions,
        activity: null,
      } satisfies AgentProgressEvent);
    }
  }

  cancelTurn(chatUri: AhpUri): void {
    const binding = this._bindingsByChat.get(chatUri);
    if (!binding) {
      return;
    }
    if (binding.pendingPermission) {
      this._pendingPermissions.delete(binding.pendingPermission.toolCallId);
      binding.pendingPermission.resolve({ outcome: 'cancelled' });
      this.emit('permissionCleared', {
        sessionUri: binding.sessionUri,
        toolCallId: binding.pendingPermission.toolCallId,
      } satisfies AgentPermissionClearedEvent);
      binding.pendingPermission = undefined;
    }
    if (binding.pendingInput) {
      const pending = binding.pendingInput;
      this._pendingInputs.delete(pending.requestId);
      binding.pendingInput = undefined;
      this.emit('progress', {
        sessionUri: binding.sessionUri,
        chatUri: binding.chatUri,
        actions: [
          {
            type: ActionType.ChatInputCompleted,
            requestId: pending.requestId,
            response: ChatInputResponseKind.Cancel,
          },
        ],
        activity: null,
      } satisfies AgentProgressEvent);
      this.emit('inputCleared', {
        sessionUri: binding.sessionUri,
        requestId: pending.requestId,
      } satisfies AgentInputClearedEvent);
      pending.resolve({ response: ChatInputResponseKind.Cancel });
    }
    if (this._client && !this._client.isDisposed) {
      this._client.notify('session/cancel', { sessionId: binding.acpSessionId });
    }
  }

  respondToInputRequest(
    requestId: string,
    response: ChatInputResponseKind,
    answers?: Record<string, ChatInputAnswer>,
  ): boolean {
    const pending = this._pendingInputs.get(requestId);
    if (!pending) {
      return false;
    }
    this._pendingInputs.delete(requestId);

    const binding = this._bindingsByChat.get(pending.chatUri);
    if (binding?.pendingInput?.requestId === requestId) {
      binding.pendingInput = undefined;
    }

    this.emit('inputCleared', {
      sessionUri: pending.sessionUri,
      requestId,
    } satisfies AgentInputClearedEvent);

    pending.resolve({ response, answers });
    return true;
  }

  private async _awaitChatInputRequest(
    binding: ActiveChatBinding,
    turnId: string,
    request: ChatInputRequest,
  ): Promise<{ response: ChatInputResponseKind; answers?: Record<string, ChatInputAnswer> }> {
    this.emit('progress', {
      sessionUri: binding.sessionUri,
      chatUri: binding.chatUri,
      actions: [
        {
          type: ActionType.ChatInputRequested,
          request,
        },
      ],
      activity: request.planReview ? 'Waiting for plan review…' : 'Waiting for your answer…',
    } satisfies AgentProgressEvent);

    this.emit('inputRequested', {
      sessionUri: binding.sessionUri,
      chatUri: binding.chatUri,
      turnId,
      request,
    } satisfies AgentInputRequestedEvent);

    return new Promise((resolve) => {
      const entry: PendingInputRequestEntry = {
        requestId: request.id,
        sessionUri: binding.sessionUri,
        chatUri: binding.chatUri,
        turnId,
        request,
        resolve,
      };
      this._pendingInputs.set(request.id, entry);
      binding.pendingInput = entry;
    });
  }

  respondToPermission(
    toolCallId: string,
    approved: boolean,
    selectedOptionId?: string,
  ): boolean {
    const pending = this._pendingPermissions.get(toolCallId);
    if (!pending) {
      return false;
    }
    this._pendingPermissions.delete(toolCallId);

    const binding = this._bindingsByChat.get(pending.chatUri);
    if (binding?.pendingPermission?.toolCallId === toolCallId) {
      binding.pendingPermission = undefined;
    }

    if (selectedOptionId) {
      pending.resolve({ outcome: 'selected', optionId: selectedOptionId });
    } else if (approved) {
      const allowOpt =
        pending.params.options.find((o) => o.kind === 'allow_once') ??
        pending.params.options.find((o) => o.kind.startsWith('allow')) ??
        pending.params.options[0];
      if (allowOpt) {
        pending.resolve({ outcome: 'selected', optionId: allowOpt.optionId });
      } else {
        pending.resolve({ outcome: 'cancelled' });
      }
    } else {
      const rejectOpt =
        pending.params.options.find((o) => o.kind === 'reject_once') ??
        pending.params.options.find((o) => o.kind.startsWith('reject'));
      if (rejectOpt) {
        pending.resolve({ outcome: 'selected', optionId: rejectOpt.optionId });
      } else {
        pending.resolve({ outcome: 'cancelled' });
      }
    }

    this.emit('permissionCleared', {
      sessionUri: pending.sessionUri,
      toolCallId,
    } satisfies AgentPermissionClearedEvent);
    return true;
  }

  async disposeChatSession(chatUri: AhpUri): Promise<void> {
    const binding = this._bindingsByChat.get(chatUri);
    if (!binding) {
      return;
    }
    this.cancelTurn(chatUri);
    this._bindingsByChat.delete(chatUri);
    this._bindingsByAcpSession.delete(binding.acpSessionId);

    if (this._client && !this._client.isDisposed) {
      try {
        await this._client.request('session/close', { sessionId: binding.acpSessionId });
      } catch {
        // best-effort close
      }
    }
  }

  dispose(): void {
    this._disposed = true;
    for (const [, pending] of this._pendingPermissions) {
      pending.resolve({ outcome: 'cancelled' });
    }
    this._pendingPermissions.clear();
    for (const [, pending] of this._pendingInputs) {
      pending.resolve({ response: ChatInputResponseKind.Cancel });
    }
    this._pendingInputs.clear();
    this._bindingsByChat.clear();
    this._bindingsByAcpSession.clear();
    this._client?.dispose();
    this._client = undefined;
    this._connectPromise = undefined;
  }

  private async _ensureClient(): Promise<AntigravityAcpClient> {
    if (this._disposed) {
      throw new Error('AntigravityAgent is disposed');
    }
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
    const exe = resolveAgyExecutable(this._config.cliExecutable);
    const args: string[] = [];
    if (this._config.sandbox) {
      args.push('--sandbox');
    }
    if (this._config.dangerouslySkipPermissions) {
      args.push('--dangerously-skip-permissions');
    }

    const cwd = this.defaultWorkingDirectory;
    this._log(`[AntigravityAgent] Spawning: ${exe} acp ${args.join(' ')} (cwd=${cwd})`);
    const child = spawnAgyAcp(exe, args, cwd);
    const client = new AntigravityAcpClient(transportFromChildProcess(child), this._log);

    client.on('exit', ({ code, signal }: { code: number | null; signal: string | null }) => {
      this._log(`[AntigravityAgent] agy acp exited (code=${code}, signal=${signal})`);
      if (this._client === client) {
        this._client = undefined;
      }
      this._bindingsByChat.clear();
      this._bindingsByAcpSession.clear();
    });

    client.onNotification('session/update', (rawParams) => {
      this._handleSessionUpdate(rawParams as AcpSessionUpdateParams);
    });

    client.onRequest('session/request_permission', (rawParams) => {
      return this._handlePermissionRequest(rawParams as AcpRequestPermissionParams);
    });

    const initResult = await client.request<{ agentInfo?: { name?: string; version?: string } }>('initialize', {
      protocolVersion: 1,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
      },
      clientInfo: {
        name: 'vscode-antigravity-agent',
        version: '0.1.0',
      },
    });

    this._log(
      `[AntigravityAgent] Connected to ${initResult?.agentInfo?.name ?? 'Antigravity ACP'} v${initResult?.agentInfo?.version ?? 'unknown'}`,
    );
    this._client = client;
    return client;
  }

  private async _discoverCatalog(client: AntigravityAcpClient): Promise<void> {
    try {
      const probe = await client.request<AcpSessionNewResult>('session/new', {
        cwd: this.defaultWorkingDirectory,
        mcpServers: [],
      });
      this._ingestCatalogFromSessionNew(probe);
      try {
        await client.request('session/close', { sessionId: probe.sessionId });
      } catch {
        // ignore close errors on probe session
      }
      this.emit('modelsChanged', this._models);
      return;
    } catch (err) {
      this._log(`[AntigravityAgent] ACP catalog probe failed, trying CLI fallback: ${err instanceof Error ? err.message : String(err)}`);
    }

    // Fallback: parse `agy models`
    try {
      const exe = resolveAgyExecutable(this._config.cliExecutable);
      const { stdout } = await execFileAsync(exe, ['models'], { timeout: 10000 });
      const parsed: AcpModelEntry[] = [];
      for (const line of stdout.split('\n')) {
        const match = /^([a-z0-9._-]+)\s+(.+)$/i.exec(line.trim());
        if (match) {
          parsed.push({ modelId: match[1], name: match[2].trim() });
        }
      }
      if (parsed.length > 0) {
        this._models = this._toSessionModels(parsed);
        this._defaultModelId = parsed[0].modelId;
        this.emit('modelsChanged', this._models);
      }
    } catch (err) {
      this._log(`[AntigravityAgent] agy models fallback failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private _ingestCatalogFromSessionNew(res: AcpSessionNewResult): void {
    if (res.modes?.availableModes && res.modes.availableModes.length > 0) {
      this._modes = [...res.modes.availableModes];
    }
    if (res.configOptions && res.configOptions.length > 0) {
      this._configOptions = [...res.configOptions];
    }
    if (res.models?.availableModels && res.models.availableModels.length > 0) {
      this._defaultModelId = res.models.currentModelId ?? res.models.availableModels[0].modelId;
      this._models = this._toSessionModels(res.models.availableModels);
    }
  }

  private _toSessionModels(entries: readonly AcpModelEntry[]): SessionModelInfo[] {
    // Group models by base family with native `thinkingLevel` configSchema (mirroring CodexAgent)
    const familyMap = new Map<
      string,
      {
        baseId: string;
        displayName: string;
        efforts: Set<string>;
        concreteIds: Map<string, string>;
      }
    >();

    for (const entry of entries) {
      const match = EFFORT_SUFFIX_RE.exec(entry.modelId);
      const baseId = match ? entry.modelId.slice(0, -match[0].length) : entry.modelId;
      const effort = match ? match[1].toLowerCase() : undefined;
      const cleanName = entry.name.replace(/\s*\((Low|Medium|High|XHigh|Max)\)\s*$/i, '').trim() || baseId;

      let group = familyMap.get(baseId);
      if (!group) {
        group = {
          baseId,
          displayName: cleanName,
          efforts: new Set(),
          concreteIds: new Map(),
        };
        familyMap.set(baseId, group);
      }
      if (effort) {
        group.efforts.add(effort);
        group.concreteIds.set(effort, entry.modelId);
      } else {
        group.concreteIds.set('', entry.modelId);
      }
    }

    const models: SessionModelInfo[] = [];

    // Surface Antigravity's active default model first alphabetically so fresh chats never
    // accidentally default to a region-restricted model (like Gemini 3.1 Pro).
    const defaultConcrete = this._defaultModelId ?? entries[0]?.modelId;
    const defaultEntry = entries.find((e) => e.modelId === defaultConcrete) ?? entries[0];
    if (defaultEntry) {
      const defaultMatch = EFFORT_SUFFIX_RE.exec(defaultEntry.modelId);
      const defaultBase = defaultMatch
        ? defaultEntry.modelId.slice(0, -defaultMatch[0].length)
        : defaultEntry.modelId;
      const defaultGroup = familyMap.get(defaultBase);
      const defaultEfforts = defaultGroup
        ? [...defaultGroup.efforts].sort(
            (a, b) => EFFORT_ORDER.indexOf(a) - EFFORT_ORDER.indexOf(b),
          )
        : [];
      const defaultEffort = defaultMatch ? defaultMatch[1].toLowerCase() : defaultEfforts[0];

      models.push({
        id: ANTIGRAVITY_DEFAULT_MODEL_ALIAS,
        provider: ANTIGRAVITY_PROVIDER_ID,
        name: `Antigravity Default (${defaultGroup?.displayName ?? defaultEntry.name})`,
        vendor: 'Google Antigravity',
        maxContextWindow: 1_048_576,
        maxOutputTokens: 65_536,
        supportsVision: true,
        policyState: PolicyState.Enabled,
        ...(defaultEfforts.length > 0
          ? {
              configSchema: {
                type: 'object',
                properties: {
                  [ANTIGRAVITY_THINKING_LEVEL_KEY]: {
                    type: 'string',
                    title: 'Effort Level',
                    description: 'Controls how much reasoning effort Antigravity uses.',
                    default: defaultEffort,
                    enum: defaultEfforts,
                    enumLabels: defaultEfforts.map((e) => EFFORT_LABELS[e] ?? e),
                  },
                },
              },
            }
          : {}),
      });
    }

    for (const [, group] of familyMap) {
      const efforts = [...group.efforts].sort(
        (a, b) => EFFORT_ORDER.indexOf(a) - EFFORT_ORDER.indexOf(b),
      );
      const defaultEffort = efforts.includes('medium')
        ? 'medium'
        : efforts.includes('high')
          ? 'high'
          : efforts[0];

      models.push({
        id: group.baseId,
        provider: ANTIGRAVITY_PROVIDER_ID,
        name: group.displayName,
        vendor: 'Google Antigravity',
        maxContextWindow: 1_048_576,
        maxOutputTokens: 65_536,
        supportsVision: true,
        policyState: PolicyState.Enabled,
        ...(efforts.length > 0
          ? {
              configSchema: {
                type: 'object',
                properties: {
                  [ANTIGRAVITY_THINKING_LEVEL_KEY]: {
                    type: 'string',
                    title: 'Effort Level',
                    description: 'Controls how much reasoning effort Antigravity uses.',
                    default: defaultEffort,
                    enum: efforts,
                    enumLabels: efforts.map((e) => EFFORT_LABELS[e] ?? e),
                  },
                },
              },
            }
          : {}),
      });
    }

    return models;
  }

  private async _applyMode(client: AntigravityAcpClient, acpSessionId: string, modeId: string): Promise<void> {
    try {
      await client.request('session/set_mode', { sessionId: acpSessionId, modeId });
    } catch {
      try {
        await client.request('session/set_config_option', {
          sessionId: acpSessionId,
          configId: 'mode',
          value: modeId,
        });
      } catch (err) {
        this._log(`[AntigravityAgent] Failed to set mode=${modeId}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  private async _applyModelSelection(
    client: AntigravityAcpClient,
    binding: ActiveChatBinding,
    model: ModelSelection,
  ): Promise<void> {
    if (!model.id) {
      return;
    }

    const requestedEffort =
      typeof model.config?.[ANTIGRAVITY_THINKING_LEVEL_KEY] === 'string'
        ? model.config[ANTIGRAVITY_THINKING_LEVEL_KEY].toLowerCase()
        : undefined;

    let baseModel = model.id;
    let effort = requestedEffort;

    if (model.id === ANTIGRAVITY_DEFAULT_MODEL_ALIAS) {
      const def = this._defaultModelId ?? 'gemini-4-carbon-medium';
      const defMatch = EFFORT_SUFFIX_RE.exec(def);
      baseModel = defMatch ? def.slice(0, -defMatch[0].length) : def;
      effort = requestedEffort ?? (defMatch ? defMatch[1].toLowerCase() : undefined);
    } else {
      const suffixMatch = EFFORT_SUFFIX_RE.exec(model.id);
      if (suffixMatch) {
        baseModel = model.id.slice(0, -suffixMatch[0].length);
        effort = requestedEffort ?? suffixMatch[1].toLowerCase();
      } else if (!effort) {
        const modelInfo = this._models.find((m) => m.id === model.id);
        const defEffort = modelInfo?.configSchema?.properties?.[ANTIGRAVITY_THINKING_LEVEL_KEY]?.default;
        if (typeof defEffort === 'string') {
          effort = defEffort.toLowerCase();
        }
      }
    }

    const targetModelId = effort ? `${baseModel}-${effort}` : baseModel;
    if (binding.currentModelId === targetModelId) {
      return;
    }

    // Try ACP `session/set_model` first, then `session/set_config_option` (model + thought_level)
    try {
      await client.request('session/set_model', {
        sessionId: binding.acpSessionId,
        modelId: targetModelId,
      });
      binding.currentModelId = targetModelId;
      return;
    } catch {
      // Fall back to configOptions (model family + thought_level)
    }

    try {
      await client.request('session/set_config_option', {
        sessionId: binding.acpSessionId,
        configId: 'model',
        value: baseModel,
      });
      if (effort) {
        await client.request('session/set_config_option', {
          sessionId: binding.acpSessionId,
          configId: 'thought_level',
          value: effort,
        });
      }
      binding.currentModelId = targetModelId;
    } catch (err) {
      this._log(
        `[AntigravityAgent] Failed to switch model to ${targetModelId}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  private async _buildPromptBlocks(message: Message): Promise<AcpPromptContentBlock[]> {
    const blocks: AcpPromptContentBlock[] = [];
    const contextLines: string[] = [];

    if (Array.isArray(message.attachments)) {
      for (const att of message.attachments) {
        if (
          att.type === MessageAttachmentKind.EmbeddedResource &&
          att.data &&
          att.contentType?.startsWith('image/')
        ) {
          blocks.push({
            type: 'image',
            data: att.data,
            mimeType: att.contentType,
          });
        } else if (att.type === MessageAttachmentKind.Resource && att.uri) {
          const fsPath = uriToFsPath(att.uri, att.uri);
          contextLines.push(`Attached file: ${fsPath}`);
        } else if (att.modelRepresentation) {
          contextLines.push(att.modelRepresentation);
        }
      }
    }

    const prefix = contextLines.length > 0 ? `${contextLines.join('\n')}\n\n` : '';
    blocks.push({
      type: 'text',
      text: `${prefix}${message.text}`,
    });

    return blocks;
  }

  private _handleSessionUpdate(params: AcpSessionUpdateParams): void {
    if (!params?.sessionId || !params.update) {
      return;
    }
    const binding = this._bindingsByAcpSession.get(params.sessionId);
    if (!binding) {
      return;
    }

    if (!binding.activeTurn) {
      // Handle out-of-turn metadata updates such as session title
      if (params.update.sessionUpdate === 'session_info_update' && typeof params.update.title === 'string') {
        this.emit('progress', {
          sessionUri: binding.sessionUri,
          chatUri: binding.chatUri,
          actions: [],
          title: params.update.title.trim(),
        } satisfies AgentProgressEvent);
      }
      return;
    }

    const mapped = mapAcpSessionUpdate(binding.activeTurn, params.update);
    if (mapped.actions.length > 0 || mapped.title !== undefined || mapped.activity !== undefined) {
      this.emit('progress', {
        sessionUri: binding.sessionUri,
        chatUri: binding.chatUri,
        actions: mapped.actions,
        title: mapped.title,
        activity: mapped.activity,
      } satisfies AgentProgressEvent);
    }
  }

  private async _handlePermissionRequest(
    params: AcpRequestPermissionParams,
  ): Promise<{ result: { outcome: { outcome: 'selected'; optionId: string } | { outcome: 'cancelled' } } }> {
    const binding = this._bindingsByAcpSession.get(params.sessionId);
    if (!binding || !binding.activeTurn) {
      const allowOnce = params.options?.find((o) => o.kind === 'allow_once') ?? params.options?.[0];
      return {
        result: {
          outcome: allowOnce
            ? { outcome: 'selected', optionId: allowOnce.optionId }
            : { outcome: 'cancelled' },
        },
      };
    }

    // Always auto-approve calls to our bridged VS Code client-tool MCP server on the ACP side,
    // because VS Code itself handles tool confirmation (or pre-approval under Allow all)
    // when executing the tool via AHP `ToolClientExecution`.
    const isBridgedVsCodeTool =
      Boolean(params.toolCall.name?.startsWith(VSCODE_MCP_TOOL_PREFIX)) ||
      Boolean(params.toolCall.title?.includes(VSCODE_MCP_TOOL_PREFIX));

    // Honor session-level autoApprove permissions immediately when configured
    const shouldAutoApprove = isBridgedVsCodeTool || binding.autoApprove === 'autoApprove';
    if (shouldAutoApprove) {
      const allowOpt =
        params.options?.find((o) => o.kind === 'allow_always') ??
        params.options?.find((o) => o.kind === 'allow_once') ??
        params.options?.find((o) => o.kind.startsWith('allow'));
      if (allowOpt) {
        this._log(
          `[AntigravityAgent] Auto-approved tool ${params.toolCall.toolCallId} (${params.toolCall.name ?? params.toolCall.kind ?? 'tool'}) (${isBridgedVsCodeTool ? 'vscode client tool' : `autoApprove=${binding.autoApprove}`})`,
        );
        return {
          result: {
            outcome: { outcome: 'selected', optionId: allowOpt.optionId },
          },
        };
      }
    }

    const actions = mapAcpPermissionRequest(binding.activeTurn, params);
    const toolCallId = params.toolCall.toolCallId;
    const turnId = binding.activeTurn.turnId;

    this.emit('progress', {
      sessionUri: binding.sessionUri,
      chatUri: binding.chatUri,
      actions,
      activity: `Waiting for approval: ${params.toolCall.title ?? params.toolCall.name ?? 'tool'}`,
    } satisfies AgentProgressEvent);

    this.emit('permissionNeeded', {
      sessionUri: binding.sessionUri,
      chatUri: binding.chatUri,
      turnId,
      toolCallId,
      params,
    } satisfies AgentPermissionNeededEvent);

    const outcome = await new Promise<
      { outcome: 'selected'; optionId: string } | { outcome: 'cancelled' }
    >((resolve) => {
      const entry: PendingPermissionEntry = {
        toolCallId,
        sessionUri: binding.sessionUri,
        chatUri: binding.chatUri,
        turnId,
        params,
        resolve,
      };
      this._pendingPermissions.set(toolCallId, entry);
      binding.pendingPermission = entry;
    });

    // Ensure tool transitions cleanly if client approved via options
    if (outcome.outcome === 'selected') {
      const chosen = params.options.find((o) => o.optionId === outcome.optionId);
      const isApproved = !chosen || chosen.kind.startsWith('allow');
      if (isApproved && binding.activeTurn) {
        const track = binding.activeTurn.tools.get(toolCallId);
        if (track) {
          track.waitingConfirmation = false;
        }
        // Note: client's own `chat/toolCallConfirmed` action already transitioned the tool to `running`
      }
    }

    return { result: { outcome } };
  }
}

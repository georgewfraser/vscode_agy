import { execFile } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import * as vscode from 'vscode';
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
  type AcpSessionListEntry,
  type AcpSessionListResult,
  type AcpSessionNewResult,
  type AcpSessionUpdateParams,
} from './acpClient';
import {
  VSCODE_MCP_TOOL_PREFIX,
  VsCodeBrowserBridge,
  getSharedBrowserPagesPromptContext,
  isBridgedVsCodeToolName,
  type AcpMcpServerSpec,
} from './vscodeBrowserBridge';

const execFileAsync = promisify(execFile);

export const CHAT_SESSION_TYPE = 'antigravity';
export const DEFAULT_MODEL_ID = 'antigravity-default';

const EFFORT_SUFFIX_RE = /-(low|medium|high|xhigh|max)$/i;
const EFFORT_ORDER = ['low', 'medium', 'high', 'xhigh', 'max'];
const EFFORT_LABELS: Record<string, string> = {
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra High',
  max: 'Max',
};
const RECOMMENDED_PREFIX_RE = /^\(Recommended\)\s*/i;

export type AntigravityPermissionPreset = 'request-review' | 'auto' | 'turbo';
export type AntigravityChatMode = 'interactive' | 'plan';

export interface AgyCliSettings {
  readonly agentMode?: string;
  readonly toolPermission?: string;
}

export interface AntigravityConfig {
  readonly cliExecutable?: string | null;
  readonly defaultMode?: string | null;
  readonly defaultPermissions?: AntigravityPermissionPreset | null;
  readonly sandbox?: boolean;
  readonly dangerouslySkipPermissions?: boolean;
}

export function readAgyCliSettings(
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

export function resolveDefaultChatMode(
  cfg: AntigravityConfig,
  agySettings: AgyCliSettings,
  currentAcpModeId?: string,
): AntigravityChatMode {
  if (cfg.defaultMode === 'plan') {
    return 'plan';
  }
  if (!cfg.defaultMode && (agySettings.agentMode === 'plan' || currentAcpModeId === 'plan')) {
    return 'plan';
  }
  return 'interactive';
}

export function resolveDefaultPermissionPreset(
  cfg: AntigravityConfig,
  agySettings: AgyCliSettings,
  availableModes?: readonly AcpModeEntry[],
  currentAcpModeId?: string,
): AntigravityPermissionPreset {
  const autoAvailable = !availableModes || availableModes.length === 0 || availableModes.some((m) => m.id === 'auto');

  if (cfg.dangerouslySkipPermissions) {
    return 'turbo';
  }
  if (cfg.defaultPermissions === 'request-review' || cfg.defaultPermissions === 'turbo') {
    return cfg.defaultPermissions;
  }
  if (cfg.defaultPermissions === 'auto') {
    return autoAvailable ? 'auto' : 'request-review';
  }
  if (cfg.defaultMode === 'auto') {
    return autoAvailable ? 'auto' : 'request-review';
  }
  if (cfg.defaultMode === 'default' || cfg.defaultMode === 'accept-edits') {
    return 'request-review';
  }

  // Inherit from ~/.gemini/antigravity-cli/settings.json (`toolPermission` overrides `agentMode`).
  if (agySettings.toolPermission === 'always-proceed') {
    return 'turbo';
  }
  if (agySettings.toolPermission === 'strict') {
    return 'request-review';
  }
  if (agySettings.agentMode === 'auto') {
    return autoAvailable ? 'auto' : 'request-review';
  }
  if (agySettings.agentMode === '' || agySettings.agentMode === 'default' || agySettings.agentMode === 'accept-edits') {
    return 'request-review';
  }
  if (currentAcpModeId === 'auto' && autoAvailable) {
    return 'auto';
  }

  // Since agy CLI v1.5.7, omitted `agentMode` defaults to `auto` when supported, else `default` (request-review).
  return autoAvailable ? 'auto' : 'request-review';
}

export function resolveAcpModeIdForTurn(
  mode: AntigravityChatMode,
  permissions: AntigravityPermissionPreset,
  availableModes: readonly AcpModeEntry[],
): string {
  const ids = new Set(availableModes.map((m) => m.id));
  const hasModes = ids.size > 0;
  if (mode === 'plan') {
    return !hasModes || ids.has('plan') ? 'plan' : (availableModes[0]?.id ?? 'default');
  }
  if (permissions === 'auto') {
    if (!hasModes || ids.has('auto')) {
      return 'auto';
    }
    return ids.has('default') ? 'default' : (availableModes[0]?.id ?? 'default');
  }
  if (permissions === 'turbo') {
    if (ids.has('accept-edits')) {
      return 'accept-edits';
    }
    return !hasModes || ids.has('default') ? 'default' : (availableModes[0]?.id ?? 'default');
  }
  return !hasModes || ids.has('default') ? 'default' : (availableModes[0]?.id ?? 'default');
}

export class TurnYieldController {
  private readonly _inFlightTools = new Set<string>();
  private _cancelSent = false;

  constructor(
    private readonly _isYieldRequested: () => boolean,
    private readonly _onCancel: () => void,
  ) {}

  get cancelSent(): boolean {
    return this._cancelSent;
  }

  get hasInFlightTools(): boolean {
    return this._inFlightTools.size > 0;
  }

  isYieldRequested(): boolean {
    return this._isYieldRequested();
  }

  onToolCallStatus(toolCallId: string, status: string): void {
    const done = status === 'completed' || status === 'failed' || status === 'cancelled';
    if (done) {
      this._inFlightTools.delete(toolCallId);
      this.check();
    } else {
      this._inFlightTools.add(toolCallId);
    }
  }

  check(): boolean {
    if (this._cancelSent) {
      return true;
    }
    if (this._inFlightTools.size === 0 && this._isYieldRequested()) {
      this._cancelSent = true;
      this._onCancel();
      return true;
    }
    return false;
  }

  resetForRound(): void {
    this._inFlightTools.clear();
  }
}

interface ParsedQuestion {
  readonly question: string;
  readonly options: readonly string[];
  readonly isMultiSelect: boolean;
}

interface ActiveTurnContext {
  readonly stream: vscode.ChatResponseStream;
  readonly token: vscode.CancellationToken;
  readonly autoApprove: boolean;
  readonly yieldController: TurnYieldController;
  readonly onTitle?: (title: string) => void;
  thoughtId: string | undefined;
  thoughtCounter: number;
  accumulatedText: string;
  pendingQuestions?: { readonly toolCallId: string; readonly questions: readonly ParsedQuestion[] };
  readonly handledQuestionIds: Set<string>;
  readonly suppressedToolCallIds: Set<string>;
  suppressPostQuestionMarkdown: boolean;
  readonly toolTitles: Map<string, string>;
}

interface TrackedSession {
  readonly acpSessionId: string;
  readonly bridgeSessionKey: string;
  readonly cwd: string;
  currentModelId?: string;
  currentModeId?: string;
  activeTurn?: ActiveTurnContext;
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
  const normalized = rawName?.startsWith(VSCODE_MCP_TOOL_PREFIX)
    ? rawName.slice(VSCODE_MCP_TOOL_PREFIX.length)
    : rawName;
  const name = normalized ?? kind ?? 'Tool';
  switch (name) {
    case 'read_file':
      return 'Read File';
    case 'write_file':
      return 'Write File';
    case 'edit_file':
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

function formatToolInput(raw: unknown): string {
  if (raw === undefined || raw === null) {
    return '';
  }
  if (typeof raw === 'string') {
    return raw;
  }
  if (typeof raw === 'object') {
    const obj = raw as Record<string, unknown>;
    for (const key of ['CommandLine', 'command', 'Path', 'path']) {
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
    try {
      chunks.push(JSON.stringify(update.rawOutput, null, 2));
    } catch {
      // ignore
    }
  }
  if (Array.isArray(update.content)) {
    for (const item of update.content) {
      if (!item || typeof item !== 'object') {
        continue;
      }
      const block = item as Record<string, unknown>;
      if (block.type === 'content' && block.content && typeof block.content === 'object') {
        const inner = block.content as Record<string, unknown>;
        if (inner.type === 'text' && typeof inner.text === 'string' && inner.text.length > 0) {
          chunks.push(inner.text);
        }
      } else if (block.type === 'text' && typeof block.text === 'string' && block.text.length > 0) {
        chunks.push(block.text);
      } else if (block.type === 'diff' && typeof block.path === 'string') {
        chunks.push(`Modified ${block.path}`);
      }
    }
  }
  const combined = chunks.join('\n').trim();
  return combined.length > 16000 ? `${combined.slice(0, 16000)}\n…(truncated)` : combined;
}

function parseAskQuestions(raw: unknown): ParsedQuestion[] {
  if (!raw || typeof raw !== 'object') {
    return [];
  }
  const questions = (raw as Record<string, unknown>).questions;
  if (!Array.isArray(questions)) {
    return [];
  }
  const out: ParsedQuestion[] = [];
  for (const entry of questions) {
    if (!entry || typeof entry !== 'object') {
      continue;
    }
    const q = entry as Record<string, unknown>;
    const question = typeof q.question === 'string' ? q.question.trim() : '';
    if (!question) {
      continue;
    }
    const options = Array.isArray(q.options)
      ? q.options.filter((o): o is string => typeof o === 'string' && o.trim().length > 0).map((o) => o.trim())
      : [];
    out.push({ question, options, isMultiSelect: Boolean(q.is_multi_select ?? q.isMultiSelect) });
  }
  return out;
}

function formatPlanUpdate(raw: unknown): { summary: string; checklist: string } | undefined {
  let list: unknown[] | undefined;
  if (Array.isArray(raw)) {
    list = raw;
  } else if (raw && typeof raw === 'object') {
    const obj = raw as Record<string, unknown>;
    list = Array.isArray(obj.steps) ? obj.steps : Array.isArray(obj.entries) ? obj.entries : undefined;
  }
  if (!list || list.length === 0) {
    return undefined;
  }
  const lines: string[] = [];
  let done = 0;
  let activeTitle: string | undefined;
  for (const item of list) {
    if (!item || typeof item !== 'object') {
      continue;
    }
    const step = item as Record<string, unknown>;
    const title = typeof step.title === 'string' ? step.title.trim() : typeof step.content === 'string' ? step.content.trim() : '';
    if (!title) {
      continue;
    }
    const status = typeof step.status === 'string' ? step.status.toLowerCase() : 'pending';
    if (status === 'done' || status === 'completed') {
      done += 1;
      lines.push(`✓ ${title}`);
    } else if (status === 'in_progress' || status === 'in-progress') {
      activeTitle ??= title;
      lines.push(`▸ ${title} (in progress)`);
    } else if (status === 'skipped') {
      lines.push(`⊘ ${title} (skipped)`);
    } else if (status === 'failed') {
      lines.push(`✗ ${title} (failed)`);
    } else {
      lines.push(`○ ${title}`);
    }
  }
  if (lines.length === 0) {
    return undefined;
  }
  const summary = activeTitle
    ? `Plan (${done}/${lines.length}) — ${activeTitle}`
    : done === lines.length
      ? `Plan (${done}/${lines.length} completed)`
      : `Plan (${done}/${lines.length})`;
  return { summary, checklist: lines.join('\n') };
}

function formatCarouselAnswerValue(val: unknown): string {
  if (typeof val === 'string') {
    return val.trim();
  }
  if (typeof val === 'number' || typeof val === 'boolean') {
    return String(val);
  }
  if (Array.isArray(val)) {
    return val.map(formatCarouselAnswerValue).filter(Boolean).join(', ');
  }
  if (val && typeof val === 'object') {
    const obj = val as Record<string, unknown>;
    const freeform = typeof obj.freeformValue === 'string' ? obj.freeformValue.trim() : '';
    const selected = obj.selectedValue !== undefined ? formatCarouselAnswerValue(obj.selectedValue) : '';
    return [selected, freeform].filter(Boolean).join(', ');
  }
  return '';
}

export function buildLanguageModelCatalog(
  entries: readonly AcpModelEntry[],
  defaultModelId?: string,
): vscode.LanguageModelChatInformation[] {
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
    ? defaultMatch
      ? defaultConcrete.slice(0, -defaultMatch[0].length)
      : defaultConcrete
    : undefined;

  const models: vscode.LanguageModelChatInformation[] = [];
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

    models.push({
      id: group.baseId,
      name: group.name,
      family: group.baseId,
      version: '1',
      maxInputTokens: 1_048_576,
      maxOutputTokens: 65_536,
      maxContextWindowTokens: 1_048_576,
      capabilities: { imageInput: true, toolCalling: true },
      targetChatSessionType: CHAT_SESSION_TYPE,
      isUserSelectable: true,
      ...(isDefault ? { isDefault: true } : {}),
      ...(efforts.length > 0
        ? {
            configurationSchema: {
              properties: {
                thinkingLevel: {
                  type: 'string',
                  title: 'Effort Level',
                  description: 'Controls how much reasoning effort Antigravity uses.',
                  default: defaultEffort,
                  enum: efforts,
                  enumItemLabels: efforts.map((e) => EFFORT_LABELS[e] ?? e),
                  group: 'navigation',
                },
              },
            },
          }
        : {}),
    });
  }

  if (models.length === 0) {
    models.push({
      id: DEFAULT_MODEL_ID,
      name: 'Antigravity Default',
      family: 'antigravity',
      version: '1',
      maxInputTokens: 1_048_576,
      maxOutputTokens: 65_536,
      maxContextWindowTokens: 1_048_576,
      capabilities: { imageInput: true, toolCalling: true },
      targetChatSessionType: CHAT_SESSION_TYPE,
      isUserSelectable: true,
      isDefault: true,
    });
  } else if (!models.some((m) => m.isDefault)) {
    models[0] = { ...models[0], isDefault: true };
  }

  return models;
}

export function resolveConcreteModelId(
  requestedId: string | undefined,
  requestedEffort: string | undefined,
  models: readonly vscode.LanguageModelChatInformation[],
  defaultModelId?: string,
): { baseModel: string; effort?: string; targetModelId: string } | undefined {
  if (!requestedId) {
    return undefined;
  }
  if (requestedId === DEFAULT_MODEL_ID) {
    if (!defaultModelId) {
      return undefined;
    }
    const defMatch = EFFORT_SUFFIX_RE.exec(defaultModelId);
    const baseModel = defMatch ? defaultModelId.slice(0, -defMatch[0].length) : defaultModelId;
    const effort = requestedEffort?.toLowerCase() ?? (defMatch ? defMatch[1].toLowerCase() : undefined);
    return { baseModel, effort, targetModelId: effort ? `${baseModel}-${effort}` : baseModel };
  }
  const suffixMatch = EFFORT_SUFFIX_RE.exec(requestedId);
  const baseModel = suffixMatch ? requestedId.slice(0, -suffixMatch[0].length) : requestedId;
  let effort = requestedEffort?.toLowerCase() ?? (suffixMatch ? suffixMatch[1].toLowerCase() : undefined);
  if (!effort) {
    const info = models.find((m) => m.id === baseModel);
    const def = info?.configurationSchema?.properties?.thinkingLevel?.default;
    if (typeof def === 'string') {
      effort = def.toLowerCase();
    }
  }
  return { baseModel, effort, targetModelId: effort ? `${baseModel}-${effort}` : baseModel };
}

export class AntigravityChatBackend implements vscode.Disposable {
  private _client: AntigravityAcpClient | undefined;
  private _connectPromise: Promise<AntigravityAcpClient> | undefined;
  private _catalogLoaded = false;
  private _catalogPromise: Promise<void> | undefined;
  private _models: vscode.LanguageModelChatInformation[] = buildLanguageModelCatalog([]);
  private _modes: AcpModeEntry[] = [
    { id: 'default', name: 'Default' },
    { id: 'accept-edits', name: 'Accept Edits' },
    { id: 'auto', name: 'Auto' },
    { id: 'plan', name: 'Plan' },
  ];
  private _defaultModeId: string | undefined;
  private _defaultModelId: string | undefined;
  private _disposed = false;

  private readonly _sessions = new Map<string, TrackedSession>();
  private readonly _replayCollectors = new Map<string, Array<Record<string, unknown> & { readonly sessionUpdate: string }>>();
  private readonly _onDidChangeModels = new vscode.EventEmitter<void>();
  private readonly _bridge: VsCodeBrowserBridge;
  private _bridgeStartPromise: Promise<void> | undefined;
  readonly onDidChangeModels = this._onDidChangeModels.event;

  constructor(
    private _config: AntigravityConfig,
    private readonly _log: (line: string) => void = () => {},
    private readonly _getDefaultCwd: () => string = () => os.homedir(),
  ) {
    this._bridge = new VsCodeBrowserBridge(this._log);
  }

  get cliExecutable(): string {
    return resolveAgyExecutable(this._config.cliExecutable);
  }

  get isConnected(): boolean {
    return Boolean(this._client && !this._client.isDisposed);
  }

  get models(): readonly vscode.LanguageModelChatInformation[] {
    return this._models;
  }

  get modes(): readonly AcpModeEntry[] {
    return this._modes;
  }

  get defaultAcpModeId(): string | undefined {
    return this._defaultModeId;
  }

  updateConfig(config: AntigravityConfig): void {
    this._config = { ...config };
  }

  async ensureCatalog(): Promise<readonly vscode.LanguageModelChatInformation[]> {
    if (this._catalogLoaded) {
      return this._models;
    }
    if (!this._catalogPromise) {
      this._catalogPromise = this._loadCatalog().finally(() => {
        this._catalogPromise = undefined;
      });
    }
    await this._catalogPromise;
    return this._models;
  }

  async listSessions(): Promise<readonly AcpSessionListEntry[]> {
    try {
      const client = await this._ensureClient();
      const seen = new Set<string>();
      const out: AcpSessionListEntry[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < 10; page++) {
        const res = await client.request<AcpSessionListResult>('session/list', cursor ? { cursor } : {});
        for (const entry of res?.sessions ?? []) {
          if (entry?.sessionId && !seen.has(entry.sessionId)) {
            seen.add(entry.sessionId);
            out.push(entry);
          }
        }
        if (!res?.nextCursor || res.nextCursor === cursor) {
          break;
        }
        cursor = res.nextCursor;
      }
      return out;
    } catch (err) {
      this._log(`[Antigravity] session/list failed: ${err instanceof Error ? err.message : String(err)}`);
      return [];
    }
  }

  private async _prepareMcpServers(bridgeSessionKey: string): Promise<AcpMcpServerSpec[]> {
    try {
      if (!this._bridgeStartPromise) {
        this._bridgeStartPromise = this._bridge.start().catch((err) => {
          this._bridgeStartPromise = undefined;
          throw err;
        });
      }
      await this._bridgeStartPromise;
      const spec = this._bridge.createMcpServerSpec(bridgeSessionKey);
      return spec ? [spec] : [];
    } catch (err) {
      this._log(`[Antigravity] Failed to start VS Code browser MCP bridge: ${err instanceof Error ? err.message : String(err)}`);
      return [];
    }
  }

  async createSession(cwd?: string): Promise<string> {
    const client = await this._ensureClient();
    const resolvedCwd = cwd ?? this._getDefaultCwd();
    const bridgeSessionKey = crypto.randomUUID();
    const mcpServers = await this._prepareMcpServers(bridgeSessionKey);
    const res = await client.request<AcpSessionNewResult>('session/new', {
      cwd: resolvedCwd,
      mcpServers,
    });
    this._ingestCatalog(res);
    this._sessions.set(res.sessionId, {
      acpSessionId: res.sessionId,
      bridgeSessionKey,
      cwd: resolvedCwd,
      currentModelId: res.models?.currentModelId ?? this._defaultModelId,
      currentModeId: res.modes?.currentModeId,
    });
    this._log(`[Antigravity] Created session ${res.sessionId} (cwd=${resolvedCwd}, mcpServers=${mcpServers.length})`);
    return res.sessionId;
  }

  async loadSessionHistory(
    sessionId: string,
    participantId: string,
    cwd?: string,
  ): Promise<{ title?: string; history: Array<vscode.ChatRequestTurn | vscode.ChatResponseTurn2> }> {
    if (this._sessions.has(sessionId)) {
      return { history: [] };
    }
    const client = await this._ensureClient();
    const resolvedCwd = cwd ?? this._getDefaultCwd();
    const bridgeSessionKey = crypto.randomUUID();
    const mcpServers = await this._prepareMcpServers(bridgeSessionKey);
    const updates: Array<Record<string, unknown> & { readonly sessionUpdate: string }> = [];

    let res: AcpSessionNewResult | undefined;
    this._replayCollectors.set(sessionId, updates);
    try {
      res = await client.request<AcpSessionNewResult>('session/load', {
        sessionId,
        cwd: resolvedCwd,
        mcpServers,
      });
    } catch {
      try {
        res = await client.request<AcpSessionNewResult>('session/resume', {
          sessionId,
          cwd: resolvedCwd,
          mcpServers,
        });
      } catch (err) {
        this._log(`[Antigravity] Could not load/resume session ${sessionId}: ${err instanceof Error ? err.message : String(err)}`);
        return { history: [] };
      }
    } finally {
      this._replayCollectors.delete(sessionId);
    }

    if (res) {
      this._ingestCatalog(res);
    }
    this._sessions.set(sessionId, {
      acpSessionId: sessionId,
      bridgeSessionKey,
      cwd: resolvedCwd,
      currentModelId: res?.models?.currentModelId ?? this._defaultModelId,
      currentModeId: res?.modes?.currentModeId,
    });

    return replayUpdatesToHistory(updates, participantId);
  }

  async sendTurn(options: {
    sessionId: string;
    request: vscode.ChatRequest;
    mode: AntigravityChatMode;
    permissions: AntigravityPermissionPreset;
    stream: vscode.ChatResponseStream;
    token: vscode.CancellationToken;
    isYieldRequested?: () => boolean;
    onTitle?: (title: string) => void;
  }): Promise<string> {
    const client = await this._ensureClient();
    let session = this._sessions.get(options.sessionId);
    if (!session) {
      const cwd = this._getDefaultCwd();
      const bridgeSessionKey = crypto.randomUUID();
      const mcpServers = await this._prepareMcpServers(bridgeSessionKey);
      try {
        await client.request('session/resume', { sessionId: options.sessionId, cwd, mcpServers });
        session = { acpSessionId: options.sessionId, bridgeSessionKey, cwd };
      } catch {
        const freshId = await this.createSession(cwd);
        session = this._sessions.get(freshId)!;
      }
      this._sessions.set(session.acpSessionId, session);
    }

    const acpModeId = resolveAcpModeIdForTurn(options.mode, options.permissions, this._modes);
    if (acpModeId !== session.currentModeId) {
      await this._applyMode(client, session, acpModeId);
    }

    const requestedEffort = typeof options.request.modelConfiguration?.thinkingLevel === 'string'
      ? options.request.modelConfiguration.thinkingLevel
      : undefined;
    const resolvedModel = resolveConcreteModelId(
      options.request.model?.id,
      requestedEffort,
      this._models,
      this._defaultModelId,
    );
    if (resolvedModel && resolvedModel.targetModelId !== session.currentModelId) {
      await this._applyModel(client, session, resolvedModel);
    }

    const sendCancel = () => {
      if (this._client && !this._client.isDisposed) {
        this._client.notify('session/cancel', { sessionId: session.acpSessionId });
      }
    };
    const yieldController = new TurnYieldController(
      options.isYieldRequested ?? (() => false),
      () => {
        this._log(`[Antigravity] Yielding turn for steering message (session=${session.acpSessionId})`);
        sendCancel();
      },
    );

    const autoApprove = options.permissions === 'turbo' || Boolean(this._config.dangerouslySkipPermissions);
    const turnCtx: ActiveTurnContext = {
      stream: options.stream,
      token: options.token,
      autoApprove,
      yieldController,
      onTitle: options.onTitle,
      thoughtId: undefined,
      thoughtCounter: 0,
      accumulatedText: '',
      handledQuestionIds: new Set(),
      suppressedToolCallIds: new Set(),
      suppressPostQuestionMarkdown: false,
      toolTitles: new Map(),
    };
    session.activeTurn = turnCtx;
    this._bridge.setActiveContext(session.bridgeSessionKey, {
      toolInvocationToken: options.request.toolInvocationToken,
      chatRequestId: options.request.id,
      token: options.token,
      autoApprove,
    });

    const cancelSub = options.token.onCancellationRequested(() => {
      sendCancel();
    });
    const yieldPollTimer = options.isYieldRequested
      ? setInterval(() => {
        yieldController.check();
      }, 100)
      : undefined;

    try {
      let promptBlocks = await buildPromptBlocks(options.request, options.token);
      for (let round = 0; round < 8; round++) {
        turnCtx.thoughtId = undefined;
        turnCtx.pendingQuestions = undefined;
        turnCtx.suppressPostQuestionMarkdown = false;
        yieldController.resetForRound();

        let result: AcpPromptResult | undefined;
        try {
          result = await client.request<AcpPromptResult>('session/prompt', {
            sessionId: session.acpSessionId,
            prompt: promptBlocks,
          });
        } catch (err) {
          if (yieldController.cancelSent || options.token.isCancellationRequested) {
            break;
          }
          throw err;
        }

        if (
          result?.stopReason === 'cancelled' ||
          options.token.isCancellationRequested ||
          yieldController.cancelSent ||
          yieldController.isYieldRequested()
        ) {
          break;
        }

        const captured = (turnCtx as { pendingQuestions: ActiveTurnContext['pendingQuestions'] }).pendingQuestions;
        if (captured && captured.questions.length > 0) {
          turnCtx.handledQuestionIds.add(captured.toolCallId);
          turnCtx.pendingQuestions = undefined;
          const answerText = await askQuestionsInCarousel(options.stream, captured.questions);
          if (!answerText || options.token.isCancellationRequested || yieldController.isYieldRequested()) {
            break;
          }
          promptBlocks = [{ type: 'text', text: answerText }];
          continue;
        }
        break;
      }
      return turnCtx.accumulatedText;
    } finally {
      this._bridge.setActiveContext(session.bridgeSessionKey, undefined);
      if (yieldPollTimer) {
        clearInterval(yieldPollTimer);
      }
      cancelSub.dispose();
      if (session.activeTurn === turnCtx) {
        session.activeTurn = undefined;
      }
    }
  }

  restart(): void {
    this._sessions.clear();
    this._replayCollectors.clear();
    this._catalogLoaded = false;
    this._client?.dispose();
    this._client = undefined;
    this._connectPromise = undefined;
  }

  dispose(): void {
    this._disposed = true;
    this.restart();
    this._bridge.dispose();
    this._onDidChangeModels.dispose();
  }

  private async _applyMode(client: AntigravityAcpClient, session: TrackedSession, modeId: string): Promise<void> {
    try {
      await client.request('session/set_mode', { sessionId: session.acpSessionId, modeId });
      session.currentModeId = modeId;
    } catch {
      try {
        await client.request('session/set_config_option', {
          sessionId: session.acpSessionId,
          configId: 'mode',
          value: modeId,
        });
        session.currentModeId = modeId;
      } catch (err) {
        this._log(`[Antigravity] set_mode(${modeId}) failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  private async _applyModel(
    client: AntigravityAcpClient,
    session: TrackedSession,
    resolved: { baseModel: string; effort?: string; targetModelId: string },
  ): Promise<void> {
    try {
      await client.request('session/set_model', {
        sessionId: session.acpSessionId,
        modelId: resolved.targetModelId,
      });
      session.currentModelId = resolved.targetModelId;
      return;
    } catch {
      // fall back to configOptions
    }
    try {
      await client.request('session/set_config_option', {
        sessionId: session.acpSessionId,
        configId: 'model',
        value: resolved.baseModel,
      });
      if (resolved.effort) {
        await client.request('session/set_config_option', {
          sessionId: session.acpSessionId,
          configId: 'thought_level',
          value: resolved.effort,
        });
      }
      session.currentModelId = resolved.targetModelId;
    } catch (err) {
      this._log(`[Antigravity] set_model(${resolved.targetModelId}) failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private async _loadCatalog(): Promise<void> {
    try {
      const client = await this._ensureClient();
      const probe = await client.request<AcpSessionNewResult>('session/new', {
        cwd: this._getDefaultCwd(),
        mcpServers: [],
      });
      this._ingestCatalog(probe);
      this._catalogLoaded = true;
      try {
        await client.request('session/close', { sessionId: probe.sessionId });
      } catch {
        // ignore
      }
      return;
    } catch (err) {
      this._log(`[Antigravity] ACP catalog probe failed: ${err instanceof Error ? err.message : String(err)}`);
    }

    try {
      const { stdout } = await execFileAsync(this.cliExecutable, ['models'], { timeout: 10000 });
      const parsed: AcpModelEntry[] = [];
      for (const line of stdout.split('\n')) {
        const match = /^([a-z0-9._-]+)\s+(.+)$/i.exec(line.trim());
        if (match) {
          parsed.push({ modelId: match[1], name: match[2].trim() });
        }
      }
      if (parsed.length > 0) {
        this._defaultModelId = parsed[0].modelId;
        this._models = buildLanguageModelCatalog(parsed, this._defaultModelId);
        this._catalogLoaded = true;
        this._onDidChangeModels.fire();
      }
    } catch (err) {
      this._log(`[Antigravity] agy models fallback failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private _ingestCatalog(res: AcpSessionNewResult): void {
    if (res.modes?.availableModes?.length) {
      this._modes = [...res.modes.availableModes];
    }
    if (res.modes?.currentModeId) {
      this._defaultModeId = res.modes.currentModeId;
    }
    if (res.models?.availableModels?.length) {
      this._defaultModelId = res.models.currentModelId ?? res.models.availableModels[0].modelId;
      this._models = buildLanguageModelCatalog(res.models.availableModels, this._defaultModelId);
      this._catalogLoaded = true;
      this._onDidChangeModels.fire();
    }
  }

  private async _ensureClient(): Promise<AntigravityAcpClient> {
    if (this._disposed) {
      throw new Error('Antigravity backend is disposed');
    }
    if (this._client && !this._client.isDisposed) {
      return this._client;
    }
    if (!this._connectPromise) {
      this._connectPromise = this._spawnClient().finally(() => {
        this._connectPromise = undefined;
      });
    }
    return this._connectPromise;
  }

  private async _spawnClient(): Promise<AntigravityAcpClient> {
    const exe = this.cliExecutable;
    const args: string[] = [];
    if (this._config.sandbox) {
      args.push('--sandbox');
    }
    if (this._config.dangerouslySkipPermissions) {
      args.push('--dangerously-skip-permissions');
    }
    const cwd = this._getDefaultCwd();
    this._log(`[Antigravity] Spawning: ${exe} acp ${args.join(' ')} (cwd=${cwd})`);
    const child = spawnAgyAcp(exe, args, cwd);
    const client = new AntigravityAcpClient(transportFromChildProcess(child), this._log);

    client.on('exit', ({ code, signal }: { code: number | null; signal: string | null }) => {
      this._log(`[Antigravity] agy acp exited (code=${code}, signal=${signal})`);
      if (this._client === client) {
        this._client = undefined;
      }
      this._sessions.clear();
      this._replayCollectors.clear();
    });

    client.onNotification('session/update', (raw) => {
      this._handleSessionUpdate(raw as AcpSessionUpdateParams);
    });
    client.onRequest('session/request_permission', (raw) => {
      return this._handlePermissionRequest(raw as AcpRequestPermissionParams);
    });

    const init = await client.request<{ agentInfo?: { name?: string; version?: string } }>('initialize', {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: 'vscode-antigravity-agent', version: '0.2.0' },
    });
    this._log(`[Antigravity] Connected to ${init?.agentInfo?.name ?? 'Antigravity ACP'} v${init?.agentInfo?.version ?? 'unknown'}`);
    this._client = client;
    return client;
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
    const session = this._sessions.get(params.sessionId);
    const turn = session?.activeTurn;
    const update = params.update;

    if (update.sessionUpdate === 'session_info_update' && typeof update.title === 'string' && update.title.trim()) {
      turn?.onTitle?.(update.title.trim());
      return;
    }
    if (!turn) {
      return;
    }

    switch (update.sessionUpdate) {
      case 'agent_thought_chunk': {
        const text = extractText(update);
        if (!text) {
          return;
        }
        if (!turn.thoughtId) {
          turn.thoughtCounter += 1;
          turn.thoughtId = `thought-${turn.thoughtCounter}`;
        }
        turn.stream.thinkingProgress({ text, id: turn.thoughtId });
        turn.yieldController.check();
        return;
      }

      case 'agent_message_chunk': {
        const text = extractText(update);
        if (!text || turn.suppressPostQuestionMarkdown) {
          turn.yieldController.check();
          return;
        }
        turn.thoughtId = undefined;
        turn.accumulatedText += text;
        turn.stream.markdown(text);
        turn.yieldController.check();
        return;
      }

      case 'plan': {
        const plan = formatPlanUpdate(update);
        if (!plan) {
          turn.yieldController.check();
          return;
        }
        turn.thoughtId = undefined;
        const part = new vscode.ChatToolInvocationPart('plan', 'antigravity-plan');
        part.enablePartialUpdate = true;
        part.invocationMessage = plan.summary;
        part.pastTenseMessage = plan.summary;
        part.isComplete = true;
        part.toolSpecificData = {
          input: '',
          output: [vscode.LanguageModelDataPart.text(plan.checklist)],
        };
        turn.stream.push(part);
        turn.yieldController.check();
        return;
      }

      case 'tool_call':
      case 'tool_call_update': {
        turn.thoughtId = undefined;
        const toolCallId = typeof update.toolCallId === 'string' ? update.toolCallId : undefined;
        if (!toolCallId) {
          return;
        }
        const rawName = typeof update.name === 'string' ? update.name : undefined;
        const rawTitle = typeof update.title === 'string' ? update.title : undefined;
        const status = typeof update.status === 'string' ? update.status : 'in_progress';

        // Bridged VS Code Integrated Browser tools (`mcp_vscode_*`) are already rendered
        // natively by VS Code via `vscode.lm.invokeTool(..., { toolInvocationToken })`,
        // including clickable page links and the "Share Browser Tab" carousel. Still track
        // them in `yieldController` so steering waits for the tool call to finish.
        if (isBridgedVsCodeToolName(rawName, rawTitle) || turn.suppressedToolCallIds.has(toolCallId)) {
          turn.suppressedToolCallIds.add(toolCallId);
          turn.yieldController.onToolCallStatus(toolCallId, status);
          return;
        }

        if (rawName === 'ask_question') {
          if (status !== 'completed' && status !== 'failed' && status !== 'cancelled' && !turn.handledQuestionIds.has(toolCallId)) {
            const questions = parseAskQuestions(update.args ?? update.rawInput);
            if (questions.length > 0) {
              turn.pendingQuestions = { toolCallId, questions };
              turn.suppressPostQuestionMarkdown = true;
            }
          }
          turn.yieldController.check();
          return;
        }

        if (rawName === 'update_steps') {
          const plan = formatPlanUpdate(update.args ?? update.rawInput);
          if (plan) {
            const done = status === 'completed' || status === 'failed' || status === 'cancelled';
            const part = new vscode.ChatToolInvocationPart('update_steps', toolCallId);
            part.enablePartialUpdate = true;
            part.invocationMessage = plan.summary;
            part.pastTenseMessage = plan.summary;
            part.isComplete = done;
            part.isError = status === 'failed';
            part.toolSpecificData = {
              input: '',
              output: [vscode.LanguageModelDataPart.text(plan.checklist)],
            };
            turn.stream.push(part);
          }
          turn.yieldController.onToolCallStatus(toolCallId, status);
          return;
        }

        const kind = typeof update.kind === 'string' ? update.kind : undefined;
        const displayName = formatToolName(rawName, kind);
        const title = (typeof update.title === 'string' && update.title.trim())
          ? update.title.trim()
          : (turn.toolTitles.get(toolCallId) ?? displayName);
        turn.toolTitles.set(toolCallId, title);

        const done = status === 'completed' || status === 'failed' || status === 'cancelled';
        const isError = status === 'failed' || status === 'cancelled';
        const part = new vscode.ChatToolInvocationPart(rawName ?? kind ?? 'antigravity_tool', toolCallId, isError ? `Tool ${status}` : undefined);
        part.enablePartialUpdate = true;
        part.invocationMessage = title;
        part.pastTenseMessage = isError ? `${title} (${status})` : title;
        part.isComplete = done;
        part.isError = isError;

        const inputText = formatToolInput(update.rawInput ?? update.args);
        const outputText = extractToolOutputText(update);
        if (inputText || outputText) {
          part.toolSpecificData = {
            input: inputText,
            output: outputText ? [vscode.LanguageModelDataPart.text(outputText)] : [],
          };
        }
        turn.stream.push(part);
        turn.yieldController.onToolCallStatus(toolCallId, status);
      }
    }
  }

  private async _handlePermissionRequest(
    params: AcpRequestPermissionParams,
  ): Promise<{ result: { outcome: { outcome: 'selected'; optionId: string } | { outcome: 'cancelled' } } }> {
    const session = this._sessions.get(params.sessionId);
    const turn = session?.activeTurn;
    const options = params.options ?? [];

    const pickAllow = () =>
      options.find((o) => o.kind === 'allow_always') ??
      options.find((o) => o.kind === 'allow_once') ??
      options.find((o) => o.kind.startsWith('allow')) ??
      options[0];

    if (turn && (turn.yieldController.cancelSent || turn.yieldController.isYieldRequested())) {
      if (params.toolCall?.toolCallId) {
        turn.yieldController.onToolCallStatus(params.toolCall.toolCallId, 'cancelled');
      } else {
        turn.yieldController.check();
      }
      return { result: { outcome: { outcome: 'cancelled' } } };
    }

    // Auto-approve bridged VS Code Integrated Browser MCP tools on the ACP side:
    // VS Code itself handles native tool confirmation (and "Share Browser Tab" prompts)
    // inside `vscode.lm.invokeTool(...)`, avoiding double-prompting.
    const isBridgedVsCodeTool = isBridgedVsCodeToolName(params.toolCall.name, params.toolCall.title);

    if (!turn || turn.autoApprove || isBridgedVsCodeTool) {
      const allow = pickAllow();
      return { result: { outcome: allow ? { outcome: 'selected', optionId: allow.optionId } : { outcome: 'cancelled' } } };
    }

    const title = params.toolCall.title || formatToolName(params.toolCall.name, params.toolCall.kind);
    const input = formatToolInput(params.toolCall.rawInput);
    const message = input ? `\`\`\`\n${input.slice(0, 1000)}\n\`\`\`` : undefined;
    const question = new vscode.ChatQuestion(
      'permission',
      vscode.ChatQuestionType.SingleSelect,
      `Approve ${title}?`,
      {
        message,
        options: options.map((opt) => ({ id: opt.optionId, label: opt.name, value: opt.optionId })),
      },
    );

    const answers = await turn.stream.questionCarousel([question], false);
    const selectedId = typeof answers?.permission === 'string'
      ? answers.permission
      : answers?.permission && typeof answers.permission === 'object'
        ? String((answers.permission as Record<string, unknown>).selectedValue ?? '')
        : '';

    if (selectedId && options.some((o) => o.optionId === selectedId)) {
      return { result: { outcome: { outcome: 'selected', optionId: selectedId } } };
    }
    return { result: { outcome: { outcome: 'cancelled' } } };
  }
}

async function buildPromptBlocks(
  request: vscode.ChatRequest,
  token: vscode.CancellationToken,
): Promise<AcpPromptContentBlock[]> {
  const blocks: AcpPromptContentBlock[] = [];
  const contextLines: string[] = [];

  const browserContext = await getSharedBrowserPagesPromptContext(token);
  if (browserContext) {
    contextLines.push(browserContext);
  }

  for (const ref of request.references ?? []) {
    const val = ref.value;
    if (val instanceof vscode.Uri) {
      contextLines.push(`Attached file: ${val.scheme === 'file' ? val.fsPath : val.toString()}`);
    } else if (val instanceof vscode.Location) {
      const target = val.uri.scheme === 'file' ? val.uri.fsPath : val.uri.toString();
      contextLines.push(`Attached location: ${target}:${val.range.start.line + 1}-${val.range.end.line + 1}`);
    } else if (val && typeof val === 'object' && 'mimeType' in val && 'data' in val) {
      const bin = val as { mimeType: string; data: () => Thenable<Uint8Array> };
      if (bin.mimeType.startsWith('image/')) {
        try {
          const bytes = await bin.data();
          blocks.push({
            type: 'image',
            data: Buffer.from(bytes).toString('base64'),
            mimeType: bin.mimeType,
          });
        } catch {
          // ignore unreadable attachment
        }
      }
    } else if (typeof val === 'string' && val.trim()) {
      contextLines.push(val.trim());
    }
  }

  const prefix = contextLines.length > 0 ? `${contextLines.join('\n')}\n\n` : '';
  blocks.push({ type: 'text', text: `${prefix}${request.prompt}` });
  return blocks;
}

async function askQuestionsInCarousel(
  stream: vscode.ChatResponseStream,
  questions: readonly ParsedQuestion[],
): Promise<string | undefined> {
  const chatQuestions = questions.map((q, idx) => {
    const id = `q_${idx}`;
    if (q.options.length > 0) {
      return new vscode.ChatQuestion(
        id,
        q.isMultiSelect ? vscode.ChatQuestionType.MultiSelect : vscode.ChatQuestionType.SingleSelect,
        q.question,
        {
          options: q.options.map((rawOpt) => {
            const label = rawOpt.replace(RECOMMENDED_PREFIX_RE, '').trim() || rawOpt;
            return { id: label, label, value: label };
          }),
          allowFreeformInput: true,
        },
      );
    }
    return new vscode.ChatQuestion(id, vscode.ChatQuestionType.Text, q.question);
  });

  const answers = await stream.questionCarousel(chatQuestions, true);
  if (!answers) {
    return undefined;
  }

  const lines: string[] = [];
  for (let i = 0; i < questions.length; i++) {
    const formatted = formatCarouselAnswerValue(answers[`q_${i}`]);
    if (!formatted) {
      continue;
    }
    lines.push(questions.length === 1 ? formatted : `${questions[i].question}\nAnswer: ${formatted}`);
  }
  const text = lines.join('\n\n').trim();
  return text.length > 0 ? text : undefined;
}

function replayUpdatesToHistory(
  updates: ReadonlyArray<Record<string, unknown> & { readonly sessionUpdate: string }>,
  participantId: string,
): { title?: string; history: Array<vscode.ChatRequestTurn | vscode.ChatResponseTurn2> } {
  const history: Array<vscode.ChatRequestTurn | vscode.ChatResponseTurn2> = [];
  let title: string | undefined;
  let pendingUser = '';
  let pendingAssistant = '';
  let pendingThought = '';
  let responseParts: Array<vscode.ChatResponseMarkdownPart | vscode.ChatResponseThinkingProgressPart> = [];

  const flushUser = () => {
    if (pendingUser.trim()) {
      history.push(new vscode.ChatRequestTurn2(pendingUser, undefined, [], participantId, []));
    }
    pendingUser = '';
  };

  const flushAssistant = () => {
    if (pendingThought) {
      responseParts.push(new vscode.ChatResponseThinkingProgressPart(pendingThought));
      pendingThought = '';
    }
    if (pendingAssistant) {
      responseParts.push(new vscode.ChatResponseMarkdownPart(pendingAssistant));
      pendingAssistant = '';
    }
    if (responseParts.length > 0) {
      history.push(new vscode.ChatResponseTurn2(responseParts, {}, participantId));
      responseParts = [];
    }
  };

  for (const update of updates) {
    switch (update.sessionUpdate) {
      case 'session_info_update':
        if (typeof update.title === 'string' && update.title.trim()) {
          title = update.title.trim();
        }
        break;
      case 'user_message_chunk':
        flushAssistant();
        pendingUser += extractText(update);
        break;
      case 'agent_thought_chunk':
        flushUser();
        if (pendingAssistant) {
          responseParts.push(new vscode.ChatResponseMarkdownPart(pendingAssistant));
          pendingAssistant = '';
        }
        pendingThought += extractText(update);
        break;
      case 'agent_message_chunk':
        flushUser();
        if (pendingThought) {
          responseParts.push(new vscode.ChatResponseThinkingProgressPart(pendingThought));
          pendingThought = '';
        }
        pendingAssistant += extractText(update);
        break;
    }
  }
  flushUser();
  flushAssistant();
  return { title, history };
}

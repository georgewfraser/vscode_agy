/**
 * Agent Host Protocol (AHP) 1.0.0 wire types and URI helpers.
 * Mirrors `src/vs/platform/agentHost/common/state/protocol/` in microsoft/vscode.
 */

export type AhpUri = string;

export const ROOT_STATE_URI = 'ahp-root://';
export const AHP_SESSION_SCHEME = 'ahp-session';
export const AHP_CHAT_SCHEME = 'ahp-chat';
export const DEFAULT_CHAT_ID = 'default';
export const ANTIGRAVITY_PROVIDER_ID = 'antigravity';

export const SUPPORTED_AHP_VERSIONS = ['1.0.0', '0.10.0', '0.9.0'] as const;

export const enum JsonRpcErrorCode {
  ParseError = -32700,
  InvalidRequest = -32600,
  MethodNotFound = -32601,
  InvalidParams = -32602,
  InternalError = -32603,
}

export const enum AhpErrorCode {
  SessionNotFound = -32001,
  ProviderNotFound = -32002,
  SessionAlreadyExists = -32003,
  UnsupportedProtocolVersion = -32005,
  NotFound = -32008,
  PermissionDenied = -32009,
  AlreadyExists = -32010,
}

export interface JsonRpcRequest {
  readonly jsonrpc: '2.0';
  readonly id: number | string;
  readonly method: string;
  readonly params?: unknown;
}

export interface JsonRpcNotification {
  readonly jsonrpc: '2.0';
  readonly method: string;
  readonly params?: unknown;
}

export interface JsonRpcSuccessResponse {
  readonly jsonrpc: '2.0';
  readonly id: number | string;
  readonly result: unknown;
}

export interface JsonRpcErrorResponse {
  readonly jsonrpc: '2.0';
  readonly id: number | string | null;
  readonly error: {
    readonly code: number;
    readonly message: string;
    readonly data?: unknown;
  };
}

export type JsonRpcMessage =
  | JsonRpcRequest
  | JsonRpcNotification
  | JsonRpcSuccessResponse
  | JsonRpcErrorResponse;

export type StringOrMarkdown = string | { markdown: string };
export type JsonPrimitive = string | number | boolean | null;

export const enum SessionLifecycle {
  Creating = 'creating',
  Ready = 'ready',
  Failed = 'failed',
}

export const enum SessionStatus {
  Idle = 1,
  Error = 1 << 1,
  InProgress = 1 << 3,
  InputNeeded = (1 << 3) | (1 << 4),
  IsRead = 1 << 5,
  IsArchived = 1 << 6,
}

export const enum PolicyState {
  Enabled = 'enabled',
  Disabled = 'disabled',
  Unconfigured = 'unconfigured',
}

export const enum TurnState {
  Complete = 'complete',
  Cancelled = 'cancelled',
  Error = 'error',
}

export const enum MessageKind {
  User = 'user',
  Agent = 'agent',
  Tool = 'tool',
  Automation = 'automation',
  SystemNotification = 'systemNotification',
}

export const enum MessageAttachmentKind {
  Simple = 'simple',
  EmbeddedResource = 'embeddedResource',
  Resource = 'resource',
  Annotations = 'annotations',
  Chat = 'chat',
}

export const enum ResponsePartKind {
  Markdown = 'markdown',
  ContentRef = 'contentRef',
  ToolCall = 'toolCall',
  Reasoning = 'reasoning',
  SystemNotification = 'systemNotification',
  InputRequest = 'inputRequest',
  Error = 'error',
}

export const enum ToolCallStatus {
  Streaming = 'streaming',
  PendingConfirmation = 'pending-confirmation',
  Running = 'running',
  AuthRequired = 'auth-required',
  PendingResultConfirmation = 'pending-result-confirmation',
  Completed = 'completed',
  Cancelled = 'cancelled',
}

export const enum ToolCallConfirmationReason {
  NotNeeded = 'not-needed',
  UserAction = 'user-action',
  Setting = 'setting',
}

export const enum ToolCallCancellationReason {
  Denied = 'denied',
  Skipped = 'skipped',
  ResultDenied = 'result-denied',
}

export const enum ConfirmationOptionKind {
  Approve = 'approve',
  Deny = 'deny',
}

export const enum ToolResultContentType {
  Text = 'text',
  EmbeddedResource = 'embeddedResource',
  Resource = 'resource',
  FileEdit = 'fileEdit',
  Terminal = 'terminal',
  Subagent = 'subagent',
}

export const enum ChatOriginKind {
  User = 'user',
  Fork = 'fork',
  SideChat = 'sideChat',
  Tool = 'tool',
}

export const enum ChatInteractivity {
  Full = 'full',
  ReadOnly = 'read-only',
  Hidden = 'hidden',
}

export const enum ActionType {
  RootAgentsChanged = 'root/agentsChanged',
  RootActiveSessionsChanged = 'root/activeSessionsChanged',
  SessionReady = 'session/ready',
  SessionCreationFailed = 'session/creationFailed',
  SessionChatAdded = 'session/chatAdded',
  SessionChatRemoved = 'session/chatRemoved',
  SessionChatUpdated = 'session/chatUpdated',
  SessionDefaultChatChanged = 'session/defaultChatChanged',
  SessionTitleChanged = 'session/titleChanged',
  SessionActiveClientSet = 'session/activeClientSet',
  SessionActiveClientRemoved = 'session/activeClientRemoved',
  SessionWorkingDirectorySet = 'session/workingDirectorySet',
  SessionWorkingDirectoryRemoved = 'session/workingDirectoryRemoved',
  SessionInputNeededSet = 'session/inputNeededSet',
  SessionInputNeededRemoved = 'session/inputNeededRemoved',
  SessionIsReadChanged = 'session/isReadChanged',
  SessionIsArchivedChanged = 'session/isArchivedChanged',
  SessionActivityChanged = 'session/activityChanged',
  SessionConfigChanged = 'session/configChanged',
  ChatTurnStarted = 'chat/turnStarted',
  ChatDelta = 'chat/delta',
  ChatResponsePart = 'chat/responsePart',
  ChatToolCallStart = 'chat/toolCallStart',
  ChatToolCallDelta = 'chat/toolCallDelta',
  ChatToolCallReady = 'chat/toolCallReady',
  ChatToolCallConfirmed = 'chat/toolCallConfirmed',
  ChatToolCallComplete = 'chat/toolCallComplete',
  ChatToolCallContentChanged = 'chat/toolCallContentChanged',
  ChatTurnComplete = 'chat/turnComplete',
  ChatTurnCancelled = 'chat/turnCancelled',
  ChatError = 'chat/error',
  ChatActivityChanged = 'chat/activityChanged',
  ChatUsage = 'chat/usage',
  ChatReasoning = 'chat/reasoning',
  ChatDraftChanged = 'chat/draftChanged',
  ChatIsReadChanged = 'chat/isReadChanged',
  ChatIsArchivedChanged = 'chat/isArchivedChanged',
  ChatConfigChanged = 'chat/configChanged',
  ChatInputRequested = 'chat/inputRequested',
  ChatInputAnswerChanged = 'chat/inputAnswerChanged',
  ChatInputCompleted = 'chat/inputCompleted',
  ChatPendingMessageSet = 'chat/pendingMessageSet',
  ChatPendingMessageRemoved = 'chat/pendingMessageRemoved',
  ChatQueuedMessagesReordered = 'chat/queuedMessagesReordered',
}

export interface ConfigPropertySchema {
  type: 'string' | 'number' | 'boolean' | 'array' | 'object';
  title: string;
  description?: string;
  default?: unknown;
  enum?: JsonPrimitive[];
  enumLabels?: string[];
  enumDescriptions?: string[];
  readOnly?: boolean;
  sessionMutable?: boolean;
  chatMutable?: boolean;
  mutable?: boolean;
}

export interface ConfigSchema {
  type: 'object';
  properties: Record<string, ConfigPropertySchema>;
  required?: string[];
}

export interface SessionModelInfo {
  id: string;
  provider: string;
  name: string;
  vendor?: string;
  maxContextWindow?: number;
  maxOutputTokens?: number;
  maxPromptTokens?: number;
  supportsVision?: boolean;
  policyState?: PolicyState;
  configSchema?: ConfigSchema;
  _meta?: Record<string, unknown>;
}

export interface ModelSelection {
  id: string;
  config?: Record<string, JsonPrimitive>;
}

export interface AgentInfo {
  provider: string;
  displayName: string;
  description: string;
  models: SessionModelInfo[];
  capabilities?: {
    multipleChats?: { fork?: boolean; sideChat?: boolean };
    multipleWorkingDirectories?: { immutablePrimary?: boolean; primaryReplacement?: boolean };
  };
}

export interface RootState {
  agents: AgentInfo[];
  activeSessions?: number;
  _meta?: Record<string, unknown>;
}

export interface ProjectInfo {
  uri: AhpUri;
  displayName: string;
}

export interface ToolDefinition {
  name: string;
  title?: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface SessionActiveClient {
  clientId: string;
  displayName?: string;
  tools: ToolDefinition[];
  customizations?: unknown[];
}

export interface SessionChatSummary {
  resource: AhpUri;
  title: string;
  origin?: { kind: ChatOriginKind };
  interactivity?: ChatInteractivity;
  provider?: string;
  status?: SessionStatus;
}

export interface SessionSummary {
  resource: AhpUri;
  provider: string;
  title: string;
  status: SessionStatus;
  activity?: string;
  project?: ProjectInfo;
  workingDirectories?: AhpUri[];
  createdAt: string;
  modifiedAt: string;
  chats?: SessionChatSummary[];
  defaultChat?: AhpUri;
  _meta?: Record<string, unknown>;
}

export interface ConfirmationOption {
  id: string;
  label: string;
  kind: ConfirmationOptionKind;
  group?: number;
}

export interface ToolResultContent {
  type: ToolResultContentType;
  text?: string;
  data?: string;
  contentType?: string;
  uri?: AhpUri;
  [key: string]: unknown;
}

export interface ToolCallResult {
  success: boolean;
  pastTenseMessage: StringOrMarkdown;
  content?: ToolResultContent[];
  error?: { message: string; code?: string };
}

export const enum ToolCallContributorKind {
  Client = 'client',
  MCP = 'mcp',
}

export type ToolCallContributor =
  | { readonly kind: ToolCallContributorKind.Client; readonly clientId: string }
  | { readonly kind: ToolCallContributorKind.MCP; readonly serverName: string };

export interface ToolCallState {
  toolCallId: string;
  toolName: string;
  displayName: string;
  intention?: string;
  contributor?: ToolCallContributor;
  status: ToolCallStatus;
  invocationMessage?: StringOrMarkdown;
  partialInput?: string;
  toolInput?: string;
  confirmationTitle?: StringOrMarkdown;
  options?: ConfirmationOption[];
  confirmed?: ToolCallConfirmationReason;
  selectedOption?: ConfirmationOption;
  content?: ToolResultContent[];
  success?: boolean;
  pastTenseMessage?: StringOrMarkdown;
  error?: { message: string; code?: string };
  reason?: ToolCallCancellationReason;
  reasonMessage?: StringOrMarkdown;
  _meta?: Record<string, unknown>;
}

export const enum ChatInputResponseKind {
  Accept = 'accept',
  Decline = 'decline',
  Cancel = 'cancel',
}

export const enum ChatInputQuestionKind {
  Text = 'text',
  Number = 'number',
  Integer = 'integer',
  Boolean = 'boolean',
  SingleSelect = 'single-select',
  MultiSelect = 'multi-select',
}

export const enum ChatInputAnswerValueKind {
  Text = 'text',
  Number = 'number',
  Boolean = 'boolean',
  Selected = 'selected',
  SelectedMany = 'selected-many',
}

export const enum ChatInputAnswerState {
  Draft = 'draft',
  Submitted = 'submitted',
  Skipped = 'skipped',
}

export interface ChatInputOption {
  id: string;
  label: string;
  description?: string;
  recommended?: boolean;
}

export interface ChatInputQuestionBase {
  id: string;
  title?: string;
  message: string;
  required?: boolean;
}

export interface ChatInputTextQuestion extends ChatInputQuestionBase {
  kind: ChatInputQuestionKind.Text;
  defaultValue?: string;
}

export interface ChatInputSingleSelectQuestion extends ChatInputQuestionBase {
  kind: ChatInputQuestionKind.SingleSelect;
  options: ChatInputOption[];
  allowFreeformInput?: boolean;
}

export interface ChatInputMultiSelectQuestion extends ChatInputQuestionBase {
  kind: ChatInputQuestionKind.MultiSelect;
  options: ChatInputOption[];
  allowFreeformInput?: boolean;
  min?: number;
  max?: number;
}

export type ChatInputQuestion =
  | ChatInputTextQuestion
  | ChatInputSingleSelectQuestion
  | ChatInputMultiSelectQuestion;

export type ChatInputAnswerValue =
  | { kind: ChatInputAnswerValueKind.Text; value: string }
  | { kind: ChatInputAnswerValueKind.Number; value: number }
  | { kind: ChatInputAnswerValueKind.Boolean; value: boolean }
  | { kind: ChatInputAnswerValueKind.Selected; value: string; freeformValues?: string[] }
  | { kind: ChatInputAnswerValueKind.SelectedMany; value: string[]; freeformValues?: string[] };

export type ChatInputAnswer =
  | { state: ChatInputAnswerState.Draft | ChatInputAnswerState.Submitted; value: ChatInputAnswerValue }
  | { state: ChatInputAnswerState.Skipped; freeformValues?: string[] };

export interface PlanReviewAction {
  id: string;
  label: string;
  description?: string;
  default?: boolean;
  permissionLevel?: 'autopilot';
}

export interface PlanReviewSpec {
  title: string;
  content: string;
  actions: PlanReviewAction[];
  canProvideFeedback: boolean;
  answerQuestionId: string;
  planUri?: string;
}

export interface ChatInputRequest {
  id: string;
  message?: string;
  url?: AhpUri;
  questions?: ChatInputQuestion[];
  answers?: Record<string, ChatInputAnswer>;
  planReview?: PlanReviewSpec;
  _meta?: Record<string, unknown>;
}

export interface SessionToolConfirmationRequest {
  id: string;
  kind: 'toolConfirmation';
  chat: AhpUri;
  turnId: string;
  toolCall: ToolCallState;
}

export interface SessionToolClientExecutionRequest {
  id: string;
  kind: 'toolClientExecution';
  chat: AhpUri;
  turnId: string;
  clientId: string;
  toolCall: ToolCallState;
}

export interface SessionChatInputRequest {
  id: string;
  kind: 'chatInput';
  chat: AhpUri;
  request: ChatInputRequest;
}

export type SessionInputRequest =
  | SessionToolConfirmationRequest
  | SessionToolClientExecutionRequest
  | SessionChatInputRequest;

export interface SessionConfigState {
  schema: ConfigSchema;
  values: Record<string, unknown>;
}

export interface ChatSummary {
  resource: AhpUri;
  title: string;
  status: SessionStatus;
  activity?: string;
  modifiedAt: string;
  origin?: { kind: ChatOriginKind };
  movable?: boolean;
  interactivity?: ChatInteractivity;
  provider?: string;
  workingDirectories?: AhpUri[];
}

export interface SessionState {
  provider: string;
  title: string;
  status: SessionStatus;
  activity?: string;
  project?: ProjectInfo;
  workingDirectories?: AhpUri[];
  lifecycle: SessionLifecycle;
  creationError?: ErrorInfo;
  activeClients: SessionActiveClient[];
  chats: ChatSummary[];
  defaultChat?: AhpUri;
  config?: SessionConfigState;
  inputNeeded?: SessionInputRequest[];
  _meta?: Record<string, unknown>;
}

export interface ErrorInfo {
  errorType: string;
  message: string;
  stack?: string;
}

export interface UsageInfo {
  inputTokens?: number;
  outputTokens?: number;
  model?: string;
  cacheReadTokens?: number;
  _meta?: Record<string, unknown>;
}

export interface MessageAttachment {
  type: MessageAttachmentKind | string;
  label: string;
  displayKind?: string;
  uri?: AhpUri;
  data?: string;
  contentType?: string;
  modelRepresentation?: string;
  selection?: { range: { start: { line: number; character: number }; end: { line: number; character: number } } };
  _meta?: Record<string, unknown>;
}

export interface Message {
  text: string;
  origin: { kind: MessageKind };
  attachments?: MessageAttachment[];
  model?: ModelSelection;
  agent?: { uri: AhpUri };
  _meta?: Record<string, unknown>;
}

export interface MarkdownResponsePart {
  kind: ResponsePartKind.Markdown;
  id: string;
  content: string;
}

export interface ReasoningResponsePart {
  kind: ResponsePartKind.Reasoning;
  id: string;
  content: string;
  startedAt?: string;
  duration?: number;
}

export interface ToolCallResponsePart {
  kind: ResponsePartKind.ToolCall;
  toolCall: ToolCallState;
}

export interface ErrorResponsePart {
  kind: ResponsePartKind.Error;
  error: ErrorInfo;
  resumable?: boolean;
}

export interface SystemNotificationResponsePart {
  kind: ResponsePartKind.SystemNotification;
  content: StringOrMarkdown;
  _meta?: Record<string, unknown>;
}

export interface InputRequestResponsePart {
  kind: ResponsePartKind.InputRequest;
  request: ChatInputRequest;
  response?: ChatInputResponseKind;
}

export type ResponsePart =
  | MarkdownResponsePart
  | ReasoningResponsePart
  | ToolCallResponsePart
  | ErrorResponsePart
  | SystemNotificationResponsePart
  | InputRequestResponsePart;

export interface Turn {
  id: string;
  startedAt?: string;
  duration?: number;
  message: Message;
  responseParts: ResponsePart[];
  usage: UsageInfo | undefined;
  state: TurnState;
}

export interface ActiveTurn {
  id: string;
  startedAt: string;
  message: Message;
  responseParts: ResponsePart[];
  usage: UsageInfo | undefined;
}

export type PendingMessageKind = 'queued' | 'steering';

export interface PendingMessage {
  readonly id: string;
  readonly kind?: PendingMessageKind;
  readonly message: Message;
}

export interface ChatState {
  resource: AhpUri;
  title: string;
  status: SessionStatus;
  activity?: string;
  modifiedAt: string;
  origin?: { kind: ChatOriginKind };
  movable?: boolean;
  interactivity?: ChatInteractivity;
  provider?: string;
  workingDirectories?: AhpUri[];
  config?: { values: Record<string, unknown> };
  turns: Turn[];
  activeTurn?: ActiveTurn;
  queuedMessages?: PendingMessage[];
  steeringMessage?: PendingMessage;
  draft?: Message;
  _meta?: Record<string, unknown>;
}

export interface StateAction {
  type: ActionType | string;
  [key: string]: unknown;
}

export interface ActionOrigin {
  clientId: string;
  clientSeq: number;
}

export interface ActionEnvelope {
  readonly channel: AhpUri;
  readonly action: StateAction;
  readonly serverSeq: number;
  readonly origin: ActionOrigin | undefined;
  readonly rejectionReason?: string;
}

export interface Snapshot {
  resource: AhpUri;
  state: RootState | SessionState | ChatState;
  fromSeq: number;
}

/**
 * Derives the deterministic AHP chat channel URI for a session's chat.
 * Matches `buildChatUri` in `src/vs/platform/agentHost/common/state/sessionState.ts`.
 */
export function buildChatUri(sessionUri: AhpUri, chatId: string): AhpUri {
  const encoded = Buffer.from(sessionUri, 'utf-8').toString('base64url');
  return `${AHP_CHAT_SCHEME}://${chatId}/${encoded}`;
}

export function buildDefaultChatUri(sessionUri: AhpUri): AhpUri {
  return buildChatUri(sessionUri, DEFAULT_CHAT_ID);
}

/**
 * Selects the highest client-offered protocol version we support.
 */
export function negotiateProtocolVersion(offered: readonly string[]): string | undefined {
  for (const preferred of SUPPORTED_AHP_VERSIONS) {
    if (offered.includes(preferred)) {
      return preferred;
    }
  }
  // Accept any 1.x or 0.9.x/0.10.x offered by newer Insiders builds
  for (const version of offered) {
    if (/^(1\.\d+\.\d+|0\.(9|10)\.\d+)$/.test(version)) {
      return version;
    }
  }
  return undefined;
}

import {
  ActionType,
  ChatInputAnswerState,
  ChatInputAnswerValueKind,
  ChatInputQuestionKind,
  ChatInputResponseKind,
  ConfirmationOptionKind,
  ResponsePartKind,
  ToolCallConfirmationReason,
  ToolResultContentType,
  type ChatInputAnswer,
  type ChatInputOption,
  type ChatInputQuestion,
  type ChatInputRequest,
  type ConfirmationOption,
  type StateAction,
  type ToolResultContent,
} from '../protocol/ahpTypes';
import type { AcpPermissionOption, AcpRequestPermissionParams } from './acpClient';
import { VSCODE_MCP_TOOL_PREFIX } from '../server/clientToolBridge';

/**
 * Stateful mapper translating Antigravity ACP `session/update` events and
 * `session/request_permission` requests into Agent Host Protocol `ChatAction`s.
 *
 * Closely modeled on `src/vs/platform/agentHost/node/codex/codexMapAppServerEvents.ts`.
 */

export interface AntigravityToolTrack {
  readonly toolCallId: string;
  readonly toolName: string;
  readonly displayName: string;
  started: boolean;
  ready: boolean;
  completed: boolean;
  waitingConfirmation: boolean;
  lastTitle?: string;
}

export interface ParsedAskQuestion {
  readonly question: string;
  readonly options: readonly string[];
  readonly isMultiSelect: boolean;
}

export interface ParsedPlanStep {
  readonly title: string;
  readonly status: 'pending' | 'in_progress' | 'done' | 'skipped' | 'failed';
}

export interface AntigravityTurnMapState {
  readonly turnId: string;
  readonly startedAtMs: number;
  partCounter: number;
  activeMarkdownPartId: string | undefined;
  activeReasoningPartId: string | undefined;
  activeReasoningStartedAtMs: number | undefined;
  accumulatedMarkdown: string;
  pendingQuestions?: {
    readonly toolCallId: string;
    readonly questions: readonly ParsedAskQuestion[];
  };
  readonly handledQuestionToolCallIds: Set<string>;
  readonly suppressedToolCallIds: Set<string>;
  suppressPostQuestionMarkdown: boolean;
  syntheticPlanToolId?: string;
  readonly tools: Map<string, AntigravityToolTrack>;
}

export function createTurnMapState(turnId: string): AntigravityTurnMapState {
  return {
    turnId,
    startedAtMs: Date.now(),
    partCounter: 0,
    activeMarkdownPartId: undefined,
    activeReasoningPartId: undefined,
    activeReasoningStartedAtMs: undefined,
    accumulatedMarkdown: '',
    pendingQuestions: undefined,
    handledQuestionToolCallIds: new Set(),
    suppressedToolCallIds: new Set(),
    suppressPostQuestionMarkdown: false,
    syntheticPlanToolId: undefined,
    tools: new Map(),
  };
}

export function resetTurnPromptSegment(state: AntigravityTurnMapState): void {
  state.activeMarkdownPartId = undefined;
  state.activeReasoningPartId = undefined;
  state.activeReasoningStartedAtMs = undefined;
  state.accumulatedMarkdown = '';
  state.pendingQuestions = undefined;
  state.suppressPostQuestionMarkdown = false;
}

export interface MappedUpdateResult {
  readonly actions: StateAction[];
  readonly title?: string;
  readonly activity?: string | null;
}

function nextPartId(state: AntigravityTurnMapState, prefix: string): string {
  state.partCounter += 1;
  return `${state.turnId}-${prefix}-${state.partCounter}`;
}

function closeActiveReasoning(state: AntigravityTurnMapState, actions: StateAction[]): void {
  if (state.activeReasoningPartId) {
    const duration =
      state.activeReasoningStartedAtMs !== undefined
        ? Math.max(0, Date.now() - state.activeReasoningStartedAtMs)
        : 0;
    actions.push({
      type: ActionType.ChatReasoning,
      turnId: state.turnId,
      partId: state.activeReasoningPartId,
      content: '',
      duration,
    });
    state.activeReasoningPartId = undefined;
    state.activeReasoningStartedAtMs = undefined;
  }
}

function extractChunkText(update: Record<string, unknown>): string {
  const content = update.content;
  if (typeof content === 'string') {
    return content;
  }
  if (content && typeof content === 'object') {
    const c = content as Record<string, unknown>;
    if (typeof c.text === 'string') {
      return c.text;
    }
  }
  if (typeof update.text === 'string') {
    return update.text;
  }
  return '';
}

function formatToolDisplayName(rawName: string | undefined, kind: string | undefined): string {
  if (!rawName && !kind) {
    return 'Tool';
  }
  const name = rawName ?? kind ?? 'Tool';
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
      return name
        .replace(/[_-]+/g, ' ')
        .replace(/\b\w/g, (ch) => ch.toUpperCase());
  }
}

function formatToolInput(rawInput: unknown): string | undefined {
  if (rawInput === undefined || rawInput === null) {
    return undefined;
  }
  if (typeof rawInput === 'string') {
    return rawInput;
  }
  if (typeof rawInput === 'object') {
    const obj = rawInput as Record<string, unknown>;
    if (typeof obj.CommandLine === 'string') {
      return obj.CommandLine;
    }
    if (typeof obj.command === 'string') {
      return obj.command;
    }
    if (typeof obj.Path === 'string') {
      return obj.Path;
    }
    if (typeof obj.path === 'string') {
      return obj.path;
    }
    try {
      const json = JSON.stringify(rawInput, null, 2);
      return json.length > 4000 ? json.slice(0, 4000) + '\n…' : json;
    } catch {
      return String(rawInput);
    }
  }
  return String(rawInput);
}

function extractToolOutputContent(update: Record<string, unknown>): ToolResultContent[] {
  const results: ToolResultContent[] = [];

  if (typeof update.rawOutput === 'string' && update.rawOutput.length > 0) {
    const truncated =
      update.rawOutput.length > 16000
        ? update.rawOutput.slice(0, 16000) + '\n…(truncated)'
        : update.rawOutput;
    results.push({ type: ToolResultContentType.Text, text: truncated });
  } else if (update.rawOutput && typeof update.rawOutput === 'object') {
    try {
      const json = JSON.stringify(update.rawOutput, null, 2);
      results.push({
        type: ToolResultContentType.Text,
        text: json.length > 16000 ? json.slice(0, 16000) + '\n…(truncated)' : json,
      });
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
          results.push({ type: ToolResultContentType.Text, text: inner.text });
        }
      } else if (block.type === 'text' && typeof block.text === 'string' && block.text.length > 0) {
        results.push({ type: ToolResultContentType.Text, text: block.text });
      } else if (block.type === 'diff' && typeof block.path === 'string') {
        results.push({
          type: ToolResultContentType.Text,
          text: `Modified ${block.path}`,
        });
      }
    }
  }

  return results;
}

const RECOMMENDED_PREFIX_RE = /^\(Recommended\)\s*/i;

export function parseAskQuestionArgs(raw: unknown): ParsedAskQuestion[] {
  if (!raw || typeof raw !== 'object') {
    return [];
  }
  const obj = raw as Record<string, unknown>;
  if (!Array.isArray(obj.questions)) {
    return [];
  }
  const out: ParsedAskQuestion[] = [];
  for (const entry of obj.questions) {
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
    const isMultiSelect = Boolean(q.is_multi_select ?? q.isMultiSelect);
    out.push({ question, options, isMultiSelect });
  }
  return out;
}

export function buildAskQuestionInputRequest(
  requestId: string,
  questions: readonly ParsedAskQuestion[],
): ChatInputRequest {
  const mapped: ChatInputQuestion[] = questions.map((q, idx) => {
    const id = `q_${idx}`;
    const title = questions.length > 1 ? `Question ${idx + 1}` : undefined;
    if (q.options.length > 0) {
      const options: ChatInputOption[] = q.options.map((rawOpt) => {
        const recommended = RECOMMENDED_PREFIX_RE.test(rawOpt);
        const label = rawOpt.replace(RECOMMENDED_PREFIX_RE, '').trim() || rawOpt;
        return {
          id: label,
          label,
          ...(recommended ? { recommended: true } : {}),
        };
      });
      return q.isMultiSelect
        ? {
            kind: ChatInputQuestionKind.MultiSelect,
            id,
            ...(title ? { title } : {}),
            message: q.question,
            required: true,
            options,
            allowFreeformInput: true,
          }
        : {
            kind: ChatInputQuestionKind.SingleSelect,
            id,
            ...(title ? { title } : {}),
            message: q.question,
            required: true,
            options,
            allowFreeformInput: true,
          };
    }
    return {
      kind: ChatInputQuestionKind.Text,
      id,
      ...(title ? { title } : {}),
      message: q.question,
      required: true,
    };
  });

  return {
    id: requestId,
    questions: mapped,
    _meta: { purpose: 'askUser' },
  };
}

export function formatInputAnswersForAgent(
  questions: readonly ParsedAskQuestion[],
  response: ChatInputResponseKind,
  answers?: Record<string, ChatInputAnswer>,
): string | undefined {
  if (response !== ChatInputResponseKind.Accept || !answers) {
    return undefined;
  }

  const lines: string[] = [];
  for (let i = 0; i < questions.length; i++) {
    const q = questions[i];
    const ans = answers[`q_${i}`];
    if (!ans) {
      continue;
    }

    let formatted = '';
    if (ans.state === ChatInputAnswerState.Skipped) {
      const free = ans.freeformValues?.map((v) => v.trim()).filter(Boolean) ?? [];
      formatted = free.length > 0 ? free.join(', ') : '(skipped)';
    } else {
      const val = ans.value;
      switch (val.kind) {
        case ChatInputAnswerValueKind.Text:
          formatted = val.value.trim();
          break;
        case ChatInputAnswerValueKind.Number:
        case ChatInputAnswerValueKind.Boolean:
          formatted = String(val.value);
          break;
        case ChatInputAnswerValueKind.Selected: {
          const free = val.freeformValues?.map((v) => v.trim()).filter(Boolean) ?? [];
          formatted = free.length > 0 ? free.join(', ') : val.value;
          break;
        }
        case ChatInputAnswerValueKind.SelectedMany: {
          const free = val.freeformValues?.map((v) => v.trim()).filter(Boolean) ?? [];
          const combined = [...val.value, ...free].filter(Boolean);
          formatted = combined.join(', ');
          break;
        }
      }
    }

    if (!formatted) {
      continue;
    }
    if (questions.length === 1) {
      lines.push(formatted);
    } else {
      lines.push(`${q.question}\nAnswer: ${formatted}`);
    }
  }

  const text = lines.join('\n\n').trim();
  return text.length > 0 ? text : undefined;
}

export function parsePlanSteps(raw: unknown): ParsedPlanStep[] {
  let list: unknown[] | undefined;
  if (Array.isArray(raw)) {
    list = raw;
  } else if (raw && typeof raw === 'object') {
    const obj = raw as Record<string, unknown>;
    if (Array.isArray(obj.steps)) {
      list = obj.steps;
    } else if (Array.isArray(obj.entries)) {
      list = obj.entries;
    }
  }
  if (!list) {
    return [];
  }

  const out: ParsedPlanStep[] = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') {
      continue;
    }
    const obj = item as Record<string, unknown>;
    const title =
      typeof obj.title === 'string'
        ? obj.title.trim()
        : typeof obj.content === 'string'
          ? obj.content.trim()
          : '';
    if (!title) {
      continue;
    }
    const rawStatus = typeof obj.status === 'string' ? obj.status.toLowerCase() : 'pending';
    const status: ParsedPlanStep['status'] =
      rawStatus === 'done' || rawStatus === 'completed'
        ? 'done'
        : rawStatus === 'in_progress' || rawStatus === 'in-progress'
          ? 'in_progress'
          : rawStatus === 'skipped'
            ? 'skipped'
            : rawStatus === 'failed'
              ? 'failed'
              : 'pending';
    out.push({ title, status });
  }
  return out;
}

export function formatPlanChecklist(steps: readonly ParsedPlanStep[]): {
  summary: string;
  activeStep?: string;
  checklistText: string;
} {
  const total = steps.length;
  const doneCount = steps.filter((s) => s.status === 'done').length;
  const active = steps.find((s) => s.status === 'in_progress');

  const summary = active
    ? `Plan (${doneCount}/${total}) — ${active.title}`
    : doneCount === total && total > 0
      ? `Plan (${doneCount}/${total} completed)`
      : `Plan (${doneCount}/${total})`;

  const lines = steps.map((s) => {
    switch (s.status) {
      case 'done':
        return `✓ ${s.title}`;
      case 'in_progress':
        return `▸ ${s.title} (in progress)`;
      case 'skipped':
        return `⊘ ${s.title} (skipped)`;
      case 'failed':
        return `✗ ${s.title} (failed)`;
      default:
        return `○ ${s.title}`;
    }
  });

  return {
    summary,
    activeStep: active?.title,
    checklistText: lines.join('\n'),
  };
}

export function mapPermissionOptions(options: readonly AcpPermissionOption[]): ConfirmationOption[] {
  return options.map((opt) => {
    const isApprove =
      opt.kind === 'allow_once' ||
      opt.kind === 'allow_always' ||
      opt.kind.startsWith('allow');
    const group =
      opt.kind === 'allow_once'
        ? 0
        : opt.kind === 'allow_always'
          ? 1
          : 2;
    return {
      id: opt.optionId,
      label: opt.name,
      kind: isApprove ? ConfirmationOptionKind.Approve : ConfirmationOptionKind.Deny,
      group,
    };
  });
}

export function mapAcpPermissionRequest(
  state: AntigravityTurnMapState,
  params: AcpRequestPermissionParams,
): StateAction[] {
  const actions: StateAction[] = [];
  closeActiveReasoning(state, actions);
  state.activeMarkdownPartId = undefined;

  const tc = params.toolCall;
  const toolCallId = tc.toolCallId || `perm-${Date.now()}`;
  const toolName = tc.name ?? tc.kind ?? 'antigravity_tool';
  const displayName = formatToolDisplayName(tc.name, tc.kind);
  const title = tc.title || displayName;

  let track = state.tools.get(toolCallId);
  if (!track) {
    track = {
      toolCallId,
      toolName,
      displayName,
      started: false,
      ready: false,
      completed: false,
      waitingConfirmation: false,
      lastTitle: title,
    };
    state.tools.set(toolCallId, track);
  }

  if (!track.started) {
    track.started = true;
    actions.push({
      type: ActionType.ChatToolCallStart,
      turnId: state.turnId,
      toolCallId,
      toolName,
      displayName,
      intention: title,
    });
  }

  track.ready = true;
  track.waitingConfirmation = true;
  track.lastTitle = title;

  const toolInput = formatToolInput(tc.rawInput);
  actions.push({
    type: ActionType.ChatToolCallReady,
    turnId: state.turnId,
    toolCallId,
    intention: title,
    invocationMessage: title,
    ...(toolInput !== undefined ? { toolInput } : {}),
    confirmationTitle: `Approve ${displayName}`,
    options: mapPermissionOptions(params.options),
  });

  return actions;
}

export function mapAcpSessionUpdate(
  state: AntigravityTurnMapState,
  update: Record<string, unknown> & { readonly sessionUpdate: string },
): MappedUpdateResult {
  const actions: StateAction[] = [];
  let title: string | undefined;
  let activity: string | null | undefined;

  switch (update.sessionUpdate) {
    case 'agent_thought_chunk': {
      const text = extractChunkText(update);
      if (!text) {
        break;
      }
      state.activeMarkdownPartId = undefined;
      if (!state.activeReasoningPartId) {
        const partId = nextPartId(state, 'reasoning');
        state.activeReasoningPartId = partId;
        state.activeReasoningStartedAtMs = Date.now();
        actions.push({
          type: ActionType.ChatResponsePart,
          turnId: state.turnId,
          part: {
            kind: ResponsePartKind.Reasoning,
            id: partId,
            content: '',
            startedAt: new Date(state.activeReasoningStartedAtMs).toISOString(),
          },
        });
      }
      actions.push({
        type: ActionType.ChatReasoning,
        turnId: state.turnId,
        partId: state.activeReasoningPartId,
        content: text,
      });
      activity = 'Thinking…';
      break;
    }

    case 'agent_message_chunk': {
      const text = extractChunkText(update);
      if (!text) {
        break;
      }
      // `agy acp` emits a plain-text numbered option list right after `ask_question`.
      // Suppress that duplicate fallback when we're presenting VS Code's interactive carousel.
      if (state.suppressPostQuestionMarkdown) {
        break;
      }
      closeActiveReasoning(state, actions);
      state.accumulatedMarkdown += text;
      if (!state.activeMarkdownPartId) {
        const partId = nextPartId(state, 'md');
        state.activeMarkdownPartId = partId;
        actions.push({
          type: ActionType.ChatResponsePart,
          turnId: state.turnId,
          part: {
            kind: ResponsePartKind.Markdown,
            id: partId,
            content: '',
          },
        });
      }
      actions.push({
        type: ActionType.ChatDelta,
        turnId: state.turnId,
        partId: state.activeMarkdownPartId,
        content: text,
      });
      activity = 'Responding…';
      break;
    }

    case 'tool_call':
    case 'tool_call_update': {
      closeActiveReasoning(state, actions);
      state.activeMarkdownPartId = undefined;

      const toolCallId = typeof update.toolCallId === 'string' ? update.toolCallId : undefined;
      if (!toolCallId) {
        break;
      }

      const rawName = typeof update.name === 'string' ? update.name : undefined;

      // Suppress duplicate ACP tool cards for VS Code client tools bridged through our
      // `vscode` MCP server — AhpWebSocketServer renders them directly as native client-owned
      // tool calls (`contributor: { kind: 'client', clientId }`).
      if (
        (rawName && rawName.startsWith(VSCODE_MCP_TOOL_PREFIX)) ||
        state.suppressedToolCallIds.has(toolCallId)
      ) {
        state.suppressedToolCallIds.add(toolCallId);
        break;
      }

      // Intercept `ask_question` so we can surface VS Code's native interactive Question Carousel
      // instead of a generic "Run ask_question" tool call.
      if (rawName === 'ask_question') {
        const status = typeof update.status === 'string' ? update.status : 'in_progress';
        if (
          status !== 'completed' &&
          status !== 'failed' &&
          status !== 'cancelled' &&
          !state.handledQuestionToolCallIds.has(toolCallId)
        ) {
          const questions = parseAskQuestionArgs(update.args ?? update.rawInput);
          if (questions.length > 0) {
            state.pendingQuestions = { toolCallId, questions };
            state.suppressPostQuestionMarkdown = true;
            activity = questions[0].question;
          }
        }
        break;
      }

      // Render `update_steps` as a clean multi-step checklist instead of raw JSON tool args.
      if (rawName === 'update_steps') {
        const steps = parsePlanSteps(update.args ?? update.rawInput);
        if (steps.length > 0) {
          const formatted = formatPlanChecklist(steps);
          const status = typeof update.status === 'string' ? update.status : 'in_progress';
          const checklistOutput: ToolResultContent[] = [
            { type: ToolResultContentType.Text, text: formatted.checklistText },
          ];
          let track = state.tools.get(toolCallId);
          if (!track) {
            track = {
              toolCallId,
              toolName: 'update_steps',
              displayName: 'Plan',
              started: false,
              ready: false,
              completed: false,
              waitingConfirmation: false,
              lastTitle: formatted.summary,
            };
            state.tools.set(toolCallId, track);
          }
          track.lastTitle = formatted.summary;
          if (!track.started) {
            track.started = true;
            actions.push({
              type: ActionType.ChatToolCallStart,
              turnId: state.turnId,
              toolCallId,
              toolName: 'update_steps',
              displayName: 'Plan',
              intention: formatted.summary,
            });
          }
          if (!track.ready) {
            track.ready = true;
            actions.push({
              type: ActionType.ChatToolCallReady,
              turnId: state.turnId,
              toolCallId,
              intention: formatted.summary,
              invocationMessage: formatted.summary,
              confirmed: ToolCallConfirmationReason.NotNeeded,
            });
          }
          if (status === 'completed' || status === 'failed' || status === 'cancelled') {
            if (!track.completed) {
              track.completed = true;
              actions.push({
                type: ActionType.ChatToolCallComplete,
                turnId: state.turnId,
                toolCallId,
                result: {
                  success: status === 'completed',
                  pastTenseMessage: formatted.summary,
                  content: checklistOutput,
                },
              });
            }
          } else {
            actions.push({
              type: ActionType.ChatToolCallContentChanged,
              turnId: state.turnId,
              toolCallId,
              content: checklistOutput,
            });
          }
          activity = formatted.activeStep ?? formatted.summary;
          break;
        }
      }
      const kind = typeof update.kind === 'string' ? update.kind : undefined;
      const status = typeof update.status === 'string' ? update.status : 'in_progress';
      const toolTitle = typeof update.title === 'string' && update.title.trim() ? update.title.trim() : undefined;
      const toolName = rawName ?? kind ?? 'antigravity_tool';
      const displayName = formatToolDisplayName(rawName, kind);

      let track = state.tools.get(toolCallId);
      if (!track) {
        track = {
          toolCallId,
          toolName,
          displayName,
          started: false,
          ready: false,
          completed: false,
          waitingConfirmation: false,
          lastTitle: toolTitle,
        };
        state.tools.set(toolCallId, track);
      }

      if (toolTitle) {
        track.lastTitle = toolTitle;
      }

      if (!track.started) {
        track.started = true;
        actions.push({
          type: ActionType.ChatToolCallStart,
          turnId: state.turnId,
          toolCallId,
          toolName: track.toolName,
          displayName: track.displayName,
          intention: track.lastTitle ?? track.displayName,
        });
      }

      const invocationMsg = track.lastTitle ?? track.displayName;
      const toolInput = formatToolInput(update.rawInput ?? update.args);

      // Move to running unless already ready or waiting on user confirmation
      if (!track.ready && status !== 'pending') {
        track.ready = true;
        actions.push({
          type: ActionType.ChatToolCallReady,
          turnId: state.turnId,
          toolCallId,
          intention: invocationMsg,
          invocationMessage: invocationMsg,
          ...(toolInput !== undefined ? { toolInput } : {}),
          confirmed: ToolCallConfirmationReason.NotNeeded,
        });
      }

      const outputContent = extractToolOutputContent(update);

      if (status === 'completed' || status === 'failed' || status === 'cancelled') {
        if (!track.ready) {
          track.ready = true;
          actions.push({
            type: ActionType.ChatToolCallReady,
            turnId: state.turnId,
            toolCallId,
            intention: invocationMsg,
            invocationMessage: invocationMsg,
            ...(toolInput !== undefined ? { toolInput } : {}),
            confirmed: ToolCallConfirmationReason.NotNeeded,
          });
        }
        if (!track.completed) {
          track.completed = true;
          track.waitingConfirmation = false;
          const success = status === 'completed';
          actions.push({
            type: ActionType.ChatToolCallComplete,
            turnId: state.turnId,
            toolCallId,
            result: {
              success,
              pastTenseMessage: success
                ? invocationMsg
                : `${invocationMsg} (${status})`,
              ...(outputContent.length > 0 ? { content: outputContent } : {}),
              ...(!success ? { error: { message: `Tool ${status}` } } : {}),
            },
          });
        }
        activity = null;
      } else if (outputContent.length > 0 && track.ready && !track.waitingConfirmation) {
        actions.push({
          type: ActionType.ChatToolCallContentChanged,
          turnId: state.turnId,
          toolCallId,
          content: outputContent,
        });
        activity = `Running ${track.displayName}…`;
      } else {
        activity = `Running ${track.displayName}…`;
      }
      break;
    }

    case 'session_info_update': {
      if (typeof update.title === 'string' && update.title.trim()) {
        title = update.title.trim();
      }
      break;
    }

    case 'usage_update': {
      const used = typeof update.used === 'number' ? update.used : undefined;
      if (used !== undefined && used > 0) {
        actions.push({
          type: ActionType.ChatUsage,
          turnId: state.turnId,
          usage: {
            inputTokens: used,
          },
        });
      }
      break;
    }

    case 'plan': {
      const steps = parsePlanSteps(update);
      if (steps.length > 0) {
        closeActiveReasoning(state, actions);
        state.activeMarkdownPartId = undefined;

        const formatted = formatPlanChecklist(steps);
        const toolCallId = state.syntheticPlanToolId ?? `${state.turnId}-plan`;
        state.syntheticPlanToolId = toolCallId;
        const checklistOutput: ToolResultContent[] = [
          { type: ToolResultContentType.Text, text: formatted.checklistText },
        ];

        let track = state.tools.get(toolCallId);
        if (!track) {
          track = {
            toolCallId,
            toolName: 'plan',
            displayName: 'Plan',
            started: true,
            ready: true,
            completed: false,
            waitingConfirmation: false,
            lastTitle: formatted.summary,
          };
          state.tools.set(toolCallId, track);
          actions.push({
            type: ActionType.ChatToolCallStart,
            turnId: state.turnId,
            toolCallId,
            toolName: 'plan',
            displayName: 'Plan',
            intention: formatted.summary,
          });
          actions.push({
            type: ActionType.ChatToolCallReady,
            turnId: state.turnId,
            toolCallId,
            intention: formatted.summary,
            invocationMessage: formatted.summary,
            confirmed: ToolCallConfirmationReason.NotNeeded,
          });
        } else {
          track.lastTitle = formatted.summary;
        }
        actions.push({
          type: ActionType.ChatToolCallContentChanged,
          turnId: state.turnId,
          toolCallId,
          content: checklistOutput,
        });
        activity = formatted.activeStep ?? formatted.summary;
      }
      break;
    }

    default:
      break;
  }

  return { actions, title, activity };
}

export function finalizeTurnMapState(state: AntigravityTurnMapState): StateAction[] {
  const actions: StateAction[] = [];
  closeActiveReasoning(state, actions);

  // Close any dangling running tool calls gracefully
  for (const [, track] of state.tools) {
    if (track.started && !track.completed) {
      if (!track.ready) {
        actions.push({
          type: ActionType.ChatToolCallReady,
          turnId: state.turnId,
          toolCallId: track.toolCallId,
          invocationMessage: track.lastTitle ?? track.displayName,
          confirmed: ToolCallConfirmationReason.NotNeeded,
        });
      }
      actions.push({
        type: ActionType.ChatToolCallComplete,
        turnId: state.turnId,
        toolCallId: track.toolCallId,
        result: {
          success: true,
          pastTenseMessage: track.lastTitle ?? track.displayName,
        },
      });
      track.completed = true;
    }
  }

  state.activeMarkdownPartId = undefined;
  return actions;
}

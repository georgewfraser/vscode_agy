import {
  ActionType,
  ConfirmationOptionKind,
  ResponsePartKind,
  ToolCallConfirmationReason,
  ToolResultContentType,
  type ConfirmationOption,
  type StateAction,
  type ToolResultContent,
} from '../protocol/ahpTypes';
import type { AcpPermissionOption, AcpRequestPermissionParams } from './acpClient';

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

export interface AntigravityTurnMapState {
  readonly turnId: string;
  readonly startedAtMs: number;
  partCounter: number;
  activeMarkdownPartId: string | undefined;
  activeReasoningPartId: string | undefined;
  activeReasoningStartedAtMs: number | undefined;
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
    tools: new Map(),
  };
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
      closeActiveReasoning(state, actions);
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
      const entries = Array.isArray(update.entries) ? update.entries : [];
      if (entries.length > 0) {
        const active = entries.find(
          (e): e is Record<string, unknown> =>
            Boolean(e && typeof e === 'object' && (e as Record<string, unknown>).status === 'in_progress'),
        );
        if (active && typeof active.content === 'string') {
          activity = active.content;
        }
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

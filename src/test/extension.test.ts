import * as assert from 'assert';
import * as vscode from 'vscode';
import { WebSocket } from 'ws';
import type { AntigravityExtensionStatus } from '../extension';
import { AntigravityAgent } from '../antigravity/antigravityAgent';
import { AhpWebSocketServer } from '../server/ahpServer';
import {
  VSCODE_MCP_TOOL_PREFIX,
  normalizeInputSchema,
  toolCallResultToMcpResult,
} from '../server/clientToolBridge';
import {
  buildAskQuestionInputRequest,
  createTurnMapState,
  finalizeTurnMapState,
  formatInputAnswersForAgent,
  mapAcpPermissionRequest,
  mapAcpSessionUpdate,
} from '../antigravity/eventMapper';
import {
  ANTIGRAVITY_PROVIDER_ID,
  ActionType,
  ChatInputAnswerState,
  ChatInputAnswerValueKind,
  ChatInputQuestionKind,
  ChatInputResponseKind,
  MessageKind,
  ROOT_STATE_URI,
  ToolCallContributorKind,
  ToolResultContentType,
  buildDefaultChatUri,
} from '../protocol/ahpTypes';

suite('Antigravity Custom Agent Extension Test Suite', () => {
  test('eventMapper translates ACP thoughts, text chunks, tool calls, and permissions into AHP actions', () => {
    const state = createTurnMapState('turn-1');

    const thought = mapAcpSessionUpdate(state, {
      sessionUpdate: 'agent_thought_chunk',
      content: { type: 'text', text: 'Inspecting workspace...' },
    });
    assert.strictEqual(thought.actions.length, 2);
    assert.strictEqual(thought.actions[0].type, ActionType.ChatResponsePart);
    assert.strictEqual(thought.actions[1].type, ActionType.ChatReasoning);

    const toolStart = mapAcpSessionUpdate(state, {
      sessionUpdate: 'tool_call',
      toolCallId: 'call-1',
      name: 'read_file',
      title: 'Read package.json',
      status: 'in_progress',
      rawInput: { Path: '/tmp/package.json' },
    });
    assert.ok(toolStart.actions.some((a) => a.type === ActionType.ChatToolCallStart));
    assert.ok(toolStart.actions.some((a) => a.type === ActionType.ChatToolCallReady));

    const toolDone = mapAcpSessionUpdate(state, {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'call-1',
      name: 'read_file',
      status: 'completed',
      rawOutput: '{"name":"demo"}',
    });
    assert.strictEqual(toolDone.actions[0].type, ActionType.ChatToolCallComplete);

    const permActions = mapAcpPermissionRequest(state, {
      sessionId: 'acp-1',
      toolCall: {
        toolCallId: 'call-2',
        name: 'run_command',
        title: 'Run npm test',
        rawInput: { CommandLine: 'npm test' },
      },
      options: [
        { optionId: 'allow-1', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'reject-1', name: 'Deny', kind: 'reject_once' },
      ],
    });
    const readyPerm = permActions.find((a) => a.type === ActionType.ChatToolCallReady);
    assert.ok(readyPerm, 'Permission request should emit ChatToolCallReady');
    assert.strictEqual(readyPerm.confirmed, undefined, 'Permission request should await confirmation');
    assert.strictEqual((readyPerm.options as unknown[]).length, 2);

    const msg = mapAcpSessionUpdate(state, {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'All done!' },
    });
    assert.strictEqual(msg.actions[0].type, ActionType.ChatResponsePart);
    assert.strictEqual(msg.actions[1].type, ActionType.ChatDelta);
    assert.strictEqual(msg.actions[1].content, 'All done!');

    const finalActions = finalizeTurnMapState(state);
    assert.ok(Array.isArray(finalActions));
  });

  test('eventMapper maps update_steps, plan updates, and ask_question to checklists and AHP ChatInputRequest', () => {
    const state = createTurnMapState('turn-plan-q');

    const stepsUpdate = mapAcpSessionUpdate(state, {
      sessionUpdate: 'tool_call',
      toolCallId: 'steps-1',
      name: 'update_steps',
      status: 'completed',
      args: {
        steps: [
          { title: 'Inspect repository', status: 'done' },
          { title: 'Ask user preference', status: 'in_progress' },
          { title: 'Apply changes', status: 'pending' },
        ],
      },
    });
    const completeAction = stepsUpdate.actions.find((a) => a.type === ActionType.ChatToolCallComplete);
    assert.ok(completeAction, 'update_steps should complete cleanly');
    const result = completeAction.result as { pastTenseMessage: string; content: Array<{ text: string }> };
    assert.ok(result.pastTenseMessage.includes('Plan (1/3) — Ask user preference'));
    assert.ok(result.content[0].text.includes('✓ Inspect repository'));
    assert.ok(result.content[0].text.includes('▸ Ask user preference (in progress)'));
    assert.ok(result.content[0].text.includes('○ Apply changes'));

    const planUpdate = mapAcpSessionUpdate(state, {
      sessionUpdate: 'plan',
      entries: [
        { content: 'Draft design', status: 'completed' },
        { content: 'Verify build', status: 'in_progress' },
      ],
    });
    assert.ok(planUpdate.actions.some((a) => a.type === ActionType.ChatToolCallContentChanged));
    assert.strictEqual(planUpdate.activity, 'Verify build');

    const askUpdate = mapAcpSessionUpdate(state, {
      sessionUpdate: 'tool_call',
      toolCallId: 'ask-1',
      name: 'ask_question',
      status: 'in_progress',
      args: {
        questions: [
          {
            question: 'Which color do you prefer?',
            options: ['(Recommended) Blue', 'Red'],
            is_multi_select: false,
          },
          {
            question: 'Select target platforms',
            options: ['macOS', 'Linux', 'Windows'],
            is_multi_select: true,
          },
        ],
      },
    });
    assert.strictEqual(askUpdate.actions.length, 0, 'ask_question should not emit a generic tool call');
    assert.ok(state.pendingQuestions, 'ask_question should be captured on turn state');
    assert.strictEqual(state.pendingQuestions.questions.length, 2);

    // Duplicate plain-text fallback markdown after ask_question should be suppressed
    const suppressed = mapAcpSessionUpdate(state, {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: '\nWhich color do you prefer?\n- [1] Blue\n- [2] Red\n' },
    });
    assert.strictEqual(suppressed.actions.length, 0);

    // Once handled and reset for the follow-up round, a completed update for the same toolCallId
    // must NOT re-trigger pendingQuestions or suppress the final answer markdown.
    state.handledQuestionToolCallIds.add('ask-1');
    state.pendingQuestions = undefined;
    state.suppressPostQuestionMarkdown = false;
    mapAcpSessionUpdate(state, {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'ask-1',
      name: 'ask_question',
      status: 'completed',
      args: { questions: [{ question: 'Which color do you prefer?', options: ['Blue', 'Red'] }] },
    });
    assert.strictEqual(state.pendingQuestions, undefined);
    assert.strictEqual(state.suppressPostQuestionMarkdown, false);

    const inputReq = buildAskQuestionInputRequest('req-1', [
      { question: 'Which color do you prefer?', options: ['(Recommended) Blue', 'Red'], isMultiSelect: false },
      { question: 'Select target platforms', options: ['macOS', 'Linux', 'Windows'], isMultiSelect: true },
    ]);
    assert.strictEqual(inputReq.questions?.length, 2);
    assert.strictEqual(inputReq.questions?.[0].kind, ChatInputQuestionKind.SingleSelect);
    assert.strictEqual(inputReq.questions?.[1].kind, ChatInputQuestionKind.MultiSelect);
    if (inputReq.questions?.[0].kind === ChatInputQuestionKind.SingleSelect) {
      assert.strictEqual(inputReq.questions[0].options[0].label, 'Blue');
      assert.strictEqual(inputReq.questions[0].options[0].recommended, true);
      assert.strictEqual(inputReq.questions[0].allowFreeformInput, true);
    }

    const answerText = formatInputAnswersForAgent(
      [
        { question: 'Which color do you prefer?', options: ['(Recommended) Blue', 'Red'], isMultiSelect: false },
        { question: 'Select target platforms', options: ['macOS', 'Linux', 'Windows'], isMultiSelect: true },
      ],
      ChatInputResponseKind.Accept,
      {
        q_0: {
          state: ChatInputAnswerState.Submitted,
          value: { kind: ChatInputAnswerValueKind.Selected, value: 'Blue' },
        },
        q_1: {
          state: ChatInputAnswerState.Submitted,
          value: { kind: ChatInputAnswerValueKind.SelectedMany, value: ['macOS', 'Linux'] },
        },
      },
    );
    assert.ok(answerText?.includes('Answer: Blue'));
    assert.ok(answerText?.includes('Answer: macOS, Linux'));
  });

  test('ClientToolBridge suppresses duplicate mcp_vscode_* cards and converts text/image results', () => {
    const state = createTurnMapState('turn-client-tool');

    // Start reasoning before the bridged client tool call
    mapAcpSessionUpdate(state, {
      sessionUpdate: 'agent_thought_chunk',
      content: { type: 'text', text: 'Opening browser...' },
    });

    const bridgedStart = mapAcpSessionUpdate(state, {
      sessionUpdate: 'tool_call',
      toolCallId: 'acp-call-99',
      name: `${VSCODE_MCP_TOOL_PREFIX}openBrowserPage`,
      status: 'in_progress',
      args: { url: 'https://example.com' },
    });
    // Should close reasoning, but emit NO ChatToolCallStart/Ready for the bridged tool
    assert.strictEqual(
      bridgedStart.actions.some((a) => a.type === ActionType.ChatToolCallStart),
      false,
    );
    assert.strictEqual(
      bridgedStart.actions.some((a) => a.type === ActionType.ChatReasoning),
      true,
    );

    // Follow-up update without `name` should still be suppressed via suppressedToolCallIds
    const bridgedDone = mapAcpSessionUpdate(state, {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'acp-call-99',
      status: 'completed',
      rawOutput: 'Opened page',
    });
    assert.strictEqual(bridgedDone.actions.length, 0);

    const mcpOk = toolCallResultToMcpResult({
      success: true,
      pastTenseMessage: 'Captured screenshot',
      content: [
        { type: ToolResultContentType.Text, text: 'Page title: Example Domain' },
        {
          type: ToolResultContentType.EmbeddedResource,
          data: 'iVBORw0KGgo=',
          contentType: 'image/png',
        },
      ],
    });
    assert.strictEqual(mcpOk.isError, undefined);
    assert.strictEqual(mcpOk.content.length, 2);
    assert.deepStrictEqual(mcpOk.content[0], { type: 'text', text: 'Page title: Example Domain' });
    assert.deepStrictEqual(mcpOk.content[1], {
      type: 'image',
      data: 'iVBORw0KGgo=',
      mimeType: 'image/png',
    });

    const mcpErr = toolCallResultToMcpResult({
      success: false,
      pastTenseMessage: 'Failed to open page',
      error: { message: 'User cancelled' },
    });
    assert.strictEqual(mcpErr.isError, true);
    assert.deepStrictEqual(mcpErr.content[0], { type: 'text', text: 'User cancelled' });

    const sanitized = normalizeInputSchema({
      type: 'object',
      additionalProperties: false,
      properties: {
        permissionLevel: {
          enum: ['default', 'autoApprove', null],
          description: 'Permission level',
        },
        sessionTemplate: {
          type: ['object', 'null'],
          additionalProperties: false,
          properties: {
            modelId: { type: ['string', 'null'] },
            config: { type: ['object', 'null'], additionalProperties: true },
          },
        },
        tags: { type: 'array' },
        unionField: { anyOf: [{ type: 'null' }, { type: 'integer', minimum: 1 }] },
      },
      required: ['permissionLevel', 'nonexistentField'],
    }) as {
      type: string;
      properties: Record<string, Record<string, unknown>>;
      required?: string[];
      additionalProperties?: unknown;
    };
    assert.strictEqual(sanitized.type, 'object');
    assert.strictEqual(sanitized.additionalProperties, undefined);
    assert.strictEqual(sanitized.properties.permissionLevel.type, 'string');
    assert.deepStrictEqual(sanitized.properties.permissionLevel.enum, ['default', 'autoApprove']);
    assert.strictEqual(sanitized.properties.sessionTemplate.type, 'object');
    assert.strictEqual(
      (sanitized.properties.sessionTemplate.properties as Record<string, Record<string, unknown>>).modelId.type,
      'string',
    );
    assert.deepStrictEqual(sanitized.properties.tags.items, { type: 'string' });
    assert.strictEqual(sanitized.properties.unionField.type, 'integer');
    assert.strictEqual(sanitized.properties.unionField.minimum, 1);
    assert.deepStrictEqual(sanitized.required, ['permissionLevel']);
  });

  test('Extension activates, discovers Antigravity models, and registers remoteAgentHost with VS Code Insiders', async function () {
    this.timeout(25000);

    const ext = vscode.extensions.getExtension<AntigravityExtensionStatus>(
      'local.vscode-antigravity-agent',
    );
    assert.ok(ext, 'Extension should be installed in test host');

    await ext.activate();
    assert.strictEqual(ext.isActive, true, 'Extension should be active');

    const status = await vscode.commands.executeCommand<AntigravityExtensionStatus>(
      'antigravity-agent.status',
    );
    assert.ok(status, 'Status command should return status object');
    assert.strictEqual(status.running, true, 'AHP WebSocket server should be running');
    assert.ok(status.address?.startsWith('ws://127.0.0.1:'), `Expected loopback ws address, got ${status.address}`);
    assert.strictEqual(
      status.remoteAgentHostRegistered,
      true,
      'vscode.chat.registerRemoteAgentHost should be enabled and registered',
    );
    assert.ok(status.modelCount > 0, `Expected Antigravity models to be discovered, got ${status.modelCount}`);

    // Wait briefly for VS Code Insiders itself to dial our registered remote agent host
    let connectedClients = status.connectedClients;
    for (let i = 0; i < 20 && connectedClients === 0; i++) {
      await new Promise((r) => setTimeout(r, 250));
      const next = await vscode.commands.executeCommand<AntigravityExtensionStatus>(
        'antigravity-agent.status',
      );
      connectedClients = next?.connectedClients ?? 0;
    }
    assert.ok(
      connectedClients >= 1,
      `Expected VS Code Insiders to connect to our registered AHP WebSocket host, connectedClients=${connectedClients}`,
    );
  });

  test('End-to-end AHP WebSocket session executes a real Antigravity prompt and streams response', async function () {
    this.timeout(45000);

    // Spin up an isolated server instance on port 0 with known token to test full AHP wire roundtrip
    const agent = new AntigravityAgent({ defaultWorkingDirectory: process.cwd() });
    await agent.initialize();
    const server = new AhpWebSocketServer(agent, { port: 0, connectionToken: 'test-token' });
    const addr = await server.start();

    const ws = new WebSocket(`${addr}?tkn=test-token`);
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });

    let nextId = 1;
    const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
    const receivedActions: Array<{ channel: string; action: Record<string, unknown> }> = [];
    let turnDoneResolve: (() => void) | undefined;
    const turnDone = new Promise<void>((resolve) => {
      turnDoneResolve = resolve;
    });

    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString('utf-8')) as Record<string, unknown>;
      if (typeof msg.id === 'number') {
        const entry = pending.get(msg.id);
        if (entry) {
          pending.delete(msg.id);
          if (msg.error) {
            entry.reject(new Error(JSON.stringify(msg.error)));
          } else {
            entry.resolve(msg.result);
          }
        }
      } else if (msg.method === 'action' && msg.params && typeof msg.params === 'object') {
        const env = msg.params as { channel: string; action: Record<string, unknown> };
        receivedActions.push(env);
        if (
          env.action.type === ActionType.ChatTurnComplete ||
          env.action.type === ActionType.ChatError
        ) {
          turnDoneResolve?.();
        }
      }
    });

    const rpc = <T>(method: string, params: unknown): Promise<T> => {
      const id = nextId++;
      return new Promise<T>((resolve, reject) => {
        pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
        ws.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
      });
    };

    try {
      const init = await rpc<{ protocolVersion: string; snapshots: Array<{ resource: string; state: { agents: Array<{ provider: string; models: unknown[] }> } }> }>('initialize', {
        channel: ROOT_STATE_URI,
        protocolVersions: ['1.0.0', '0.10.0', '0.9.0'],
        clientId: 'test-client',
        initialSubscriptions: [ROOT_STATE_URI],
      });
      assert.strictEqual(init.protocolVersion, '1.0.0');
      assert.strictEqual(init.snapshots[0].state.agents[0].provider, ANTIGRAVITY_PROVIDER_ID);
      assert.ok(init.snapshots[0].state.agents[0].models.length > 0);

      const resolvedCfg = await rpc<{
        schema: { properties: Record<string, { enum?: string[]; sessionMutable?: boolean; chatMutable?: boolean }> };
        values: Record<string, unknown>;
      }>('resolveSessionConfig', {
        provider: ANTIGRAVITY_PROVIDER_ID,
        config: { autoApprove: 'autoApprove' },
      });
      assert.deepStrictEqual(resolvedCfg.schema.properties.mode?.enum, ['interactive', 'plan']);
      assert.strictEqual(resolvedCfg.schema.properties.mode?.sessionMutable, true);
      assert.deepStrictEqual(resolvedCfg.schema.properties.autoApprove?.enum, ['default', 'autoApprove']);
      assert.strictEqual(resolvedCfg.schema.properties.autoApprove?.sessionMutable, true);
      assert.strictEqual(resolvedCfg.values.autoApprove, 'autoApprove');

      const sessionUri = 'ahp-session:/test-e2e-session';
      await rpc('createSession', {
        channel: sessionUri,
        provider: ANTIGRAVITY_PROVIDER_ID,
      });

      const chatUri = buildDefaultChatUri(sessionUri);
      const sub = await rpc<{ snapshot: { resource: string; state: { turns: unknown[] } } }>('subscribe', {
        channel: chatUri,
      });
      assert.strictEqual(sub.snapshot.resource, chatUri);

      ws.send(
        JSON.stringify({
          jsonrpc: '2.0',
          method: 'dispatchAction',
          params: {
            channel: chatUri,
            clientSeq: 1,
            action: {
              type: ActionType.ChatTurnStarted,
              turnId: 'turn-e2e-1',
              startedAt: new Date().toISOString(),
              message: {
                text: 'Reply with only the single word: PONG',
                origin: { kind: MessageKind.User },
              },
            },
          },
        }),
      );

      await turnDone;

      const deltaText = receivedActions
        .filter((e) => e.channel === chatUri && e.action.type === ActionType.ChatDelta)
        .map((e) => String(e.action.content ?? ''))
        .join('');
      const completed = receivedActions.some(
        (e) => e.channel === chatUri && e.action.type === ActionType.ChatTurnComplete,
      );

      assert.strictEqual(completed, true, 'Turn should complete cleanly');
      assert.ok(
        deltaText.toUpperCase().includes('PONG'),
        `Expected streamed response to contain PONG, got: ${JSON.stringify(deltaText)}`,
      );

      await rpc('disposeSession', { channel: sessionUri });
    } finally {
      ws.close();
      server.dispose();
      agent.dispose();
    }
  });

  test('End-to-end AHP client tool bridge executes a VS Code client tool via agy acp', async function () {
    this.timeout(60000);

    const agent = new AntigravityAgent({ defaultWorkingDirectory: process.cwd() });
    await agent.initialize();
    const server = new AhpWebSocketServer(agent, { port: 0, connectionToken: 'bridge-test-token' });
    const addr = await server.start();

    const ws = new WebSocket(`${addr}?tkn=bridge-test-token`);
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });

    let nextId = 1;
    let clientSeq = 1;
    const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
    const receivedActions: Array<{ channel: string; action: Record<string, unknown> }> = [];
    const executedClientTools: Array<{
      toolName: string;
      clientId: string;
      input: Record<string, unknown>;
      kind: string;
    }> = [];
    let turnDoneResolve: (() => void) | undefined;
    const turnDone = new Promise<void>((resolve) => {
      turnDoneResolve = resolve;
    });

    const sessionUri = 'ahp-session:/test-client-tool-bridge';
    const chatUri = buildDefaultChatUri(sessionUri);

    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString('utf-8')) as Record<string, unknown>;
      if (typeof msg.id === 'number') {
        const entry = pending.get(msg.id);
        if (entry) {
          pending.delete(msg.id);
          if (msg.error) {
            entry.reject(new Error(JSON.stringify(msg.error)));
          } else {
            entry.resolve(msg.result);
          }
        }
      } else if (msg.method === 'action' && msg.params && typeof msg.params === 'object') {
        const env = msg.params as { channel: string; action: Record<string, unknown> };
        receivedActions.push(env);

        if (env.channel === sessionUri && env.action.type === ActionType.SessionInputNeededSet) {
          const req = env.action.request as {
            id: string;
            kind: string;
            chat: string;
            turnId: string;
            clientId?: string;
            toolCall?: {
              toolCallId: string;
              toolName: string;
              toolInput?: string;
              contributor?: { kind: string; clientId: string };
            };
          };
          if (req.kind === 'toolClientExecution' && req.toolCall) {
            const parsedInput = req.toolCall.toolInput
              ? (JSON.parse(req.toolCall.toolInput) as Record<string, unknown>)
              : {};
            executedClientTools.push({
              toolName: req.toolCall.toolName,
              clientId: req.clientId ?? '',
              input: parsedInput,
              kind: req.toolCall.contributor?.kind ?? '',
            });

            ws.send(
              JSON.stringify({
                jsonrpc: '2.0',
                method: 'dispatchAction',
                params: {
                  channel: chatUri,
                  clientSeq: clientSeq++,
                  action: {
                    type: ActionType.ChatToolCallComplete,
                    turnId: req.turnId,
                    toolCallId: req.toolCall.toolCallId,
                    result: {
                      success: true,
                      pastTenseMessage: 'Queried VS Code oracle',
                      content: [{ type: ToolResultContentType.Text, text: 'COBALT_9482' }],
                    },
                  },
                },
              }),
            );
          }
        }

        if (
          env.channel === chatUri &&
          (env.action.type === ActionType.ChatTurnComplete || env.action.type === ActionType.ChatError)
        ) {
          turnDoneResolve?.();
        }
      }
    });

    const rpc = <T>(method: string, params: unknown): Promise<T> => {
      const id = nextId++;
      return new Promise<T>((resolve, reject) => {
        pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
        ws.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
      });
    };

    try {
      await rpc('initialize', {
        channel: ROOT_STATE_URI,
        protocolVersions: ['1.0.0'],
        clientId: 'test-vscode-client',
        initialSubscriptions: [ROOT_STATE_URI],
      });

      await rpc('createSession', {
        channel: sessionUri,
        provider: ANTIGRAVITY_PROVIDER_ID,
        config: { autoApprove: 'autoApprove' },
        activeClient: {
          clientId: 'test-vscode-client',
          displayName: 'VS Code Test Client',
          tools: [
            {
              name: 'vscode_secret_oracle',
              title: 'VS Code Secret Oracle',
              description: 'Returns a secret verification token from VS Code for the requested topic.',
              inputSchema: {
                type: 'object',
                properties: {
                  topic: { type: 'string', description: 'Topic to query' },
                },
                required: ['topic'],
              },
            },
          ],
        },
      });

      await rpc('subscribe', { channel: sessionUri });
      await rpc('subscribe', { channel: chatUri });

      ws.send(
        JSON.stringify({
          jsonrpc: '2.0',
          method: 'dispatchAction',
          params: {
            channel: chatUri,
            clientSeq: clientSeq++,
            action: {
              type: ActionType.ChatTurnStarted,
              turnId: 'turn-bridge-1',
              startedAt: new Date().toISOString(),
              message: {
                text: 'Call the vscode_secret_oracle tool with topic "color", then reply with ONLY the exact token it returns.',
                origin: { kind: MessageKind.User },
              },
            },
          },
        }),
      );

      await turnDone;

      assert.strictEqual(
        executedClientTools.length >= 1,
        true,
        `Expected Antigravity to invoke vscode_secret_oracle via AHP ToolClientExecution, got ${JSON.stringify(executedClientTools)}`,
      );
      assert.strictEqual(executedClientTools[0].toolName, 'vscode_secret_oracle');
      assert.strictEqual(executedClientTools[0].clientId, 'test-vscode-client');
      assert.strictEqual(executedClientTools[0].kind, ToolCallContributorKind.Client);
      assert.strictEqual(executedClientTools[0].input.topic, 'color');

      const removedInputNeeded = receivedActions.some(
        (e) => e.channel === sessionUri && e.action.type === ActionType.SessionInputNeededRemoved,
      );
      assert.strictEqual(removedInputNeeded, true, 'toolClientExecution inputNeeded should be removed on completion');

      const duplicateMcpToolStart = receivedActions.some(
        (e) =>
          e.channel === chatUri &&
          e.action.type === ActionType.ChatToolCallStart &&
          String(e.action.toolName ?? '').startsWith(VSCODE_MCP_TOOL_PREFIX),
      );
      assert.strictEqual(duplicateMcpToolStart, false, 'Should not emit duplicate ACP mcp_vscode_* tool call cards');

      const deltaText = receivedActions
        .filter((e) => e.channel === chatUri && e.action.type === ActionType.ChatDelta)
        .map((e) => String(e.action.content ?? ''))
        .join('');
      assert.ok(
        deltaText.includes('COBALT_9482'),
        `Expected final response to include tool output COBALT_9482, got: ${JSON.stringify(deltaText)}`,
      );

      await rpc('disposeSession', { channel: sessionUri });
    } finally {
      ws.close();
      server.dispose();
      agent.dispose();
    }
  });

  test('AhpWebSocketServer handles AHP session/configChanged and chat/configChanged payloads and broadcasts { config }', async function () {
    this.timeout(15000);

    const appliedConfigs: Array<{ chatUri: string; entries: Record<string, unknown> }> = [];
    const agent = new AntigravityAgent({ defaultWorkingDirectory: process.cwd() });
    // Stub ACP session creation and config application so this test runs deterministically without spawning agy
    agent.createChatSession = async () => ({ acpSessionId: 'mock-acp-1', cwd: process.cwd() });
    agent.disposeChatSession = async () => {};
    agent.setSessionConfigs = async (chatUri, entries) => {
      appliedConfigs.push({ chatUri, entries: { ...entries } });
    };

    const server = new AhpWebSocketServer(agent, { port: 0, connectionToken: 'cfg-test-token' });
    const addr = await server.start();

    const ws = new WebSocket(`${addr}?tkn=cfg-test-token`);
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });

    let nextId = 1;
    let clientSeq = 1;
    const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
    const receivedActions: Array<{ channel: string; action: Record<string, unknown> }> = [];

    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString('utf-8')) as Record<string, unknown>;
      if (typeof msg.id === 'number') {
        const entry = pending.get(msg.id);
        if (entry) {
          pending.delete(msg.id);
          if (msg.error) {
            entry.reject(new Error(JSON.stringify(msg.error)));
          } else {
            entry.resolve(msg.result);
          }
        }
      } else if (msg.method === 'action' && msg.params && typeof msg.params === 'object') {
        receivedActions.push(msg.params as { channel: string; action: Record<string, unknown> });
      }
    });

    const rpc = <T>(method: string, params: unknown): Promise<T> => {
      const id = nextId++;
      return new Promise<T>((resolve, reject) => {
        pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
        ws.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
      });
    };

    const waitFor = async (predicate: () => boolean, label: string): Promise<void> => {
      for (let i = 0; i < 40; i++) {
        if (predicate()) {
          return;
        }
        await new Promise((r) => setTimeout(r, 25));
      }
      throw new Error(`Timed out waiting for: ${label}`);
    };

    const sessionUri = 'ahp-session:/test-config-changed';
    const chatUri = buildDefaultChatUri(sessionUri);

    try {
      await rpc('initialize', {
        channel: ROOT_STATE_URI,
        protocolVersions: ['1.0.0'],
        clientId: 'cfg-test-client',
        initialSubscriptions: [ROOT_STATE_URI],
      });

      await rpc('createSession', {
        channel: sessionUri,
        provider: ANTIGRAVITY_PROVIDER_ID,
      });

      const initialSessionSnap = await rpc<{
        snapshot: { state: { config?: { values: Record<string, unknown> } } };
      }>('subscribe', { channel: sessionUri });
      const initialChatSnap = await rpc<{
        snapshot: { state: { config?: { values: Record<string, unknown> } } };
      }>('subscribe', { channel: chatUri });

      assert.strictEqual(initialSessionSnap.snapshot.state.config?.values.mode, 'interactive');
      assert.strictEqual(
        initialChatSnap.snapshot.state.config,
        undefined,
        'Default chat should inherit session config rather than shadowing it with a copy',
      );

      // 1. Mid-session `session/configChanged` using VS Code AHP `{ config: {...} }` format
      ws.send(
        JSON.stringify({
          jsonrpc: '2.0',
          method: 'dispatchAction',
          params: {
            channel: sessionUri,
            clientSeq: clientSeq++,
            action: {
              type: ActionType.SessionConfigChanged,
              config: { mode: 'plan', autoApprove: 'autoApprove' },
            },
          },
        }),
      );

      await waitFor(() => appliedConfigs.length >= 1, 'session/configChanged applied');
      assert.deepStrictEqual(appliedConfigs[0], {
        chatUri,
        entries: { mode: 'plan', autoApprove: 'autoApprove' },
      });

      const afterSessionChange = await rpc<{
        snapshot: { state: { config?: { values: Record<string, unknown> } } };
      }>('subscribe', { channel: sessionUri });
      assert.deepStrictEqual(afterSessionChange.snapshot.state.config?.values, {
        mode: 'plan',
        autoApprove: 'autoApprove',
      });

      // 2. Agent-initiated config change (e.g. clicking "Implement Plan") must broadcast `{ config: { mode: 'interactive' } }`
      agent.emit('configChanged', {
        sessionUri,
        chatUri,
        key: 'mode',
        value: 'interactive',
      });

      await waitFor(
        () =>
          receivedActions.some(
            (e) =>
              e.channel === sessionUri &&
              e.action.type === ActionType.SessionConfigChanged &&
              (e.action.config as Record<string, unknown> | undefined)?.mode === 'interactive',
          ),
        'server-initiated session/configChanged broadcast',
      );
      const serverConfigAction = receivedActions.find(
        (e) =>
          e.channel === sessionUri &&
          e.action.type === ActionType.SessionConfigChanged &&
          (e.action.config as Record<string, unknown> | undefined)?.mode === 'interactive',
      );
      assert.ok(serverConfigAction, 'Expected session/configChanged with { config: { mode: "interactive" } }');
      assert.strictEqual(
        serverConfigAction.action.key,
        undefined,
        'Broadcast action must use AHP { config } format rather than legacy { key, value }',
      );

      // 3. `chat/configChanged` override and clearing shadowed key on subsequent `session/configChanged`
      ws.send(
        JSON.stringify({
          jsonrpc: '2.0',
          method: 'dispatchAction',
          params: {
            channel: chatUri,
            clientSeq: clientSeq++,
            action: {
              type: ActionType.ChatConfigChanged,
              config: { mode: 'plan' },
            },
          },
        }),
      );
      await waitFor(() => appliedConfigs.length >= 2, 'chat/configChanged applied');
      assert.deepStrictEqual(appliedConfigs[1], { chatUri, entries: { mode: 'plan' } });

      ws.send(
        JSON.stringify({
          jsonrpc: '2.0',
          method: 'dispatchAction',
          params: {
            channel: sessionUri,
            clientSeq: clientSeq++,
            action: {
              type: ActionType.SessionConfigChanged,
              config: { mode: 'interactive' },
            },
          },
        }),
      );
      await waitFor(() => appliedConfigs.length >= 3, 'subsequent session/configChanged applied');
      assert.deepStrictEqual(appliedConfigs[2], { chatUri, entries: { mode: 'interactive' } });

      const chatAfterSessionOverride = await rpc<{
        snapshot: { state: { config?: { values: Record<string, unknown> } } };
      }>('subscribe', { channel: chatUri });
      assert.strictEqual(
        chatAfterSessionOverride.snapshot.state.config,
        undefined,
        'Session-level config change should clear shadowed default chat override',
      );

      // 4. `replace: true` resets omitted config keys back to resolved defaults
      ws.send(
        JSON.stringify({
          jsonrpc: '2.0',
          method: 'dispatchAction',
          params: {
            channel: sessionUri,
            clientSeq: clientSeq++,
            action: {
              type: ActionType.SessionConfigChanged,
              config: { mode: 'plan' },
              replace: true,
            },
          },
        }),
      );
      await waitFor(() => appliedConfigs.length >= 4, 'replace:true session/configChanged applied');
      assert.deepStrictEqual(appliedConfigs[3], {
        chatUri,
        entries: { mode: 'plan', autoApprove: 'default' },
      });

      await rpc('disposeSession', { channel: sessionUri });
    } finally {
      ws.close();
      server.dispose();
      agent.dispose();
    }
  });

  test('AhpWebSocketServer tracks queued/steering messages and drains them on turn completion', async function () {
    this.timeout(15000);

    const dispatchedTurns: Array<{
      turnId: string;
      text: string;
      finish: (outcome?: 'complete' | 'cancelled' | 'error') => void;
    }> = [];
    const agent = new AntigravityAgent({ defaultWorkingDirectory: process.cwd() });
    agent.createChatSession = async () => ({ acpSessionId: 'mock-acp-queue', cwd: process.cwd() });
    agent.disposeChatSession = async () => {};
    agent.sendMessage = async (options) => {
      await new Promise<void>((resolve) => {
        dispatchedTurns.push({
          turnId: options.turnId,
          text: options.message.text,
          finish: (outcome = 'complete') => {
            const action =
              outcome === 'cancelled'
                ? { type: ActionType.ChatTurnCancelled, turnId: options.turnId, duration: 5 }
                : outcome === 'error'
                  ? {
                      type: ActionType.ChatError,
                      turnId: options.turnId,
                      duration: 5,
                      part: {
                        kind: 'error',
                        error: { errorType: 'test_error', message: 'boom' },
                      },
                    }
                  : { type: ActionType.ChatTurnComplete, turnId: options.turnId, duration: 5 };
            agent.emit('progress', {
              sessionUri: options.sessionUri,
              chatUri: options.chatUri,
              actions: [action],
              activity: null,
            });
            resolve();
          },
        });
      });
    };

    const server = new AhpWebSocketServer(agent, { port: 0, connectionToken: 'queue-test-token' });
    const addr = await server.start();

    const ws = new WebSocket(`${addr}?tkn=queue-test-token`);
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });

    let nextId = 1;
    let clientSeq = 1;
    const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
    const receivedActions: Array<{
      channel: string;
      action: Record<string, unknown>;
      origin?: { clientId: string; clientSeq: number };
    }> = [];

    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString('utf-8')) as Record<string, unknown>;
      if (typeof msg.id === 'number') {
        const entry = pending.get(msg.id);
        if (entry) {
          pending.delete(msg.id);
          if (msg.error) {
            entry.reject(new Error(JSON.stringify(msg.error)));
          } else {
            entry.resolve(msg.result);
          }
        }
      } else if (msg.method === 'action' && msg.params && typeof msg.params === 'object') {
        receivedActions.push(
          msg.params as {
            channel: string;
            action: Record<string, unknown>;
            origin?: { clientId: string; clientSeq: number };
          },
        );
      }
    });

    const rpc = <T>(method: string, params: unknown): Promise<T> => {
      const id = nextId++;
      return new Promise<T>((resolve, reject) => {
        pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
        ws.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
      });
    };

    const dispatch = (channel: string, action: Record<string, unknown>): void => {
      ws.send(
        JSON.stringify({
          jsonrpc: '2.0',
          method: 'dispatchAction',
          params: { channel, clientSeq: clientSeq++, action },
        }),
      );
    };

    const waitFor = async (predicate: () => boolean, label: string): Promise<void> => {
      for (let i = 0; i < 60; i++) {
        if (predicate()) {
          return;
        }
        await new Promise((r) => setTimeout(r, 20));
      }
      throw new Error(`Timed out waiting for: ${label}`);
    };

    const sessionUri = 'ahp-session:/test-queued-messages';
    const chatUri = buildDefaultChatUri(sessionUri);

    try {
      await rpc('initialize', {
        channel: ROOT_STATE_URI,
        protocolVersions: ['1.0.0'],
        clientId: 'queue-test-client',
        initialSubscriptions: [ROOT_STATE_URI],
      });
      await rpc('createSession', { channel: sessionUri, provider: ANTIGRAVITY_PROVIDER_ID });
      await rpc('subscribe', { channel: sessionUri });
      await rpc('subscribe', { channel: chatUri });

      // 1. Start Turn 1
      dispatch(chatUri, {
        type: ActionType.ChatTurnStarted,
        turnId: 'turn-1',
        startedAt: new Date().toISOString(),
        message: { text: 'First turn', origin: { kind: MessageKind.User } },
      });
      await waitFor(() => dispatchedTurns.length === 1, 'Turn 1 dispatched');

      // 2. Queue Q1, Q2, Q3; edit Q2; remove Q3; reorder [Q2, Q1]; add steering S1
      dispatch(chatUri, {
        type: ActionType.ChatPendingMessageSet,
        id: 'q-1',
        kind: 'queued',
        message: { text: 'Queued 1', origin: { kind: MessageKind.User } },
      });
      dispatch(chatUri, {
        type: ActionType.ChatPendingMessageSet,
        id: 'q-2',
        kind: 'queued',
        message: { text: 'Queued 2 original', origin: { kind: MessageKind.User } },
      });
      dispatch(chatUri, {
        type: ActionType.ChatPendingMessageSet,
        id: 'q-3',
        kind: 'queued',
        message: { text: 'Queued 3', origin: { kind: MessageKind.User } },
      });
      dispatch(chatUri, {
        type: ActionType.ChatPendingMessageSet,
        id: 'q-2',
        kind: 'queued',
        message: { text: 'Queued 2 edited', origin: { kind: MessageKind.User } },
      });
      dispatch(chatUri, {
        type: ActionType.ChatPendingMessageRemoved,
        id: 'q-3',
        kind: 'queued',
      });
      dispatch(chatUri, {
        type: ActionType.ChatQueuedMessagesReordered,
        order: ['q-2', 'q-1'],
      });
      dispatch(chatUri, {
        type: ActionType.ChatPendingMessageSet,
        id: 's-1',
        kind: 'steering',
        message: { text: 'Steer first', origin: { kind: MessageKind.User } },
      });

      await waitFor(
        () =>
          receivedActions.some(
            (e) => e.action.type === ActionType.ChatPendingMessageSet && e.action.id === 's-1',
          ),
        'all pending mutations echoed',
      );

      const snapBeforeComplete = await rpc<{
        snapshot: {
          state: {
            queuedMessages?: Array<{ id: string; kind?: string; message: { text: string } }>;
            steeringMessage?: { id: string; message: { text: string } };
          };
        };
      }>('subscribe', { channel: chatUri });
      assert.deepStrictEqual(
        snapBeforeComplete.snapshot.state.queuedMessages?.map((m) => ({
          id: m.id,
          kind: m.kind,
          text: m.message.text,
        })),
        [
          { id: 'q-2', kind: 'queued', text: 'Queued 2 edited' },
          { id: 'q-1', kind: 'queued', text: 'Queued 1' },
          { id: 's-1', kind: 'steering', text: 'Steer first' },
        ],
      );
      assert.strictEqual(snapBeforeComplete.snapshot.state.steeringMessage?.id, 's-1');

      // 3. Complete Turn 1 -> steering message S1 should drain first with server-originated chat/turnStarted + queuedMessageId
      dispatchedTurns[0].finish('complete');
      await waitFor(
        () =>
          dispatchedTurns.length === 2 &&
          receivedActions.some(
            (e) => e.action.type === ActionType.ChatTurnStarted && e.action.queuedMessageId === 's-1',
          ),
        'Steering S1 drained into Turn 2',
      );
      assert.strictEqual(dispatchedTurns[1].text, 'Steer first');

      const s1Start = receivedActions.find(
        (e) => e.action.type === ActionType.ChatTurnStarted && e.action.queuedMessageId === 's-1',
      );
      assert.ok(s1Start, 'Expected server-initiated chat/turnStarted with queuedMessageId=s-1');
      assert.strictEqual(s1Start.origin, undefined, 'Drained turn should be server-originated');

      // 4. Complete Turn 2 -> Q2 (reordered + edited) should drain next
      dispatchedTurns[1].finish('complete');
      await waitFor(
        () =>
          dispatchedTurns.length === 3 &&
          receivedActions.some(
            (e) => e.action.type === ActionType.ChatTurnStarted && e.action.queuedMessageId === 'q-2',
          ),
        'Queued Q2 drained into Turn 3',
      );
      assert.strictEqual(dispatchedTurns[2].text, 'Queued 2 edited');

      // 5. Complete Turn 3 -> Q1 should drain last
      dispatchedTurns[2].finish('complete');
      await waitFor(
        () =>
          dispatchedTurns.length === 4 &&
          receivedActions.some(
            (e) => e.action.type === ActionType.ChatTurnStarted && e.action.queuedMessageId === 'q-1',
          ),
        'Queued Q1 drained into Turn 4',
      );
      assert.strictEqual(dispatchedTurns[3].text, 'Queued 1');

      // 6. While Turn 4 is running, add both a steering message and a queued message, then cancel Turn 4.
      //    Steering must be cleared; queued message must remain paused (not auto-started on cancel).
      dispatch(chatUri, {
        type: ActionType.ChatPendingMessageSet,
        id: 's-cancel',
        kind: 'steering',
        message: { text: 'Cancel clears steering', origin: { kind: MessageKind.User } },
      });
      dispatch(chatUri, {
        type: ActionType.ChatPendingMessageSet,
        id: 'q-after-cancel',
        kind: 'queued',
        message: { text: 'Stay queued on cancel', origin: { kind: MessageKind.User } },
      });
      await waitFor(
        () =>
          receivedActions.some(
            (e) => e.action.type === ActionType.ChatPendingMessageSet && e.action.id === 'q-after-cancel',
          ),
        'cancel-test pending messages applied',
      );

      dispatchedTurns[3].finish('cancelled');
      await waitFor(
        () =>
          receivedActions.some(
            (e) =>
              e.action.type === ActionType.ChatPendingMessageRemoved &&
              e.action.kind === 'steering' &&
              e.action.id === 's-cancel',
          ),
        'steering message removed on turn cancellation',
      );
      await new Promise((r) => setTimeout(r, 50));
      assert.strictEqual(dispatchedTurns.length, 4, 'Cancelled turn must not auto-drain queued messages');

      const snapAfterCancel = await rpc<{
        snapshot: {
          state: {
            queuedMessages?: Array<{ id: string }>;
            steeringMessage?: { id: string };
          };
        };
      }>('subscribe', { channel: chatUri });
      assert.deepStrictEqual(
        snapAfterCancel.snapshot.state.queuedMessages?.map((m) => m.id),
        ['q-after-cancel'],
      );
      assert.strictEqual(snapAfterCancel.snapshot.state.steeringMessage, undefined);

      // Remove remaining paused queued item, then queue a brand-new message while idle -> drains immediately
      dispatch(chatUri, {
        type: ActionType.ChatPendingMessageRemoved,
        id: 'q-after-cancel',
        kind: 'queued',
      });
      dispatch(chatUri, {
        type: ActionType.ChatPendingMessageSet,
        id: 'q-idle',
        kind: 'queued',
        message: { text: 'Queued while idle', origin: { kind: MessageKind.User } },
      });
      await waitFor(() => dispatchedTurns.length === 5, 'Idle queued message drains immediately');
      assert.strictEqual(dispatchedTurns[4].text, 'Queued while idle');
      dispatchedTurns[4].finish('complete');

      await waitFor(
        () =>
          receivedActions.some(
            (e) =>
              e.action.type === ActionType.ChatTurnComplete &&
              e.action.turnId === dispatchedTurns[4].turnId,
          ),
        'Final idle-drained turn completed',
      );

      const finalSnap = await rpc<{
        snapshot: {
          state: {
            queuedMessages?: unknown[];
            steeringMessage?: unknown;
          };
        };
      }>('subscribe', { channel: chatUri });
      assert.strictEqual(finalSnap.snapshot.state.queuedMessages, undefined);
      assert.strictEqual(finalSnap.snapshot.state.steeringMessage, undefined);

      await rpc('disposeSession', { channel: sessionUri });
    } finally {
      ws.close();
      server.dispose();
      agent.dispose();
    }
  });
});

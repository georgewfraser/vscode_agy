import * as assert from 'assert';
import * as vscode from 'vscode';
import { WebSocket } from 'ws';
import type { AntigravityExtensionStatus } from '../extension';
import { AntigravityAgent } from '../antigravity/antigravityAgent';
import { AhpWebSocketServer } from '../server/ahpServer';
import {
  createTurnMapState,
  finalizeTurnMapState,
  mapAcpPermissionRequest,
  mapAcpSessionUpdate,
} from '../antigravity/eventMapper';
import {
  ANTIGRAVITY_PROVIDER_ID,
  ActionType,
  MessageKind,
  ROOT_STATE_URI,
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
      assert.deepStrictEqual(resolvedCfg.schema.properties.autoApprove?.enum, ['default', 'assisted', 'autoApprove']);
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
});

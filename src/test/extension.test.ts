import * as assert from 'node:assert';
import { PassThrough } from 'node:stream';
import * as vscode from 'vscode';
import { AntigravityAcpClient, type AcpTransport } from '../acpClient';
import {
  CHAT_SESSION_TYPE,
  buildLanguageModelCatalog,
  resolveAcpModeIdForTurn,
  resolveConcreteModelId,
  resolveDefaultChatMode,
  resolveDefaultPermissionPreset,
} from '../antigravityChat';
import type { AntigravityExtensionApi } from '../extension';

function createMockTransport(): {
  transport: AcpTransport;
  sentLines: string[];
  pushFromServer: (msg: Record<string, unknown>) => void;
} {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const sentLines: string[] = [];
  let buf = '';
  stdin.setEncoding('utf-8');
  stdin.on('data', (chunk: string) => {
    buf += chunk;
    const parts = buf.split('\n');
    buf = parts.pop() ?? '';
    for (const line of parts) {
      if (line.trim()) {
        sentLines.push(line.trim());
      }
    }
  });
  return {
    transport: {
      stdin,
      stdout,
      kill: () => true,
      onExit: () => {},
    },
    sentLines,
    pushFromServer: (msg) => {
      stdout.write(JSON.stringify(msg) + '\n');
    },
  };
}

suite('Antigravity Chat Extension', () => {
  test('AntigravityAcpClient handles JSON-RPC requests, notifications, and server requests', async () => {
    const { transport, sentLines, pushFromServer } = createMockTransport();
    const client = new AntigravityAcpClient(transport);
    try {
      const receivedUpdates: unknown[] = [];
      client.onNotification('session/update', (p) => receivedUpdates.push(p));
      client.onRequest('session/request_permission', async () => ({
        result: { outcome: { outcome: 'selected', optionId: 'allow_once' } },
      }));

      const initPromise = client.request<{ protocolVersion: number }>('initialize', { protocolVersion: 1 });
      await new Promise((r) => setTimeout(r, 10));
      const req = JSON.parse(sentLines[0]);
      assert.strictEqual(req.method, 'initialize');
      pushFromServer({ jsonrpc: '2.0', id: req.id, result: { protocolVersion: 1 } });
      assert.strictEqual((await initPromise).protocolVersion, 1);

      pushFromServer({
        jsonrpc: '2.0',
        method: 'session/update',
        params: { sessionId: 's1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hi' } } },
      });
      await new Promise((r) => setTimeout(r, 10));
      assert.strictEqual(receivedUpdates.length, 1);

      pushFromServer({ jsonrpc: '2.0', id: 99, method: 'session/request_permission', params: {} });
      await new Promise((r) => setTimeout(r, 10));
      const permResp = JSON.parse(sentLines[sentLines.length - 1]);
      assert.strictEqual(permResp.id, 99);
      assert.deepStrictEqual(permResp.result, { outcome: { outcome: 'selected', optionId: 'allow_once' } });
    } finally {
      client.dispose();
    }
  });

  test('buildLanguageModelCatalog groups model families with effort configurationSchema', () => {
    const catalog = buildLanguageModelCatalog(
      [
        { modelId: 'gemini-4-neon-low', name: 'Gemini 4 Neon (Low)' },
        { modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
        { modelId: 'gemini-4-carbon-medium', name: 'Gemini 4 Carbon (Medium)' },
      ],
      'gemini-4-neon-high',
    );

    assert.strictEqual(catalog.length, 2);
    const neon = catalog.find((m) => m.id === 'gemini-4-neon');
    assert.ok(neon);
    assert.strictEqual(neon.name, 'Gemini 4 Neon');
    assert.strictEqual(neon.targetChatSessionType, CHAT_SESSION_TYPE);
    assert.strictEqual(neon.isDefault, true);
    assert.deepStrictEqual(neon.configurationSchema?.properties?.thinkingLevel?.enum, ['low', 'high']);
    assert.strictEqual(neon.configurationSchema?.properties?.thinkingLevel?.default, 'high');

    const resolved = resolveConcreteModelId('gemini-4-neon', 'low', catalog, 'gemini-4-neon-high');
    assert.deepStrictEqual(resolved, {
      baseModel: 'gemini-4-neon',
      effort: 'low',
      targetModelId: 'gemini-4-neon-low',
    });
  });

  test('resolves permission presets and ACP modes from agy defaults and overrides', () => {
    const allModes = [
      { id: 'default', name: 'Default' },
      { id: 'accept-edits', name: 'Accept edits' },
      { id: 'auto', name: 'Auto' },
      { id: 'plan', name: 'Plan' },
    ];
    const noAutoModes = allModes.filter((m) => m.id !== 'auto');

    // Inherit from agy settings when VS Code settings are unset
    assert.strictEqual(resolveDefaultPermissionPreset({}, {}, allModes), 'auto');
    assert.strictEqual(resolveDefaultPermissionPreset({}, {}, noAutoModes), 'request-review');
    assert.strictEqual(resolveDefaultPermissionPreset({}, { agentMode: '' }, allModes), 'request-review');
    assert.strictEqual(resolveDefaultPermissionPreset({}, { agentMode: 'default' }, allModes), 'request-review');
    assert.strictEqual(resolveDefaultPermissionPreset({}, { agentMode: 'auto' }, allModes), 'auto');
    assert.strictEqual(resolveDefaultPermissionPreset({}, { toolPermission: 'always-proceed' }, allModes), 'turbo');
    assert.strictEqual(resolveDefaultPermissionPreset({}, { toolPermission: 'strict', agentMode: 'auto' }, allModes), 'request-review');
    assert.strictEqual(resolveDefaultChatMode({}, { agentMode: 'plan' }), 'plan');
    assert.strictEqual(resolveDefaultChatMode({}, {}), 'interactive');

    // Explicit VS Code overrides take precedence
    assert.strictEqual(resolveDefaultPermissionPreset({ defaultPermissions: 'request-review' }, { toolPermission: 'always-proceed' }, allModes), 'request-review');
    assert.strictEqual(resolveDefaultPermissionPreset({ dangerouslySkipPermissions: true }, { toolPermission: 'strict' }, allModes), 'turbo');

    // ACP mode mapping per preset
    assert.strictEqual(resolveAcpModeIdForTurn('interactive', 'request-review', allModes), 'default');
    assert.strictEqual(resolveAcpModeIdForTurn('interactive', 'auto', allModes), 'auto');
    assert.strictEqual(resolveAcpModeIdForTurn('interactive', 'auto', noAutoModes), 'default');
    assert.strictEqual(resolveAcpModeIdForTurn('interactive', 'turbo', allModes), 'accept-edits');
    assert.strictEqual(resolveAcpModeIdForTurn('plan', 'auto', allModes), 'plan');
    assert.strictEqual(resolveAcpModeIdForTurn('plan', 'turbo', allModes), 'plan');
  });

  test('activates in VS Code Insiders and registers Antigravity chat session & commands', async function () {
    this.timeout(30000);

    const ext = vscode.extensions.getExtension<AntigravityExtensionApi>('local.vscode-antigravity-agent');
    assert.ok(ext, 'Extension local.vscode-antigravity-agent should be loaded');

    const api = await ext.activate();
    assert.ok(api?.backend, 'activate() should expose backend');
    assert.ok(api?.controller, 'activate() should expose ChatSessionItemController');
    assert.strictEqual(api.controller.id, CHAT_SESSION_TYPE);

    const commands = await vscode.commands.getCommands(true);
    assert.ok(commands.includes('antigravity-agent.showLogs'), 'showLogs command should be registered');
    assert.ok(commands.includes('antigravity-agent.restart'), 'restart command should be registered');
    const chatSessionCmd = commands.find((c) => c.includes('antigravity') && c.includes('Session'));
    assert.ok(chatSessionCmd, `Expected a VS Code Chat session command for antigravity (found commands: ${commands.filter((c) => c.includes('antigravity')).join(', ')})`);

    const models = await api.backend.ensureCatalog();
    assert.ok(models.length > 0, 'Should expose at least one Antigravity model');
    assert.ok(models.every((m) => m.targetChatSessionType === CHAT_SESSION_TYPE));

    assert.ok(api.controller.getChatSessionInputState, 'Should register getChatSessionInputState');
    const cts = new vscode.CancellationTokenSource();
    try {
      const inputState = await api.controller.getChatSessionInputState(undefined, { previousInputState: undefined }, cts.token);
      const modeGroup = inputState.groups.find((g) => g.id === 'mode');
      const permGroup = inputState.groups.find((g) => g.id === 'permissions');
      assert.ok(modeGroup?.selected, 'Mode picker should have a selected default');
      assert.ok(permGroup?.selected, 'Permissions picker should have a selected default');
      assert.deepStrictEqual(
        permGroup.items.map((i) => ({ id: i.id, name: i.name })),
        [
          { id: 'request-review', name: 'Request review' },
          { id: 'auto', name: 'Auto' },
          { id: 'turbo', name: 'Turbo' },
        ],
      );
      assert.strictEqual(permGroup.kind, undefined, 'Permissions picker must render as standalone picker');
    } finally {
      cts.dispose();
    }
  });

  test('drives a real VS Code Editor Chat session end-to-end via antigravity-agent.newSession', async function () {
    this.timeout(45000);

    const ext = vscode.extensions.getExtension<AntigravityExtensionApi>('local.vscode-antigravity-agent');
    assert.ok(ext);
    const api = await ext.activate();

    // Verify VS Code's language model registry exposes Antigravity models
    const lmModels = await vscode.lm.selectChatModels({ vendor: CHAT_SESSION_TYPE });
    assert.ok(lmModels.length > 0, 'vscode.lm.selectChatModels should return Antigravity models');

    // Verify saved session refresh works cleanly
    const refreshCts = new vscode.CancellationTokenSource();
    try {
      await api.controller.refreshHandler(refreshCts.token);
    } finally {
      refreshCts.dispose();
    }

    const beforeIds = new Set<string>();
    api.controller.items.forEach((item) => beforeIds.add(item.resource.toString()));

    const turnDone = new Promise<{ sessionId: string; text: string; error?: string }>((resolve, reject) => {
      const timer = setTimeout(() => {
        sub.dispose();
        reject(new Error('Timed out waiting for Antigravity Editor Chat turn to complete'));
      }, 35000);
      const sub = api.onDidCompleteTurn((evt) => {
        clearTimeout(timer);
        sub.dispose();
        resolve(evt);
      });
    });

    // Open a real Antigravity session in VS Code Editor Chat (same command as Command Palette),
    // then submit a prompt through the active Chat widget so VS Code uses its selected Antigravity model.
    await vscode.commands.executeCommand('antigravity-agent.newSession');
    await new Promise((r) => setTimeout(r, 800));
    await vscode.commands.executeCommand('workbench.action.chat.submit', {
      inputValue: 'Reply with only the single word: PONG',
    });

    const completed = await turnDone;
    assert.strictEqual(completed.error, undefined, `Turn failed: ${completed.error}`);
    assert.ok(/pong/i.test(completed.text), `Expected PONG from Editor Chat turn, got: ${JSON.stringify(completed.text)}`);

    let createdItem: vscode.ChatSessionItem | undefined;
    api.controller.items.forEach((item) => {
      if (!beforeIds.has(item.resource.toString())) {
        createdItem = item;
      }
    });
    assert.ok(createdItem, 'Expected antigravity-agent.newSession to keep the new ChatSessionItem in controller.items');
    assert.strictEqual(createdItem.status, vscode.ChatSessionStatus.Completed);
  });

  test('streams a live turn from agy acp into ChatResponseStream', async function () {
    this.timeout(45000);

    const ext = vscode.extensions.getExtension<AntigravityExtensionApi>('local.vscode-antigravity-agent');
    assert.ok(ext);
    const api = await ext.activate();

    const sessionId = await api.backend.createSession();
    assert.ok(sessionId, 'Should create an ACP session');

    const markdownChunks: string[] = [];
    const fakeStream = {
      markdown: (value: string | vscode.MarkdownString) => {
        markdownChunks.push(typeof value === 'string' ? value : value.value);
      },
      thinkingProgress: () => {},
      push: () => {},
      progress: () => {},
      questionCarousel: async () => undefined,
    } as unknown as vscode.ChatResponseStream;

    const fakeRequest = {
      prompt: 'Reply with only the single word: PONG',
      command: undefined,
      references: [],
      toolReferences: [],
      model: { id: api.backend.models[0]?.id ?? 'antigravity-default' },
      modelConfiguration: undefined,
    } as unknown as vscode.ChatRequest;

    const cts = new vscode.CancellationTokenSource();
    try {
      await api.backend.sendTurn({
        sessionId,
        request: fakeRequest,
        mode: 'interactive',
        permissions: 'turbo',
        stream: fakeStream,
        token: cts.token,
      });
    } finally {
      cts.dispose();
    }

    const fullText = markdownChunks.join('').trim();
    assert.ok(/pong/i.test(fullText), `Expected PONG response from agy acp, got: ${JSON.stringify(fullText)}`);
  });
});

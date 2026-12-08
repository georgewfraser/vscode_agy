import * as assert from 'node:assert';
import { spawn } from 'node:child_process';
import * as http from 'node:http';
import { PassThrough } from 'node:stream';
import * as vscode from 'vscode';
import { AntigravityAcpClient, type AcpTransport } from '../acpClient';
import {
  CHAT_SESSION_TYPE,
  TurnYieldController,
  buildLanguageModelCatalog,
  resolveAcpModeIdForTurn,
  resolveConcreteModelId,
  resolveDefaultChatMode,
  resolveDefaultPermissionPreset,
} from '../antigravityChat';
import type { AntigravityExtensionApi } from '../extension';
import {
  VsCodeBrowserBridge,
  getSharedBrowserPagesPromptContext,
  isBridgedVsCodeToolName,
  languageModelToolResultToMcpResult,
  listIntegratedBrowserMcpTools,
  sanitizeSchemaNode,
} from '../vscodeBrowserBridge';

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

  test('TurnYieldController waits for in-flight tool calls before cancelling for steering', () => {
    // 1. Immediate cancel when idle (no in-flight tool calls)
    let yieldRequested = false;
    let cancels = 0;
    const idleCtrl = new TurnYieldController(() => yieldRequested, () => { cancels += 1; });
    assert.strictEqual(idleCtrl.check(), false);
    yieldRequested = true;
    assert.strictEqual(idleCtrl.check(), true);
    assert.strictEqual(cancels, 1);
    // Idempotent once cancelled
    assert.strictEqual(idleCtrl.check(), true);
    assert.strictEqual(cancels, 1);

    // 2. Waits until all parallel in-flight tool calls finish, then cancels immediately
    let toolYield = false;
    let toolCancels = 0;
    const toolCtrl = new TurnYieldController(() => toolYield, () => { toolCancels += 1; });
    toolCtrl.onToolCallStatus('t1', 'in_progress');
    toolCtrl.onToolCallStatus('t2', 'pending');
    toolYield = true;
    assert.strictEqual(toolCtrl.check(), false);
    assert.strictEqual(toolCancels, 0);

    toolCtrl.onToolCallStatus('t1', 'completed');
    assert.strictEqual(toolCancels, 0, 'Should still wait for t2');
    toolCtrl.onToolCallStatus('t2', 'failed');
    assert.strictEqual(toolCancels, 1, 'Should cancel immediately once last tool finishes');
    assert.strictEqual(toolCtrl.cancelSent, true);

    // 3. Does not cancel if steering was retracted before tool finished
    let retractedYield = true;
    let retractedCancels = 0;
    const retractedCtrl = new TurnYieldController(() => retractedYield, () => { retractedCancels += 1; });
    retractedCtrl.onToolCallStatus('t3', 'in_progress');
    assert.strictEqual(retractedCtrl.check(), false);
    retractedYield = false;
    retractedCtrl.onToolCallStatus('t3', 'completed');
    assert.strictEqual(retractedCancels, 0);
    assert.strictEqual(retractedCtrl.cancelSent, false);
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

  test('drives a real VS Code Editor Chat session end-to-end via openNewSessionEditor.antigravity', async function () {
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
    await vscode.commands.executeCommand('workbench.action.chat.openNewSessionEditor.antigravity');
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
    assert.ok(createdItem, 'Expected openNewSessionEditor.antigravity to keep the new ChatSessionItem in controller.items');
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

  test('VsCodeBrowserBridge and mcpBridge.js serve tools/list and tools/call over MCP stdio', async function () {
    this.timeout(15000);

    // Schema sanitization + result conversion checks
    const sanitized = sanitizeSchemaNode(
      {
        anyOf: [{ type: 'null' }, { type: 'string' }],
        description: 'Optional URL',
      },
      false,
    );
    assert.deepStrictEqual(sanitized, { type: 'string', description: 'Optional URL' });
    assert.strictEqual(isBridgedVsCodeToolName('mcp_vscode_open_browser_page'), true);
    assert.strictEqual(isBridgedVsCodeToolName('read_file'), false);

    const imgBytes = new Uint8Array([1, 2, 3, 4]);
    const mcpResult = languageModelToolResultToMcpResult(
      new vscode.LanguageModelToolResult([
        new vscode.LanguageModelTextPart('hello'),
        vscode.LanguageModelDataPart.image(imgBytes, 'image/png'),
      ]),
    );
    assert.deepStrictEqual(mcpResult, {
      content: [
        { type: 'text', text: 'hello' },
        { type: 'image', data: Buffer.from(imgBytes).toString('base64'), mimeType: 'image/png' },
      ],
    });

    const receivedCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
    const bridge = new VsCodeBrowserBridge(
      () => {},
      () => [
        {
          name: 'open_browser_page',
          description: 'Open page in VS Code Integrated Browser',
          inputSchema: { type: 'object', properties: { url: { type: 'string' } } },
        },
      ],
      async (name, args) => {
        receivedCalls.push({ name, args });
        return { content: [{ type: 'text', text: `Opened ${String(args.url ?? '')}` }] };
      },
    );

    await bridge.start();
    const spec = bridge.createMcpServerSpec('test-session-key');
    assert.ok(spec, 'Should create MCP server spec after start()');

    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const entry of spec.env) {
      env[entry.name] = entry.value;
    }

    const child = spawn(spec.command, spec.args, { env, stdio: ['pipe', 'pipe', 'pipe'] });
    try {
      const responses = new Map<number, Record<string, unknown>>();
      const waiters = new Map<number, (msg: Record<string, unknown>) => void>();
      let buf = '';
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => {
        buf += chunk;
        const lines = buf.split('\n');
        buf = lines.pop() ?? '';
        for (const line of lines) {
          if (!line.trim()) {
            continue;
          }
          const msg = JSON.parse(line) as Record<string, unknown>;
          if (typeof msg.id === 'number') {
            const waiter = waiters.get(msg.id);
            if (waiter) {
              waiters.delete(msg.id);
              waiter(msg);
            } else {
              responses.set(msg.id, msg);
            }
          }
        }
      });

      const rpc = (id: number, method: string, params?: Record<string, unknown>) =>
        new Promise<Record<string, unknown>>((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error(`Timed out waiting for MCP ${method}`)), 5000);
          waiters.set(id, (msg) => {
            clearTimeout(timer);
            resolve(msg);
          });
          child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
        });

      const init = await rpc(1, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } });
      assert.ok((init.result as Record<string, unknown>)?.capabilities);

      const listed = await rpc(2, 'tools/list', {});
      const tools = ((listed.result as Record<string, unknown>)?.tools ?? []) as Array<{ name: string }>;
      assert.deepStrictEqual(tools.map((t) => t.name), ['open_browser_page']);

      const called = await rpc(3, 'tools/call', { name: 'open_browser_page', arguments: { url: 'http://127.0.0.1:9999/' } });
      assert.deepStrictEqual(receivedCalls, [{ name: 'open_browser_page', args: { url: 'http://127.0.0.1:9999/' } }]);
      const content = ((called.result as Record<string, unknown>)?.content ?? []) as Array<{ type: string; text: string }>;
      assert.strictEqual(content[0]?.text, 'Opened http://127.0.0.1:9999/');
    } finally {
      child.kill();
      bridge.dispose();
    }
  });

  test('opens a page in VS Code Integrated Browser from agy acp and exposes shared page context', async function () {
    this.timeout(60000);

    const ext = vscode.extensions.getExtension<AntigravityExtensionApi>('local.vscode-antigravity-agent');
    assert.ok(ext);
    const api = await ext.activate();

    // Verify VS Code Insiders exposes the Integrated Browser tools via vscode.lm.tools
    const browserTools = listIntegratedBrowserMcpTools();
    const toolNames = new Set(browserTools.map((t) => t.name));
    assert.ok(toolNames.has('open_browser_page'), `Expected open_browser_page in vscode.lm.tools (found: ${[...toolNames].join(', ')})`);
    assert.ok(toolNames.has('list_browser_pages'), `Expected list_browser_pages in vscode.lm.tools (found: ${[...toolNames].join(', ')})`);

    // Serve a deterministic local test page
    const testServer = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><html><head><title>Antigravity Browser Test</title></head><body><h1>INTEGRATED_BROWSER_OK_42</h1></body></html>');
    });
    await new Promise<void>((resolve) => testServer.listen(0, '127.0.0.1', resolve));
    const addr = testServer.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    const testUrl = `http://127.0.0.1:${port}/`;

    const cts = new vscode.CancellationTokenSource();
    try {
      const sessionId = await api.backend.createSession();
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
        prompt: `Use the mcp_vscode_open_browser_page tool to open ${testUrl} in VS Code's built-in Integrated Browser, then reply with ONLY the heading text from the page.`,
        command: undefined,
        references: [],
        toolReferences: [],
        model: { id: api.backend.models[0]?.id ?? 'antigravity-default' },
        modelConfiguration: undefined,
      } as unknown as vscode.ChatRequest;

      await api.backend.sendTurn({
        sessionId,
        request: fakeRequest,
        mode: 'interactive',
        permissions: 'turbo',
        stream: fakeStream,
        token: cts.token,
      });

      const fullText = markdownChunks.join('').trim();
      assert.ok(
        /INTEGRATED_BROWSER_OK_42/.test(fullText),
        `Expected agy to read heading from VS Code Integrated Browser, got: ${JSON.stringify(fullText)}`,
      );

      // Verify Share with Agent / list_browser_pages context now includes the shared page
      const sharedContext = await getSharedBrowserPagesPromptContext(cts.token);
      assert.ok(
        sharedContext && sharedContext.includes('Antigravity Browser Test'),
        `Expected shared browser page context to include opened page, got: ${JSON.stringify(sharedContext)}`,
      );
    } finally {
      cts.dispose();
      testServer.close();
    }
  });
});

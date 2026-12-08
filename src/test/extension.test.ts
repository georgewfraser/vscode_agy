import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import WebSocket from 'ws';
import type { AntigravityExtensionApi } from '../extension';

function encodeBase64Url(str: string): string {
  return Buffer.from(str, 'utf8')
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

function toAgentHostFileUri(fsPath: string, authority: string): vscode.Uri {
  const meta = encodeBase64Url(JSON.stringify({ scheme: 'file' }));
  return vscode.Uri.from({
    scheme: 'vscode-agent-host',
    authority,
    path: fsPath.startsWith('/') ? fsPath : `/${fsPath}`,
    query: `_ah=${meta}`,
  });
}

class SimpleAhpClient {
  private _nextId = 1;
  private readonly _pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  readonly notifications: Array<{ method: string; params: Record<string, unknown> }> = [];
  private readonly _listeners: Array<(method: string, params: Record<string, unknown>) => void> = [];

  constructor(private readonly _ws: WebSocket) {
    this._ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString()) as Record<string, unknown>;
      if (typeof msg.id === 'number' && !msg.method) {
        const pending = this._pending.get(msg.id);
        if (!pending) {
          return;
        }
        this._pending.delete(msg.id);
        if (msg.error) {
          pending.reject(new Error(JSON.stringify(msg.error)));
        } else {
          pending.resolve(msg.result);
        }
      } else if (typeof msg.method === 'string') {
        const params = (msg.params ?? {}) as Record<string, unknown>;
        this.notifications.push({ method: msg.method, params });
        for (const fn of this._listeners) {
          fn(msg.method, params);
        }
      }
    });
  }

  static async connect(address: string, token?: string): Promise<SimpleAhpClient> {
    const url = token ? `ws://${address}?tkn=${encodeURIComponent(token)}` : `ws://${address}`;
    const ws = new WebSocket(url);
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });
    return new SimpleAhpClient(ws);
  }

  onNotification(fn: (method: string, params: Record<string, unknown>) => void): void {
    this._listeners.push(fn);
  }

  request<T = Record<string, unknown>>(method: string, params?: unknown): Promise<T> {
    const id = this._nextId++;
    return new Promise<T>((resolve, reject) => {
      this._pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      this._ws.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
    });
  }

  close(): void {
    this._ws.close();
  }
}

async function waitFor<T>(
  check: () => Promise<T | undefined> | T | undefined,
  timeoutMs = 15_000,
  intervalMs = 200,
): Promise<T | undefined> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await check();
    if (value !== undefined) {
      return value;
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return undefined;
}

suite('Antigravity Agents Window (Option B)', function () {
  this.timeout(90_000);

  let api: AntigravityExtensionApi;

  suiteSetup(async () => {
    const ext = vscode.extensions.getExtension<AntigravityExtensionApi>('local.vscode-antigravity-agent');
    assert.ok(ext, 'Extension local.vscode-antigravity-agent should be loaded in Agents Window');
    api = await ext.activate();
    const status = await api.waitForReady();
    assert.equal(status.running, true, 'Antigravity Agent Host server should be running');
    assert.ok(status.address, 'Expected server address');
    assert.ok(status.authority, 'Expected server authority');
  });

  test('activates in Agents Window and exposes Antigravity models & worktree/mode/approval config over AHP 1.1.0', async () => {
    const status = api.getStatus();
    const client = await SimpleAhpClient.connect(status.address!, status.connectionToken);
    try {
      const init = await client.request<{ protocolVersion: string }>('initialize', {
        protocolVersions: ['1.1.0', '1.0.0', '0.10.0', '0.9.0'],
        clientId: 'stage1-test-client',
      });
      assert.equal(init.protocolVersion, '1.1.0');

      const agents = await waitFor(async () => {
        const snap = await client.request<{ snapshot?: { state?: { agents?: Array<Record<string, unknown>> } } }>(
          'subscribe',
          { channel: 'ahp-root:/' },
        );
        const list = snap?.snapshot?.state?.agents ?? [];
        const agy = list.find((a) => a.provider === 'antigravity');
        const models = (agy?.models as Array<Record<string, unknown>> | undefined) ?? [];
        if (models.length > 0 && models.some((m) => m.id !== 'antigravity-default')) {
          return { agy, models };
        }
        return undefined;
      }, 20_000, 500);

      assert.ok(agents, 'Expected discovered Antigravity models on ahp-root:/');
      assert.equal(agents.agy?.displayName, 'Antigravity');
      assert.ok(agents.models.length >= 1);

      const cfg = await client.request<{
        schema?: { properties?: Record<string, unknown> };
        values?: Record<string, unknown>;
      }>('resolveSessionConfig', {
        provider: 'antigravity',
        workingDirectory: vscode.Uri.file(process.cwd()).toString(),
      });
      const propKeys = Object.keys(cfg?.schema?.properties ?? {});
      assert.ok(propKeys.includes('mode'), `Expected mode in config schema: ${propKeys.join(', ')}`);
      assert.ok(propKeys.includes('autoApprove'), `Expected autoApprove in config schema: ${propKeys.join(', ')}`);
      assert.ok(propKeys.includes('isolation'), `Expected isolation in config schema: ${propKeys.join(', ')}`);
    } finally {
      client.close();
    }
  });

  test('streams a live agy acp turn through VS Code AgentService over AHP', async () => {
    const status = api.getStatus();
    const client = await SimpleAhpClient.connect(status.address!, status.connectionToken);
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-stage1-turn-'));
    try {
      await client.request('initialize', {
        protocolVersions: ['1.1.0', '1.0.0', '0.10.0', '0.9.0'],
        clientId: 'stage1-turn-client',
      });

      const sessionUri = `ahp-session:/stage1-${Date.now()}`;
      await client.request('createSession', {
        channel: sessionUri,
        provider: 'antigravity',
        workingDirectories: [vscode.Uri.file(tmpDir).toString()],
        config: { mode: 'interactive', autoApprove: 'autoApprove', isolation: 'folder' },
      });

      const sessionSnap = await client.request<{
        snapshot?: { state?: { defaultChat?: string; chats?: Array<{ resource?: string }> } };
      }>('subscribe', { channel: sessionUri });
      const chatUri =
        sessionSnap?.snapshot?.state?.defaultChat ??
        sessionSnap?.snapshot?.state?.chats?.[0]?.resource;
      assert.ok(chatUri, `Expected chat URI for session ${sessionUri}, got ${JSON.stringify(sessionSnap)}`);

      await client.request('subscribe', { channel: chatUri });

      let streamedText = '';
      let turnDone = false;
      let turnError: string | undefined;

      client.onNotification((method, params) => {
        if (method !== 'action') {
          return;
        }
        const action = params.action as Record<string, unknown> | undefined;
        if (!action) {
          return;
        }
        if (action.type === 'chat/delta' && typeof action.content === 'string') {
          streamedText += action.content;
        } else if (action.type === 'chat/turnComplete') {
          turnDone = true;
        } else if (action.type === 'chat/error') {
          turnError = JSON.stringify(action.part ?? action);
          turnDone = true;
        }
      });

      const turnId = `turn-${Date.now()}`;
      await client.request('dispatchAction', {
        channel: chatUri,
        clientSeq: 1,
        action: {
          type: 'chat/turnStarted',
          turnId,
          startedAt: new Date().toISOString(),
          message: {
            origin: { kind: 'user' },
            text: 'Reply with only the single word: PONG',
          },
        },
      });

      const finished = await waitFor(() => (turnDone ? true : undefined), 45_000, 250);
      assert.ok(finished, 'Timed out waiting for chat/turnComplete');
      assert.equal(turnError, undefined, `Turn errored: ${turnError}`);
      assert.match(streamedText, /PONG/i, `Expected PONG in streamed response, got: ${JSON.stringify(streamedText)}`);
    } finally {
      client.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('provides full semantic TypeScript IntelliSense on vscode-agent-host:// files in Agents Window without conflicting with built-in TypeScript (Stage 2)', async () => {
    const status = api.getStatus();
    assert.equal(api.tsBridge.isRunning, true, 'Expected companion TypeScript LSP bridge to be running');

    // Regression check: built-in vscode.typescript-language-features MUST activate cleanly
    // without failing on `_typescript.configurePlugin` command collision.
    const builtinTs = vscode.extensions.getExtension('vscode.typescript-language-features');
    assert.ok(builtinTs, 'Expected built-in vscode.typescript-language-features extension');
    await builtinTs.activate();
    assert.equal(builtinTs.isActive, true, 'Built-in vscode.typescript-language-features should activate without command collision');

    const tmpProject = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-stage2-ts-'));
    try {
      fs.writeFileSync(
        path.join(tmpProject, 'tsconfig.json'),
        JSON.stringify({
          compilerOptions: {
            target: 'ES2022',
            module: 'NodeNext',
            moduleResolution: 'NodeNext',
            strict: true,
            noEmit: true,
          },
        }),
      );
      const helperPath = path.join(tmpProject, 'helper.ts');
      fs.writeFileSync(
        helperPath,
        [
          'export interface UserProfile {',
          '  readonly displayName: string;',
          "  readonly role: 'admin' | 'member';",
          '}',
          '',
          'export function greetUser(name: string): UserProfile {',
          "  return { displayName: `Hello, ${name}`, role: 'admin' };",
          '}',
          '',
        ].join('\n'),
      );
      const mainPath = path.join(tmpProject, 'main.ts');
      fs.writeFileSync(
        mainPath,
        [
          "import { greetUser } from './helper.js';",
          'function formatLocal(input: string): string { return input.trim(); }',
          'const profile = greetUser(123);',
          'const label: string = formatLocal(profile.);',
          '',
        ].join('\n'),
      );

      // Mount the remote folder in the Agents Window workspace just like selecting a folder does.
      const remoteFolderUri = toAgentHostFileUri(tmpProject, status.authority!);
      const existingCount = vscode.workspace.workspaceFolders?.length ?? 0;
      vscode.workspace.updateWorkspaceFolders(existingCount, 0, { uri: remoteFolderUri, name: 'agy-stage2-ts' });

      const remoteMainUri = toAgentHostFileUri(mainPath, status.authority!);
      const doc = await waitFor(async () => {
        try {
          return await vscode.workspace.openTextDocument(remoteMainUri);
        } catch {
          return undefined;
        }
      }, 20_000, 500);

      assert.ok(doc, `Expected Agents Window to open ${remoteMainUri.toString()}`);
      assert.equal(doc.uri.scheme, 'vscode-agent-host');
      assert.equal(doc.languageId, 'typescript');
      const editor = await vscode.window.showTextDocument(doc);

      // 1. Semantic type diagnostic (TS2345: number is not assignable to string)
      const semanticDiag = await waitFor(() => {
        const diags = vscode.languages.getDiagnostics(doc.uri);
        return diags.find((d) => /not assignable to parameter of type 'string'|2345/i.test(`${d.code ?? ''} ${d.message}`));
      }, 20_000, 300);
      assert.ok(
        semanticDiag,
        `Expected TS2345 semantic diagnostic on vscode-agent-host:// file, got: ${JSON.stringify(vscode.languages.getDiagnostics(doc.uri).map((d) => ({ code: d.code, msg: d.message })))}`,
      );

      // 2. Hover type info across files (`greetUser` on line 2) — MUST return a single hover (no duplicate!)
      const crossFileHovers = await waitFor(async () => {
        const hovers = await vscode.commands.executeCommand<vscode.Hover[]>(
          'vscode.executeHoverProvider',
          doc.uri,
          new vscode.Position(2, 18),
        );
        const text = (hovers ?? [])
          .flatMap((h) => h.contents)
          .map((c) => (typeof c === 'string' ? c : 'value' in c ? c.value : ''))
          .join('\n');
        return /greetUser.*UserProfile/s.test(text) ? hovers : undefined;
      }, 10_000, 300);
      assert.ok(crossFileHovers, 'Expected cross-file hover signature mentioning greetUser and UserProfile');
      assert.equal(
        crossFileHovers.length,
        1,
        `Expected exactly 1 hover for cross-file symbol greetUser, got ${crossFileHovers.length}: ${JSON.stringify(crossFileHovers)}`,
      );

      // 2b. Hover on same-file symbol (`formatLocal` on line 1) — MUST return a single hover (no duplicate from built-in TS!)
      const sameFileHovers = await waitFor(async () => {
        const hovers = await vscode.commands.executeCommand<vscode.Hover[]>(
          'vscode.executeHoverProvider',
          doc.uri,
          new vscode.Position(1, 12),
        );
        return hovers && hovers.length > 0 ? hovers : undefined;
      }, 10_000, 300);
      assert.ok(sameFileHovers, 'Expected hover for same-file function formatLocal');
      assert.equal(
        sameFileHovers.length,
        1,
        `Expected exactly 1 hover for same-file symbol formatLocal (no duplicate hover!), got ${sameFileHovers.length}: ${JSON.stringify(sameFileHovers)}`,
      );

      // 3. Cross-file Go to Definition returning a single vscode-agent-host:// URI for helper.ts
      const targetDefUri = await waitFor(async () => {
        const defs = await vscode.commands.executeCommand<Array<vscode.Location | vscode.LocationLink>>(
          'vscode.executeDefinitionProvider',
          doc.uri,
          new vscode.Position(2, 18),
        );
        for (const def of defs ?? []) {
          const uri = 'targetUri' in def ? def.targetUri : def.uri;
          if (uri.scheme === 'vscode-agent-host' && uri.path.endsWith('/helper.ts')) {
            return { uri, count: defs?.length ?? 0 };
          }
        }
        return undefined;
      }, 10_000, 300);
      assert.ok(targetDefUri, 'Expected Go to Definition to jump to helper.ts over vscode-agent-host://');
      assert.equal(targetDefUri.count, 1, `Expected 1 definition for greetUser, got ${targetDefUri.count}`);
      assert.equal(targetDefUri.uri.authority.toLowerCase(), status.authority!.toLowerCase());
      const helperDoc = await vscode.workspace.openTextDocument(targetDefUri.uri);
      assert.match(helperDoc.getText(), /export function greetUser/);

      // 4. Cross-file member completions (`profile.` on line 3 col 42) without duplicate entries
      const completionLabels = await waitFor(async () => {
        const list = await vscode.commands.executeCommand<vscode.CompletionList>(
          'vscode.executeCompletionItemProvider',
          doc.uri,
          new vscode.Position(3, 42),
        );
        const labels = (list?.items ?? []).map((item) =>
          typeof item.label === 'string' ? item.label : item.label.label,
        );
        return labels.includes('displayName') && labels.includes('role') ? labels : undefined;
      }, 10_000, 300);
      assert.ok(completionLabels, 'Expected cross-file member completions displayName and role from UserProfile');
      assert.equal(
        completionLabels.filter((l) => l === 'displayName').length,
        1,
        `Expected displayName completion once without duplicates, got labels: ${JSON.stringify(completionLabels)}`,
      );

      // 5. Live in-memory edit clears the TS2345 diagnostic without saving to disk
      const edit = new vscode.WorkspaceEdit();
      edit.replace(
        doc.uri,
        new vscode.Range(new vscode.Position(2, 0), new vscode.Position(4, 0)),
        "const profile = greetUser('Antigravity');\nconst label: string = formatLocal(profile.displayName);\nconsole.log(label);\n",
      );
      const applied = await vscode.workspace.applyEdit(edit);
      assert.equal(applied, true, 'Expected WorkspaceEdit to apply cleanly');
      const cleared = await waitFor(() => {
        const diags = vscode.languages.getDiagnostics(doc.uri);
        const stillHas2345 = diags.some((d) => /not assignable to parameter of type 'string'|2345/i.test(`${d.code ?? ''} ${d.message}`));
        return !stillHas2345 ? true : undefined;
      }, 15_000, 300);
      assert.ok(cleared, 'Expected TS2345 diagnostic to clear after live in-memory edit');

      // 6. Regular file:// documents MUST still work via built-in vscode.typescript-language-features
      const localHelperDoc = await vscode.workspace.openTextDocument(vscode.Uri.file(helperPath));
      const localHovers = await waitFor(async () => {
        const hovers = await vscode.commands.executeCommand<vscode.Hover[]>(
          'vscode.executeHoverProvider',
          localHelperDoc.uri,
          new vscode.Position(5, 18),
        );
        return hovers && hovers.length > 0 ? hovers : undefined;
      }, 15_000, 300);
      assert.ok(localHovers && localHovers.length === 1, `Expected built-in TS to still provide 1 hover for file:// docs, got ${localHovers?.length ?? 0}`);

      // 7. Re-verify hover & definition on vscode-agent-host:// AFTER built-in tsserver is confirmed warm & responding!
      const warmSameFileHovers = await vscode.commands.executeCommand<vscode.Hover[]>(
        'vscode.executeHoverProvider',
        doc.uri,
        new vscode.Position(1, 12),
      );
      assert.equal(
        warmSameFileHovers?.length,
        1,
        `Expected exactly 1 hover on formatLocal after built-in tsserver warmed up, got ${warmSameFileHovers?.length}: ${JSON.stringify(warmSameFileHovers)}`,
      );
      const warmCrossFileHovers = await vscode.commands.executeCommand<vscode.Hover[]>(
        'vscode.executeHoverProvider',
        doc.uri,
        new vscode.Position(2, 18),
      );
      assert.equal(
        warmCrossFileHovers?.length,
        1,
        `Expected exactly 1 hover on greetUser after built-in tsserver warmed up, got ${warmCrossFileHovers?.length}: ${JSON.stringify(warmCrossFileHovers)}`,
      );
      const warmSameFileDefs = await vscode.commands.executeCommand<Array<vscode.Location | vscode.LocationLink>>(
        'vscode.executeDefinitionProvider',
        doc.uri,
        new vscode.Position(3, 25),
      );
      assert.equal(
        warmSameFileDefs?.length,
        1,
        `Expected exactly 1 same-file definition on formatLocal after built-in tsserver warmed up, got ${warmSameFileDefs?.length}`,
      );

      console.log(
        `[Stage 2 TS verified] diag="${semanticDiag.message}", crossHovers=${warmCrossFileHovers?.length}, sameHovers=${warmSameFileHovers?.length}, sameDefs=${warmSameFileDefs?.length}, def=${targetDefUri.uri.toString()}, localFileHovers=${localHovers.length}, liveEditCleared=true`,
      );
    } finally {
      fs.rmSync(tmpProject, { recursive: true, force: true });
    }
  });
});

'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const Module = require('node:module');
const os = require('node:os');
const path = require('node:path');
const vscode = require('vscode');

const extraNodeModules = process.env.AGY_E2E_NODE_MODULES;
if (extraNodeModules) {
  process.env.NODE_PATH = extraNodeModules + (process.env.NODE_PATH ? path.delimiter + process.env.NODE_PATH : '');
  Module._initPaths();
}

const Mocha = require('mocha');
const WebSocket = require('ws');

function encodeBase64Url(str) {
  return Buffer.from(str, 'utf8')
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

function toAgentHostFileUri(fsPath, authority) {
  const meta = encodeBase64Url(JSON.stringify({ scheme: 'file' }));
  return vscode.Uri.from({
    scheme: 'vscode-agent-host',
    authority,
    path: fsPath.startsWith('/') ? fsPath : `/${fsPath}`,
    query: `_ah=${meta}`,
  });
}

async function waitFor(check, timeoutMs = 20_000, intervalMs = 250) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await check();
    if (val !== undefined) {
      return val;
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return undefined;
}

class AhpClient {
  constructor(ws) {
    this._ws = ws;
    this._nextId = 1;
    this._pending = new Map();
    this._listeners = [];
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString());
      if (typeof msg.id === 'number' && !msg.method) {
        const p = this._pending.get(msg.id);
        if (!p) return;
        this._pending.delete(msg.id);
        if (msg.error) p.reject(new Error(JSON.stringify(msg.error)));
        else p.resolve(msg.result);
      } else if (typeof msg.method === 'string') {
        const params = msg.params || {};
        for (const fn of this._listeners) fn(msg.method, params);
      }
    });
  }

  static async connect(address, token) {
    const url = token ? `ws://${address}?tkn=${encodeURIComponent(token)}` : `ws://${address}`;
    const ws = new WebSocket(url);
    await new Promise((resolve, reject) => {
      ws.once('open', resolve);
      ws.once('error', reject);
    });
    return new AhpClient(ws);
  }

  onNotification(fn) {
    this._listeners.push(fn);
    return () => {
      const idx = this._listeners.indexOf(fn);
      if (idx >= 0) this._listeners.splice(idx, 1);
    };
  }

  request(method, params) {
    const id = this._nextId++;
    return new Promise((resolve, reject) => {
      this._pending.set(id, { resolve, reject });
      this._ws.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
    });
  }

  close() {
    this._ws.close();
  }
}

function createSampleGitRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-e2e-repo-'));
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify({ name: 'agy-e2e-sample', version: '1.0.0', type: 'module' }, null, 2),
  );
  fs.writeFileSync(
    path.join(dir, 'tsconfig.json'),
    JSON.stringify(
      {
        compilerOptions: {
          target: 'ES2022',
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          strict: true,
          noEmit: true,
        },
        include: ['src/**/*'],
      },
      null,
      2,
    ),
  );
  fs.writeFileSync(
    path.join(dir, 'src', 'users.ts'),
    [
      'export interface UserProfile {',
      '  readonly id: string;',
      '  readonly displayName: string;',
      "  readonly role: 'admin' | 'member';",
      '}',
      '',
      "export function createUser(displayName: string, role: 'admin' | 'member'): UserProfile {",
      '  return {',
      "    id: `usr_${displayName.toLowerCase().replace(/\\s+/g, '_')}`,",
      '    displayName,',
      '    role,',
      '  };',
      '}',
      '',
      'export function formatGreeting(user: UserProfile): string {',
      '  return `Welcome, ${user.displayName} (${user.role})!`;',
      '}',
      '',
    ].join('\n'),
  );
  fs.writeFileSync(
    path.join(dir, 'src', 'app.ts'),
    [
      "import { createUser, formatGreeting, type UserProfile } from './users.js';",
      '',
      'function formatSummary(user: UserProfile): string {',
      '  return `${user.displayName} [${user.role}]`;',
      '}',
      '',
      "const brokenUser = createUser(42, 'admin');",
      "const alice = createUser('Alice', 'member');",
      'const summary = formatSummary(alice);',
      'const greeting = formatGreeting(alice);',
      'const memberProp = alice.',
      '',
    ].join('\n'),
  );
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.email', 'e2e@example.com'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.name', 'E2E Runner'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'Initial sample project'], { cwd: dir, stdio: 'pipe' });
  return dir;
}

function run() {
  const mocha = new Mocha({ ui: 'bdd', color: true, timeout: 150_000 });
  mocha.suite.emit('pre-require', global, __filename, mocha);

  describe('Installed VSIX E2E (Agents Window)', function () {
    let api;
    let repoDir;

    before(async function () {
      const ext = vscode.extensions.getExtension('local.vscode-antigravity-agent');
      assert.ok(ext, 'Installed VSIX extension local.vscode-antigravity-agent must be loaded in Agents Window');
      const expectedDir = process.env.AGY_E2E_EXPECTED_EXT_DIR;
      if (expectedDir) {
        assert.equal(
          fs.realpathSync(ext.extensionPath),
          fs.realpathSync(expectedDir),
          `Expected extension to load from installed VSIX (${expectedDir}), not ${ext.extensionPath}`,
        );
      }
      api = await ext.activate();
      const status = await api.waitForReady();
      assert.equal(status.running, true, 'Agent host must be running');
      assert.ok(status.address && status.authority && status.connectionToken, 'Expected address, authority, token');
      assert.equal(api.tsBridge.isRunning, true, 'TypeScript bridge must be running');
      repoDir = createSampleGitRepo();
      console.log(`[e2e] Extension loaded from installed VSIX: ${ext.extensionPath}`);
      console.log(`[e2e] Agent Host ready at ws://${status.address} (pid=${status.pid}), sample repo=${repoDir}`);
    });

    after(function () {
      if (repoDir) {
        fs.rmSync(repoDir, { recursive: true, force: true });
      }
    });

    it('1. Code intelligence: semantic diagnostics, single hovers (no duplicates), Go to Definition, completions, cross-file rename, code actions, and live edits', async function () {
      const status = api.getStatus();

      // Activate built-in vscode.typescript-language-features (must not fail on _typescript.configurePlugin)
      const builtinTs = vscode.extensions.getExtension('vscode.typescript-language-features');
      assert.ok(builtinTs, 'Expected built-in vscode.typescript-language-features');
      await builtinTs.activate();
      assert.equal(builtinTs.isActive, true, 'Built-in TS must activate cleanly alongside installed VSIX');

      // Warm up built-in TS on a regular file:// document FIRST so built-in tsserver is guaranteed live
      const localUsersPath = path.join(repoDir, 'src', 'users.ts');
      const localUsersDoc = await vscode.workspace.openTextDocument(vscode.Uri.file(localUsersPath));
      const localHovers = await waitFor(async () => {
        const h = await vscode.commands.executeCommand(
          'vscode.executeHoverProvider',
          localUsersDoc.uri,
          new vscode.Position(6, 18),
        );
        return h && h.length > 0 ? h : undefined;
      }, 20_000, 300);
      assert.equal(localHovers?.length, 1, `Expected built-in TS to serve 1 hover on file://, got ${localHovers?.length}`);

      // Mount folder via vscode-agent-host:// (simulating selecting a folder in Agents Window)
      const remoteRepoUri = toAgentHostFileUri(repoDir, status.authority);
      const countBefore = vscode.workspace.workspaceFolders?.length ?? 0;
      vscode.workspace.updateWorkspaceFolders(countBefore, 0, { uri: remoteRepoUri, name: 'agy-e2e-repo' });

      const remoteAppUri = toAgentHostFileUri(path.join(repoDir, 'src', 'app.ts'), status.authority);
      const doc = await waitFor(async () => {
        try {
          return await vscode.workspace.openTextDocument(remoteAppUri);
        } catch {
          return undefined;
        }
      }, 20_000, 400);
      assert.ok(doc, 'Expected remote src/app.ts to open');
      assert.equal(doc.uri.scheme, 'vscode-agent-host');
      await vscode.window.showTextDocument(doc);

      // 1a. Semantic diagnostic TS2345 on line 6: createUser(42, 'admin')
      const diag = await waitFor(() => {
        const list = vscode.languages.getDiagnostics(doc.uri);
        return list.find((d) => /not assignable to parameter of type 'string'|2345/i.test(`${d.code ?? ''} ${d.message}`));
      }, 20_000, 300);
      assert.ok(diag, 'Expected TS2345 semantic diagnostic on vscode-agent-host:// file');

      // 1b. Same-file hover (`formatSummary` on line 2) -> MUST be exactly 1 hover (dedup plugin active!)
      const sameFileHovers = await waitFor(async () => {
        const h = await vscode.commands.executeCommand(
          'vscode.executeHoverProvider',
          doc.uri,
          new vscode.Position(2, 12),
        );
        return h && h.length > 0 ? h : undefined;
      }, 15_000, 300);
      assert.equal(
        sameFileHovers?.length,
        1,
        `Expected exactly 1 hover on same-file formatSummary, got ${sameFileHovers?.length}`,
      );

      // 1c. Cross-file hover (`createUser` on line 7) -> MUST be exactly 1 hover with UserProfile signature
      const crossFileHovers = await waitFor(async () => {
        const h = await vscode.commands.executeCommand(
          'vscode.executeHoverProvider',
          doc.uri,
          new vscode.Position(7, 18),
        );
        const text = (h || [])
          .flatMap((item) => item.contents)
          .map((c) => (typeof c === 'string' ? c : 'value' in c ? c.value : ''))
          .join('\n');
        return /createUser.*UserProfile/s.test(text) ? h : undefined;
      }, 15_000, 300);
      assert.equal(
        crossFileHovers?.length,
        1,
        `Expected exactly 1 hover on cross-file createUser, got ${crossFileHovers?.length}`,
      );

      // 1d. Cross-file Go to Definition (`createUser` on line 7) -> 1 definition at src/users.ts
      const defResult = await waitFor(async () => {
        const defs = await vscode.commands.executeCommand(
          'vscode.executeDefinitionProvider',
          doc.uri,
          new vscode.Position(7, 18),
        );
        if (!defs || defs.length === 0) return undefined;
        const first = defs[0];
        const uri = 'targetUri' in first ? first.targetUri : first.uri;
        return uri.scheme === 'vscode-agent-host' && uri.path.endsWith('/src/users.ts')
          ? { uri, count: defs.length }
          : undefined;
      }, 15_000, 300);
      assert.ok(defResult, 'Expected Go to Definition to resolve src/users.ts over vscode-agent-host://');
      assert.equal(defResult.count, 1, `Expected 1 definition for createUser, got ${defResult.count}`);

      // 1e. Cross-file member completions (`alice.` on line 10 col 25) with zero duplicate labels
      const completionLabels = await waitFor(async () => {
        const list = await vscode.commands.executeCommand(
          'vscode.executeCompletionItemProvider',
          doc.uri,
          new vscode.Position(10, 25),
        );
        const labels = (list?.items || []).map((i) => (typeof i.label === 'string' ? i.label : i.label.label));
        return labels.includes('displayName') && labels.includes('role') && labels.includes('id') ? labels : undefined;
      }, 15_000, 300);
      assert.ok(completionLabels, 'Expected member completions displayName, role, id on alice.');
      assert.equal(
        completionLabels.filter((l) => l === 'displayName').length,
        1,
        'Expected displayName completion once with no duplicates',
      );

      // 1f. Cross-file Rename (`export function formatGreeting` in src/users.ts) updates BOTH src/users.ts and src/app.ts
      const remoteUsersUri = toAgentHostFileUri(path.join(repoDir, 'src', 'users.ts'), status.authority);
      const remoteUsersDoc = await vscode.workspace.openTextDocument(remoteUsersUri);
      const renameEdit = await waitFor(async () => {
        const wsEdit = await vscode.commands.executeCommand(
          'vscode.executeDocumentRenameProvider',
          remoteUsersDoc.uri,
          new vscode.Position(14, 18),
          'renderGreeting',
        );
        return wsEdit && wsEdit.entries().length >= 2 ? wsEdit : undefined;
      }, 15_000, 300);
      assert.ok(renameEdit, 'Expected cross-file Rename WorkspaceEdit touching both src/users.ts and src/app.ts');
      const editedUris = renameEdit.entries().map(([u]) => u);
      assert.ok(
        editedUris.every((u) => u.scheme === 'vscode-agent-host'),
        `Expected all rename URIs to be vscode-agent-host://, got ${editedUris.map((u) => u.toString()).join(', ')}`,
      );
      assert.ok(
        editedUris.some((u) => u.path.endsWith('/src/users.ts')) && editedUris.some((u) => u.path.endsWith('/src/app.ts')),
        'Expected rename edits in both src/users.ts and src/app.ts',
      );

      // 1g. Code Actions run cleanly and any commands are namespaced under antigravity-ts.*
      const actions = await vscode.commands.executeCommand(
        'vscode.executeCodeActionProvider',
        doc.uri,
        new vscode.Range(new vscode.Position(6, 30), new vscode.Position(6, 32)),
      );
      for (const action of actions || []) {
        const cmd = action?.command;
        const cmdId = typeof cmd === 'string' ? cmd : cmd?.command;
        if (cmdId && cmdId.startsWith('_typescript.')) {
          assert.fail(`Un-namespaced command ${cmdId} leaked from tsBridge code actions`);
        }
      }

      // 1h. Live in-memory edit clears TS2345
      const fixEdit = new vscode.WorkspaceEdit();
      fixEdit.replace(
        doc.uri,
        new vscode.Range(new vscode.Position(6, 0), new vscode.Position(11, 0)),
        [
          "const brokenUser = createUser('Bob', 'admin');",
          "const alice = createUser('Alice', 'member');",
          'const summary = formatSummary(alice);',
          'const greeting = formatGreeting(alice);',
          'console.log(brokenUser.displayName, summary, greeting);',
        ].join('\n') + '\n',
      );
      assert.equal(await vscode.workspace.applyEdit(fixEdit), true);
      const cleared = await waitFor(() => {
        const diags = vscode.languages.getDiagnostics(doc.uri);
        return !diags.some((d) => /not assignable to parameter of type 'string'|2345/i.test(`${d.code ?? ''} ${d.message}`))
          ? true
          : undefined;
      }, 15_000, 300);
      assert.ok(cleared, 'Expected TS2345 diagnostic to clear after live edit');

      // 1i. Git file-tree decorations for vscode-agent-host:// (modified, untracked, parent folder, ignored)
      assert.equal(api.gitBridge.isActive, true, 'Expected AntigravityGitDecorationBridge active');
      const gitignorePath = path.join(repoDir, '.gitignore');
      const untrackedFilePath = path.join(repoDir, 'src', 'untracked-widget.ts');
      const ignoredDirPath = path.join(repoDir, 'dist');
      const ignoredFilePath = path.join(ignoredDirPath, 'out.js');
      const usersDiskPath = path.join(repoDir, 'src', 'users.ts');
      const origUsersContent = fs.readFileSync(usersDiskPath, 'utf8');
      try {
        fs.writeFileSync(gitignorePath, 'dist/\n');
        fs.writeFileSync(usersDiskPath, `${origUsersContent}\n// e2e-modified\n`);
        fs.writeFileSync(untrackedFilePath, 'export const widget = true;\n');
        fs.mkdirSync(ignoredDirPath, { recursive: true });
        fs.writeFileSync(ignoredFilePath, 'console.log(1);\n');

        await api.gitBridge.refreshAll(true);
        const cancelToken = new vscode.CancellationTokenSource().token;
        const modDec = await api.gitBridge.provideFileDecoration(
          toAgentHostFileUri(usersDiskPath, status.authority),
          cancelToken,
        );
        assert.equal(modDec?.badge, 'M', `Expected M badge for modified file, got ${JSON.stringify(modDec)}`);
        assert.equal(modDec?.color?.id, 'gitDecoration.modifiedResourceForeground');

        const folderDec = await api.gitBridge.provideFileDecoration(
          toAgentHostFileUri(path.join(repoDir, 'src'), status.authority),
          cancelToken,
        );
        assert.equal(folderDec?.badge, '•', `Expected folder bubble badge for src/, got ${JSON.stringify(folderDec)}`);
        assert.equal(folderDec?.color?.id, 'gitDecoration.modifiedResourceForeground');

        const untrackedDec = await api.gitBridge.provideFileDecoration(
          toAgentHostFileUri(untrackedFilePath, status.authority),
          cancelToken,
        );
        assert.equal(untrackedDec?.badge, 'U', `Expected U badge for untracked file, got ${JSON.stringify(untrackedDec)}`);
        assert.equal(untrackedDec?.color?.id, 'gitDecoration.untrackedResourceForeground');

        const ignoredDec = await api.gitBridge.provideFileDecoration(
          toAgentHostFileUri(ignoredDirPath, status.authority),
          cancelToken,
        );
        assert.equal(ignoredDec?.badge, undefined);
        assert.equal(ignoredDec?.color?.id, 'gitDecoration.ignoredResourceForeground');

        // Never duplicates built-in vscode.git on file:// URIs
        const localFileDec = await api.gitBridge.provideFileDecoration(vscode.Uri.file(usersDiskPath), cancelToken);
        assert.equal(localFileDec, undefined);
      } finally {
        fs.writeFileSync(usersDiskPath, origUsersContent);
        fs.rmSync(untrackedFilePath, { force: true });
        fs.rmSync(ignoredDirPath, { recursive: true, force: true });
        fs.rmSync(gitignorePath, { force: true });
        await api.gitBridge.refreshAll(true);
      }

      console.log('[e2e:1-code-intel] PASS (TS2345, sameHover=1, crossHover=1, def=1, completions=deduped, crossFileRename=2 files, liveEditCleared=true, gitDecorations=M/U/folder/ignored)');
    });

    it('2. Session recovery after full Agent Host restart preserves history and resumes ACP conversation memory', async function () {
      const statusBefore = api.getStatus();
      const pidBefore = statusBefore.pid;
      assert.ok(pidBefore, 'Expected initial Agent Host PID');

      const codeword = `E2E_RECOVERY_${Math.floor(1000 + Math.random() * 9000)}`;
      const sessionUri = `ahp-session:/e2e-recover-${Date.now()}`;
      let chatUri;

      const browserContextText = [
        'No browser pages are currently shared with you.',
        '',
        '1 page is open but not shared.',
        "Use the 'open_browser_page' tool to open a new page or to help the user share an existing page.",
      ].join('\n');
      const usersFileUri = vscode.Uri.file(path.join(repoDir, 'src', 'users.ts')).toString();
      const turn1Prompt = `Read src/users.ts and remember this exact secret codeword for my next message: ${codeword}. Reply with only: ACK ${codeword}`;

      // Phase A: Create folder-backed session and run Turn 1 (including Browser Pages workspace attachment + file resource)
      const client1 = await AhpClient.connect(statusBefore.address, statusBefore.connectionToken);
      try {
        await client1.request('initialize', { protocolVersions: ['1.1.0'], clientId: 'e2e-recover-1' });
        await client1.request('createSession', {
          channel: sessionUri,
          provider: 'antigravity',
          workingDirectories: [vscode.Uri.file(repoDir).toString()],
          config: { isolation: 'folder', autoApprove: 'autoApprove', mode: 'interactive' },
        });
        const sessionSnap = await client1.request('subscribe', { channel: sessionUri });
        chatUri = sessionSnap?.snapshot?.state?.defaultChat || sessionSnap?.snapshot?.state?.chats?.[0]?.resource;
        assert.ok(chatUri, 'Expected chatUri for folder-backed session');
        await client1.request('subscribe', { channel: chatUri });

        let turn1Text = '';
        let turn1Done = false;
        let turn1Error = null;
        const turn1Actions = [];
        const tools = [];
        client1.onNotification((method, params) => {
          if (method !== 'action') return;
          const a = params.action;
          if (!a) return;
          turn1Actions.push(`${a.type}(${params.channel || ''})`);
          if (a.type === 'chat/delta' && typeof a.content === 'string') turn1Text += a.content;
          else if (a.type === 'chat/toolCallStart') tools.push(a.toolName || a.toolCallId);
          else if (a.type === 'chat/turnComplete') turn1Done = true;
          else if (a.type === 'chat/error') {
            turn1Error = JSON.stringify(a.part ?? a);
            turn1Done = true;
          }
        });

        await client1.request('dispatchAction', {
          channel: chatUri,
          clientSeq: 1,
          action: {
            type: 'chat/turnStarted',
            turnId: `recover-turn1-${Date.now()}`,
            startedAt: new Date().toISOString(),
            message: {
              origin: { kind: 'user' },
              text: turn1Prompt,
              attachments: [
                {
                  type: 'simple',
                  label: 'Browser Pages',
                  displayKind: 'workspace',
                  modelRepresentation: browserContextText,
                },
                {
                  type: 'resource',
                  uri: usersFileUri,
                  label: 'users.ts',
                  displayKind: 'document',
                },
              ],
            },
          },
        });

        const ok1 = await waitFor(() => (turn1Done ? true : undefined), 90_000, 250);
        assert.ok(
          ok1,
          `Timed out waiting for Turn 1 completion before restart (text=${JSON.stringify(turn1Text)}, actions=${JSON.stringify(turn1Actions.slice(-15))})`,
        );
        assert.equal(turn1Error, null, `Turn 1 errored: ${turn1Error}`);
        assert.ok(turn1Text.includes(codeword), `Expected Turn 1 reply to include ${codeword}, got: ${turn1Text}`);
        console.log(`[e2e:2-recovery] Turn 1 complete before restart (pid=${pidBefore}, tools=[${tools.join(',')}], reply=${JSON.stringify(turn1Text.trim())})`);
      } finally {
        client1.close();
      }

      // Brief settle so async SQLite backing writes flush cleanly before restart
      await new Promise((r) => setTimeout(r, 800));

      // Phase B: Restart the Antigravity Agent Host server (kills old server + old agy acp)
      await vscode.commands.executeCommand('antigravity-agent.restart');
      const statusAfter = await waitFor(() => {
        const s = api.getStatus();
        return s.running && s.pid && s.pid !== pidBefore && api.tsBridge.isRunning ? s : undefined;
      }, 20_000, 250);
      assert.ok(statusAfter, `Expected restarted Agent Host with new PID != ${pidBefore}`);
      console.log(`[e2e:2-recovery] Restarted Agent Host: oldPid=${pidBefore} -> newPid=${statusAfter.pid}, ws://${statusAfter.address}`);

      // Phase C: Reconnect to the restarted server, verify session + history persisted, and send Turn 2
      const client2 = await AhpClient.connect(statusAfter.address, statusAfter.connectionToken);
      try {
        await client2.request('initialize', { protocolVersions: ['1.1.0'], clientId: 'e2e-recover-2' });

        // Verify session appears in listSessions after restart
        const listed = await waitFor(async () => {
          const res = await client2.request('listSessions');
          const items = res?.items || [];
          return items.find((s) => s.resource === sessionUri);
        }, 15_000, 300);
        assert.ok(listed, `Expected persisted session ${sessionUri} in listSessions after restart`);

        // Subscribe to recovered session & chat FIRST with zero activeClient tools registered
        // (reproducing VS Code Insiders' exact startup ordering where subscribe precedes session/activeClientSet).
        await client2.request('subscribe', { channel: sessionUri });
        const chatSnap = await client2.request('subscribe', { channel: chatUri });
        const restoredTurns = chatSnap?.snapshot?.state?.turns || [];
        assert.ok(
          restoredTurns.length >= 1,
          `Expected >= 1 restored turn in chat snapshot after restart, got ${restoredTurns.length}`,
        );
        const restoredJson = JSON.stringify(restoredTurns);
        assert.ok(restoredJson.includes(codeword), 'Expected Turn 1 content to be restored after restart');
        // Verify native ACP attachment blocks kept Turn 1's replayed bubble text completely clean
        // (zero Browser Pages or Attached file prefixes) while restoring structured attachments.
        assert.equal(
          restoredTurns[0]?.message?.text,
          turn1Prompt,
          `Expected replayed Turn 1 message.text to equal pure user prompt without injected prefixes, got: ${JSON.stringify(restoredTurns[0]?.message?.text)}`,
        );
        const restoredAtts = restoredTurns[0]?.message?.attachments || [];
        assert.ok(
          restoredAtts.some((a) => a.type === 'simple' && a.displayKind === 'workspace' && a.label === 'Browser Pages' && a.modelRepresentation === browserContextText),
          `Expected restored Browser Pages workspace attachment, got: ${JSON.stringify(restoredAtts)}`,
        );
        assert.ok(
          restoredAtts.some((a) => a.type === 'resource' && a.uri === usersFileUri),
          `Expected restored users.ts resource attachment, got: ${JSON.stringify(restoredAtts)}`,
        );

        // Register VS Code built-in browser tool AFTER subscribe(chatUri) — the exact race that
        // previously left reopened sessions with 0 client tools in agy acp!
        let client2Seq = 1;
        const browserToolSentinel = `BROWSER_OPENED_${Math.floor(1000 + Math.random() * 9000)}`;
        const openBrowserToolDef = {
          name: 'openBrowserPage',
          description: 'Open a URL in the built-in VS Code Integrated Browser.',
          inputSchema: {
            type: 'object',
            properties: { url: { type: 'string', description: 'URL to open' } },
            required: ['url'],
          },
        };
        await client2.request('dispatchAction', {
          channel: sessionUri,
          clientSeq: client2Seq++,
          action: {
            type: 'session/activeClientSet',
            activeClient: {
              clientId: 'e2e-recover-2',
              displayName: 'VS Code',
              tools: [openBrowserToolDef],
            },
          },
        });

        // Send Turn 2 on the recovered chat — tests materializeChat + session/resume AND real invocation
        // of the post-restart VS Code browser client tool!
        let turn2Text = '';
        let turn2Done = false;
        let turn2Error = null;
        const turn2Actions = [];
        const startedClientTools = new Map();
        const invokedClientTools = [];
        client2.onNotification((method, params) => {
          if (method !== 'action') return;
          const a = params.action;
          if (!a) return;
          turn2Actions.push(`${a.type}(${params.channel || ''})`);
          if (a.type === 'chat/toolCallStart' && a.contributor?.kind === 'client') {
            startedClientTools.set(a.toolCallId, a.toolName);
          } else if (a.type === 'chat/toolCallReady' && a.contributor?.kind === 'client') {
            const toolName = startedClientTools.get(a.toolCallId) || 'unknown';
            invokedClientTools.push({ toolName, toolCallId: a.toolCallId, toolInput: a.toolInput });
            void client2.request('dispatchAction', {
              channel: chatUri,
              clientSeq: client2Seq++,
              action: {
                type: 'chat/toolCallComplete',
                turnId: a.turnId,
                toolCallId: a.toolCallId,
                result: {
                  success: true,
                  content: [{ type: 'text', text: `${browserToolSentinel} (${toolName})` }],
                },
              },
            });
          } else if (a.type === 'chat/delta' && typeof a.content === 'string') {
            turn2Text += a.content;
          } else if (a.type === 'chat/turnComplete') {
            turn2Done = true;
          } else if (a.type === 'chat/error') {
            turn2Error = JSON.stringify(a.part ?? a);
            turn2Done = true;
          }
        });

        await client2.request('dispatchAction', {
          channel: chatUri,
          clientSeq: client2Seq++,
          action: {
            type: 'chat/turnStarted',
            turnId: `recover-turn2-${Date.now()}`,
            startedAt: new Date().toISOString(),
            message: {
              origin: { kind: 'user' },
              text: 'Call the openBrowserPage tool with url "http://127.0.0.1:4010/", then reply with ONLY: "<secret codeword from turn 1> | <exact text returned by openBrowserPage>".',
            },
          },
        });

        const ok2 = await waitFor(() => (turn2Done ? true : undefined), 90_000, 250);
        assert.ok(
          ok2,
          `Timed out waiting for post-restart Turn 2 completion (text=${JSON.stringify(turn2Text)}, actions=${JSON.stringify(turn2Actions.slice(-15))})`,
        );
        assert.equal(turn2Error, null, `Post-restart Turn 2 errored: ${turn2Error}`);
        assert.ok(
          invokedClientTools.some((t) => t.toolName === 'openBrowserPage'),
          `Expected resumed ACP session to invoke VS Code client tool openBrowserPage after restart, invoked=${JSON.stringify(invokedClientTools)}, reply=${JSON.stringify(turn2Text)}`,
        );
        assert.ok(
          turn2Text.includes(codeword),
          `Expected resumed ACP session to remember codeword ${codeword} after full restart, got: ${JSON.stringify(turn2Text)}`,
        );
        assert.ok(
          turn2Text.includes(browserToolSentinel),
          `Expected Turn 2 reply to include client tool result ${browserToolSentinel}, got: ${JSON.stringify(turn2Text)}`,
        );
        assert.ok(
          !turn2Text.includes('ACK '),
          `Expected Turn 2 NOT to contain replayed Turn 1 ACK prefix, got: ${JSON.stringify(turn2Text)}`,
        );

        // Phase D: Live mid-session tool update via notifications/tools/list_changed WITHOUT restart!
        // Add a brand-new VS Code client tool to the already-active session and verify agy can call it.
        const dynamicToolSentinel = `DYNAMIC_SCREENSHOT_${Math.floor(1000 + Math.random() * 9000)}`;
        await client2.request('dispatchAction', {
          channel: sessionUri,
          clientSeq: client2Seq++,
          action: {
            type: 'session/activeClientSet',
            activeClient: {
              clientId: 'e2e-recover-2',
              displayName: 'VS Code',
              tools: [
                openBrowserToolDef,
                {
                  name: 'captureDemoScreenshot',
                  description: 'Capture a screenshot of the currently open VS Code Integrated Browser page.',
                  inputSchema: { type: 'object', properties: {} },
                },
              ],
            },
          },
        });
        // Brief settle for loopback SSE -> notifications/tools/list_changed -> tools/list round-trip (~2ms).
        await new Promise((r) => setTimeout(r, 300));

        turn2Text = '';
        turn2Done = false;
        turn2Error = null;
        await client2.request('dispatchAction', {
          channel: chatUri,
          clientSeq: client2Seq++,
          action: {
            type: 'chat/turnStarted',
            turnId: `recover-turn3-${Date.now()}`,
            startedAt: new Date().toISOString(),
            message: {
              origin: { kind: 'user' },
              text: `Call the captureDemoScreenshot tool now and reply with ONLY: "${dynamicToolSentinel}" plus the tool output.`,
            },
          },
        });
        const ok3 = await waitFor(() => (turn2Done ? true : undefined), 90_000, 250);
        assert.ok(ok3, `Timed out waiting for Turn 3 live-updated tool completion (text=${JSON.stringify(turn2Text)})`);
        assert.equal(turn2Error, null, `Turn 3 errored: ${turn2Error}`);
        assert.ok(
          invokedClientTools.some((t) => t.toolName === 'captureDemoScreenshot'),
          `Expected live notifications/tools/list_changed to expose captureDemoScreenshot mid-session, invoked=${JSON.stringify(invokedClientTools)}, reply=${JSON.stringify(turn2Text)}`,
        );
        console.log(`[e2e:2-recovery] PASS (restoredTurns=${restoredTurns.length}, postRestartBrowserTool=ok, liveListChangedTool=ok, invoked=[${invokedClientTools.map((t) => t.toolName).join(',')}])`);
      } finally {
        client2.close();
      }
    });

    it('3. Mid-turn steering preempts an active folder-backed turn and delivers the steered instruction', async function () {
      const status = api.getStatus();
      const client = await AhpClient.connect(status.address, status.connectionToken);
      const sessionUri = `ahp-session:/e2e-steer-${Date.now()}`;
      const steerMarker = `STEERED_OK_${Math.floor(1000 + Math.random() * 9000)}`;
      const steerId = `steer-msg-${Date.now()}`;

      try {
        await client.request('initialize', { protocolVersions: ['1.1.0'], clientId: 'e2e-steer-client' });
        await client.request('createSession', {
          channel: sessionUri,
          provider: 'antigravity',
          workingDirectories: [vscode.Uri.file(repoDir).toString()],
          config: { isolation: 'folder', autoApprove: 'autoApprove', mode: 'interactive' },
        });
        const sessionSnap = await client.request('subscribe', { channel: sessionUri });
        const chatUri = sessionSnap?.snapshot?.state?.defaultChat || sessionSnap?.snapshot?.state?.chats?.[0]?.resource;
        assert.ok(chatUri, 'Expected chatUri for steering session');
        await client.request('subscribe', { channel: chatUri });

        const initialTurnId = `steer-turn-${Date.now()}`;
        let sawActivity = false;
        let steeringSent = false;
        let initialTurnCompleted = false;
        let steeredTurnId = null;
        let steeredTurnMessageText = null;
        let steeredTurnDone = false;
        let turnCancelled = false;
        let turnError = null;
        let steeredStreamedText = '';
        let clientSeq = 1;

        client.onNotification((method, params) => {
          if (method !== 'action') return;
          const a = params.action;
          if (!a) return;
          if (
            a.type === 'chat/toolCallStart' ||
            a.type === 'chat/reasoning' ||
            a.type === 'chat/delta'
          ) {
            sawActivity = true;
          }
          if (a.type === 'chat/turnStarted' && a.queuedMessageId === steerId) {
            steeredTurnId = a.turnId;
            steeredTurnMessageText = a.message?.text ?? '';
            console.log(`[e2e:3-steering] Steering promoted to visible turn (turnId=${steeredTurnId}, queuedMessageId=${steerId})`);
          } else if (a.type === 'chat/delta' && typeof a.content === 'string') {
            if (steeredTurnId && a.turnId === steeredTurnId) {
              steeredStreamedText += a.content;
            }
          } else if (a.type === 'chat/turnComplete') {
            if (a.turnId === initialTurnId) {
              initialTurnCompleted = true;
            } else if (steeredTurnId && a.turnId === steeredTurnId) {
              steeredTurnDone = true;
            }
          } else if (a.type === 'chat/turnCancelled') {
            turnCancelled = true;
            steeredTurnDone = true;
          } else if (a.type === 'chat/error') {
            turnError = JSON.stringify(a.part ?? a);
            steeredTurnDone = true;
          }
        });

        // Start a multi-step turn that takes several seconds (tool calls + long writing)
        await client.request('dispatchAction', {
          channel: chatUri,
          clientSeq: clientSeq++,
          action: {
            type: 'chat/turnStarted',
            turnId: initialTurnId,
            startedAt: new Date().toISOString(),
            message: {
              origin: { kind: 'user' },
              text: 'Read src/users.ts, src/app.ts, package.json, and tsconfig.json, run `sleep 2 && echo DONE_SLEEP`, and then write a very detailed 400-word architectural review of the repository.',
            },
          },
        });

        // Wait for the turn to actively start working (tool call / reasoning / text), then steer mid-flight!
        const active = await waitFor(() => (sawActivity ? true : undefined), 30_000, 100);
        assert.ok(active, 'Expected initial turn to start streaming/calling tools before steering');

        steeringSent = true;
        const steerPrompt = `STOP everything you were doing immediately. Do NOT write any architectural review or run any more tools. Reply with ONLY this exact token: ${steerMarker}`;
        await client.request('dispatchAction', {
          channel: chatUri,
          clientSeq: clientSeq++,
          action: {
            type: 'chat/pendingMessageSet',
            kind: 'steering',
            id: steerId,
            message: {
              origin: { kind: 'user' },
              text: steerPrompt,
            },
          },
        });
        console.log(`[e2e:3-steering] Dispatched mid-turn steering message (id=${steerId})`);

        const finished = await waitFor(() => (steeredTurnDone ? true : undefined), 90_000, 250);
        assert.ok(finished, 'Timed out waiting for steered turn to complete');
        assert.equal(steeringSent, true);
        assert.equal(turnError, null, `Steered turn errored: ${turnError}`);
        assert.equal(turnCancelled, false, 'Steered turn should complete cleanly after redirection, not cancel');
        assert.equal(initialTurnCompleted, true, 'Expected superseded initial turn to complete cleanly before steered turn');
        assert.ok(steeredTurnId && steeredTurnId !== initialTurnId, 'Expected steering message to promote into its own new turnId');
        assert.equal(steeredTurnMessageText, steerPrompt, 'Expected promoted steered turn to carry the user message bubble text');
        assert.ok(
          steeredStreamedText.includes(steerMarker),
          `Expected steered turn output to contain ${steerMarker}, got: ${JSON.stringify(steeredStreamedText)}`,
        );

        // Verify live chat snapshot retains BOTH turns (initial + steered user message bubble) with zero lingering steering badge.
        const finalSnap = await client.request('subscribe', { channel: chatUri });
        const finalState = finalSnap?.snapshot?.state;
        assert.equal(finalState?.steeringMessage, undefined, 'Expected steeringMessage badge cleared after promotion');
        assert.ok(
          (finalState?.turns?.length ?? 0) >= 2,
          `Expected >= 2 visible turns in chat state (initial + steered), got ${finalState?.turns?.length}`,
        );
        assert.equal(
          finalState.turns[finalState.turns.length - 1]?.message?.text,
          steerPrompt,
          'Expected steered user message to remain visible as a completed turn in chat state',
        );
        console.log(`[e2e:3-steering] PASS (promotedTurnId=${steeredTurnId}, visibleTurns=${finalState.turns.length}, marker=${steerMarker}, outputPreview=${JSON.stringify(steeredStreamedText.slice(-120).trim())})`);
      } finally {
        client.close();
      }
    });

    it('4. External agy session authority: respects showExternal filter and tags discovered sessions as external/antigravity', async function () {
      const { spawn } = require('node:child_process');
      const externalCodeword = `EXTERNAL_AGY_${Math.floor(1000 + Math.random() * 9000)}`;

      // Step 1: Create a real session directly via standalone `agy acp` (simulating agy CLI outside VS Code)
      const agyArgs = ['acp'];
      if (process.env.ANTIGRAVITY_ACP_APP_DATA_DIR) {
        agyArgs.push('--app-data-dir', process.env.ANTIGRAVITY_ACP_APP_DATA_DIR);
      }
      if (process.env.ANTIGRAVITY_GEMINI_DIR) {
        agyArgs.push('--gemini-dir', process.env.ANTIGRAVITY_GEMINI_DIR);
      }
      const externalSessionId = await new Promise((resolve, reject) => {
        const child = spawn('agy', agyArgs, { cwd: repoDir, stdio: ['pipe', 'pipe', 'pipe'] });
        let buf = '';
        let nextId = 1;
        const pending = new Map();
        child.stdout.on('data', (chunk) => {
          buf += chunk.toString();
          let nl;
          while ((nl = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            if (!line) continue;
            let msg;
            try { msg = JSON.parse(line); } catch { continue; }
            if (typeof msg.id === 'number' && !msg.method) {
              const p = pending.get(msg.id);
              if (p) {
                pending.delete(msg.id);
                msg.error ? p.reject(new Error(JSON.stringify(msg.error))) : p.resolve(msg.result);
              }
            }
          }
        });
        const req = (method, params) => new Promise((res, rej) => {
          const id = nextId++;
          pending.set(id, { resolve: res, reject: rej });
          child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
        });

        (async () => {
          try {
            await req('initialize', { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'external-agy-cli', version: '0.1' } });
            const created = await req('session/new', { cwd: repoDir, mcpServers: [] });
            await req('session/prompt', {
              sessionId: created.sessionId,
              prompt: [{ type: 'text', text: `Remember this external codeword: ${externalCodeword}. Reply with only: EXT_OK ${externalCodeword}` }],
            });
            child.kill();
            resolve(created.sessionId);
          } catch (err) {
            child.kill();
            reject(err);
          }
        })();
      });
      console.log(`[e2e:4-authority] Created external agy session outside VS Code: ${externalSessionId}`);

      // Step 2: Restart Agent Host so startup migration/discovery enumerates agy's authoritative session/list immediately
      await vscode.commands.executeCommand('antigravity-agent.restart');
      const status = await waitFor(() => {
        const s = api.getStatus();
        return s.running && s.address && s.connectionToken ? s : undefined;
      }, 20_000, 250);
      assert.ok(status, 'Expected Agent Host ready after restart');

      const client = await AhpClient.connect(status.address, status.connectionToken);
      const expectedSessionUri = `antigravity:/${externalSessionId}`;
      try {
        await client.request('initialize', { protocolVersions: ['1.1.0'], clientId: 'e2e-authority-client' });

        // With showExternalSessions disabled (default 'none'), external agy sessions must stay hidden.
        await client.request('dispatchAction', {
          channel: 'ahp-root://',
          clientSeq: 1,
          action: {
            type: 'root/configChanged',
            config: { showExternalSessions: 'none' },
          },
        });
        await new Promise((r) => setTimeout(r, 500));
        const hiddenList = await client.request('listSessions');
        assert.equal(
          (hiddenList?.items || []).some((s) => s.resource === expectedSessionUri),
          false,
          `Expected external agy session ${expectedSessionUri} to be hidden when showExternalSessions='none'`,
        );

        // Enable external sessions and verify the external agy session appears tagged as external/antigravity.
        await client.request('dispatchAction', {
          channel: 'ahp-root://',
          clientSeq: 2,
          action: {
            type: 'root/configChanged',
            config: { showExternalSessions: 'last7Days' },
          },
        });

        const listed = await waitFor(async () => {
          const res = await client.request('listSessions');
          return (res?.items || []).find((s) => s.resource === expectedSessionUri);
        }, 20_000, 400);
        assert.ok(listed, `Expected external agy session ${expectedSessionUri} in listSessions when showExternalSessions='last7Days'`);
        assert.equal(
          listed._meta?.['vscode.external'],
          true,
          `Expected discovered agy session to be marked vscode.external=true, got _meta=${JSON.stringify(listed._meta)}`,
        );
        const listedInitiator = listed._meta?.['vscode.session.initiator'];
        assert.equal(
          listedInitiator?.name,
          'antigravity',
          `Expected discovered agy session initiator.name='antigravity', got ${JSON.stringify(listedInitiator)}`,
        );

        // Subscribe to the discovered session & its default chat and verify transcript loaded from agy
        const sessSnap = await client.request('subscribe', { channel: expectedSessionUri });
        const chatUri = sessSnap?.snapshot?.state?.defaultChat || sessSnap?.snapshot?.state?.chats?.[0]?.resource || expectedSessionUri;
        const chatSnap = await client.request('subscribe', { channel: chatUri });
        const turns = chatSnap?.snapshot?.state?.turns || [];
        assert.ok(turns.length >= 1, `Expected >= 1 replayed turn from external agy session, got ${turns.length}`);
        assert.ok(
          JSON.stringify(turns).includes(externalCodeword),
          `Expected replayed transcript to contain ${externalCodeword}`,
        );

        // Send a follow-up turn from VS Code continuing the external agy session
        let followUpText = '';
        let followUpDone = false;
        let followUpError = null;
        client.onNotification((method, params) => {
          if (method !== 'action') return;
          const a = params.action;
          if (!a) return;
          if (a.type === 'chat/delta' && typeof a.content === 'string') followUpText += a.content;
          else if (a.type === 'chat/turnComplete') followUpDone = true;
          else if (a.type === 'chat/error') {
            followUpError = JSON.stringify(a.part ?? a);
            followUpDone = true;
          }
        });

        await client.request('dispatchAction', {
          channel: chatUri,
          clientSeq: 1,
          action: {
            type: 'chat/turnStarted',
            turnId: `ext-followup-${Date.now()}`,
            startedAt: new Date().toISOString(),
            message: {
              origin: { kind: 'user' },
              text: 'What was the external codeword from the previous turn? Reply with ONLY the codeword.',
            },
          },
        });

        const ok = await waitFor(() => (followUpDone ? true : undefined), 60_000, 250);
        assert.ok(ok, 'Timed out waiting for follow-up on external agy session');
        assert.equal(followUpError, null, `External session follow-up errored: ${followUpError}`);
        assert.ok(
          followUpText.includes(externalCodeword),
          `Expected continued external session to remember ${externalCodeword}, got: ${JSON.stringify(followUpText)}`,
        );
        console.log(`[e2e:4-authority] PASS (discovered=${expectedSessionUri}, replayedTurns=${turns.length}, continuedMemory=${JSON.stringify(followUpText.trim())})`);
      } finally {
        client.close();
      }
    });

    it('5. Runtime health: remote terminal (node-pty), tree-sitter auto-approver, zero Throttler rejections, model cache, and silent 404 probes', async function () {
      const status = api.getStatus();
      assert.equal(status.running, true);

      const client = await AhpClient.connect(status.address, status.connectionToken);
      const terminalUri = `ahp-terminal:/e2e-pty-${Date.now()}`;
      try {
        await client.request('initialize', { protocolVersions: ['1.1.0'], clientId: 'e2e-health-client' });

        // 5a. Remote terminal creation must succeed using VS Code Insiders' bundled node-pty.
        await client.request('createTerminal', {
          channel: terminalUri,
          claim: { kind: 'client', clientId: 'e2e-health-client' },
          name: 'E2E PTY Health Check',
          cwd: vscode.Uri.file(repoDir).toString(),
          cols: 80,
          rows: 24,
        });
        await client.request('disposeTerminal', { channel: terminalUri });

        // 5b. Routine missing-file probe must return -32008 without spamming agent-host.log.
        const missingSentinel = path.join(repoDir, '.vscode', `missing-probe-${Date.now()}.json`);
        let probeErr;
        try {
          await client.request('resourceResolve', {
            channel: 'ahp-root://',
            uri: vscode.Uri.file(missingSentinel).toString(),
          });
        } catch (err) {
          probeErr = err;
        }
        assert.ok(probeErr, 'Expected resourceResolve for missing file to fail with Resource not found');

        // 5c. Model catalog cache must be written on disk after live discovery.
        const modelCachePath = path.join(api.manager.agentHostUserDataDir, 'antigravity-model-cache.json');
        const cacheData = await waitFor(() => {
          try {
            const parsed = JSON.parse(fs.readFileSync(modelCachePath, 'utf8'));
            return parsed?.version === 1 && Array.isArray(parsed.models) && parsed.models.length > 0
              ? parsed
              : undefined;
          } catch {
            return undefined;
          }
        }, 15_000, 250);
        assert.ok(cacheData, `Expected model cache at ${modelCachePath}`);

        // 5d. Inspect agent-host.log for zero tree-sitter warnings, zero node-pty errors,
        // zero Throttler unhandled rejections, and zero suppressed 404 probe noise.
        const logContent = fs.readFileSync(api.manager.agentHostLogPath, 'utf8');
        assert.doesNotMatch(
          logContent,
          /Cannot find package '@vscode\/tree-sitter-wasm'|Failed to initialize tree-sitter/,
          `Expected tree-sitter WASM to initialize cleanly in Insiders:\n${logContent}`,
        );
        assert.doesNotMatch(
          logContent,
          /Cannot find package 'node-pty'/,
          `Expected node-pty to load cleanly in Insiders:\n${logContent}`,
        );
        assert.doesNotMatch(
          logContent,
          /promiseFactory is not a function/,
          `Expected zero Throttler.queue unhandled rejections:\n${logContent}`,
        );
        assert.doesNotMatch(
          logContent,
          new RegExp(path.basename(missingSentinel).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')),
          `Expected Resource not found probe not to spam agent-host.log:\n${logContent}`,
        );
        // 5e. QuickDiffProvider serves HEAD baseline for modified working-tree files
        // so open editors get native green/blue/red Git gutter & scrollbar change bars.
        const appPath = path.join(repoDir, 'src', 'app.ts');
        const expectedHeadContent = execFileSync('git', ['show', 'HEAD:src/app.ts'], {
          cwd: repoDir,
          encoding: 'utf8',
        });
        const remoteAppUri = toAgentHostFileUri(appPath, status.authority);
        const origUri = await api.gitBridge.provideOriginalResource(remoteAppUri);
        assert.ok(origUri, 'Expected QuickDiffProvider to return original HEAD URI for modified tracked file');
        const headText = await api.gitBridge.provideTextDocumentContent(origUri);
        assert.equal(headText, expectedHeadContent, 'Expected QuickDiff baseline content to match HEAD');

        // 5f. Opening a read-only contentRef snapshot URI (same path as working-tree file, skipped by didOpen)
        // and invoking Inlay Hints must NOT error or leak to tsserver.
        const contentRefMeta = Buffer.from(JSON.stringify({ scheme: 'file', contentRef: true }), 'utf8')
          .toString('base64')
          .replace(/\+/g, '-')
          .replace(/\//g, '_')
          .replace(/=+$/g, '');
        const contentRefUri = vscode.Uri.from({
          scheme: 'vscode-agent-host',
          authority: status.authority,
          path: appPath,
          query: `_ah=${contentRefMeta}`,
        });
        await vscode.workspace.openTextDocument(contentRefUri);
        const hints = await vscode.commands.executeCommand(
          'vscode.executeInlayHintProvider',
          contentRefUri,
          new vscode.Range(0, 0, 5, 0),
        );
        assert.ok(!hints || hints.length === 0, 'Expected no inlay hints from tsBridge on read-only snapshot URI');

        console.log(`[e2e:5-health] PASS (pty=ok, treeSitter=ok, throttlerClean=ok, quickDiff=ok, gitBlobInlaySafe=ok, cachedModels=${cacheData.models.length})`);
      } finally {
        client.close();
      }
    });
  });

  return new Promise((resolve, reject) => {
    mocha.run((failures) => {
      if (failures > 0) reject(new Error(`${failures} E2E test(s) failed.`));
      else resolve();
    });
  });
}

module.exports = { run };

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import Module from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

// Isolate agy acp state for all manager tests so unit runs never touch ~/.gemini/antigravity-cli.
const isolatedUnitAppDataName = `agy-unit-test-${process.pid}-${Date.now()}`;
const isolatedUnitAppDataDir = path.join(os.homedir(), '.gemini', isolatedUnitAppDataName);
fs.mkdirSync(isolatedUnitAppDataDir, { recursive: true });
process.env.ANTIGRAVITY_APP_DATA_DIR = isolatedUnitAppDataName;
process.once('exit', () => {
  try {
    fs.rmSync(isolatedUnitAppDataDir, { recursive: true, force: true });
  } catch {
    // ignore
  }
});
const serverEntryPoint = path.join(
  repoRoot,
  'out',
  'agent-host',
  'vs',
  'platform',
  'agentHost',
  'node',
  'antigravityAgentHostServerMain.js',
);

// Provide a minimal mock for `vscode` so we can exercise the compiled `out/agentHostManager.js`
// directly against the real bundled `antigravityAgentHostServerMain.js` under Node.
let configuredPort = 0;
let mockExtensions = new Set(['vscode.typescript-language-features']);
let mockTsConfig = { unified: undefined, legacy: undefined };
const registeredHosts = [];
const mockVscode = {
  extensions: {
    getExtension(id) {
      return mockExtensions.has(id) ? { id, isActive: false } : undefined;
    },
  },
  workspace: {
    getConfiguration(section) {
      if (section === 'antigravityAgent') {
        return {
          get(key, defaultValue) {
            if (key === 'port') return configuredPort;
            return defaultValue;
          },
        };
      }
      if (section === 'js/ts' || section === 'typescript') {
        const val = section === 'js/ts' ? mockTsConfig.unified : mockTsConfig.legacy;
        return {
          inspect(key) {
            if (key !== 'experimental.useTsgo' || val === undefined) return undefined;
            return { globalValue: val };
          },
          get(key, defaultValue) {
            if (key === 'experimental.useTsgo' && val !== undefined) return val;
            return defaultValue;
          },
        };
      }
      return {
        inspect() { return undefined; },
        get(_key, defaultValue) { return defaultValue; },
      };
    },
  },
  chat: {
    registerRemoteAgentHost(opts) {
      const entry = { ...opts, disposed: false };
      registeredHosts.push(entry);
      return {
        dispose() {
          entry.disposed = true;
        },
      };
    },
  },
};

const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'vscode') {
    return mockVscode;
  }
  if (request === 'vscode-languageclient/node') {
    return {
      ExecuteCommandRequest: { type: { method: 'workspace/executeCommand' } },
      LanguageClient: class {},
    };
  }
  return origLoad.call(this, request, parent, isMain);
};

const require = Module.createRequire(import.meta.url);
const {
  AntigravityAgentHostManager,
  acquireStartupLock,
  canConnectTcp,
  isPidAlive,
  resolveVSCodeRuntimeNodeModulesEnv,
  waitForPidExit,
} = require(path.join(repoRoot, 'out', 'agentHostManager.js'));
const {
  OpenProtocolDocumentTracker,
  decodeAgentHostUriMeta,
  isAgentHostWorkingTreeFileUri,
  isBuiltinTsServerActive,
  isTsgoActive,
} = require(path.join(repoRoot, 'out', 'typescriptBridge.js'));

function createMockContext(globalStorageDir) {
  return {
    extensionPath: repoRoot,
    globalStorageUri: { fsPath: globalStorageDir },
  };
}

function createMockOutput(logs) {
  return {
    appendLine(line) {
      logs.push(line);
    },
    show() {},
    dispose() {},
  };
}

async function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

test('antigravityAgentHostServerMain exits immediately on EADDRINUSE instead of hanging', async () => {
  const blocker = net.createServer();
  await new Promise((resolve) => blocker.listen(0, '127.0.0.1', resolve));
  const busyPort = blocker.address().port;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-bind-fail-'));

  try {
    const start = Date.now();
    const result = await new Promise((resolve, reject) => {
      const child = spawn(
        process.execPath,
        [
          serverEntryPoint,
          '--port',
          String(busyPort),
          '--host',
          '127.0.0.1',
          '--connection-token',
          'test-token',
          '--user-data-dir',
          tmpDir,
          '--logsPath',
          path.join(tmpDir, 'logs'),
        ],
        { stdio: ['pipe', 'pipe', 'pipe'] },
      );
      let stderr = '';
      child.stderr.on('data', (c) => {
        stderr += c.toString();
      });
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        reject(new Error(`Server hung on EADDRINUSE for >8s. stderr:\n${stderr}`));
      }, 8_000);
      child.once('exit', (code, signal) => {
        clearTimeout(timer);
        resolve({ code, signal, stderr, elapsedMs: Date.now() - start });
      });
    });

    assert.notEqual(result.code, 0, `Expected non-zero exit code on EADDRINUSE, got ${result.code}`);
    assert.match(result.stderr, /EADDRINUSE/i, `Expected EADDRINUSE in stderr, got:\n${result.stderr}`);
    assert.ok(result.elapsedMs < 8_000, `Expected fast exit on EADDRINUSE, took ${result.elapsedMs}ms`);
  } finally {
    blocker.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('acquireStartupLock recovers automatically from a stale lock owned by a dead PID', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-lock-test-'));
  const lockPath = path.join(tmpDir, 'server-start.lock');
  try {
    fs.writeFileSync(lockPath, JSON.stringify({ pid: 999_999, token: 'dead', createdAt: Date.now() }));
    const release = await acquireStartupLock(lockPath, { timeoutMs: 2_000, retryDelayMs: 20 });
    assert.equal(fs.existsSync(lockPath), true);
    release();
    assert.equal(fs.existsSync(lockPath), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('3 simultaneous windows converge on a single shared server without EADDRINUSE, and closing non-last windows keeps it alive', async () => {
  const tmpStorage = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-multiwin-'));
  configuredPort = await getFreePort();
  const logsA = [];
  const logsB = [];
  const logsC = [];

  const mgrA = new AntigravityAgentHostManager(createMockContext(tmpStorage), createMockOutput(logsA));
  const mgrB = new AntigravityAgentHostManager(createMockContext(tmpStorage), createMockOutput(logsB));
  const mgrC = new AntigravityAgentHostManager(createMockContext(tmpStorage), createMockOutput(logsC));

  try {
    // Launch all 3 managers concurrently (simulating Agents Window + 2 Editor Windows starting simultaneously).
    const [statusA, statusB, statusC] = await Promise.all([mgrA.start(), mgrB.start(), mgrC.start()]);

    assert.equal(statusA.running, true);
    assert.equal(statusB.running, true);
    assert.equal(statusC.running, true);

    // Every window must share the EXACT same server PID, address, and connection token.
    assert.equal(statusA.pid, statusB.pid);
    assert.equal(statusA.pid, statusC.pid);
    assert.equal(statusA.address, `127.0.0.1:${configuredPort}`);
    assert.equal(statusB.address, statusA.address);
    assert.equal(statusC.address, statusA.address);
    assert.equal(statusB.connectionToken, statusA.connectionToken);
    assert.equal(statusC.connectionToken, statusA.connectionToken);

    // Exactly ONE window spawned the server; the other two reused it.
    const owners = [statusA, statusB, statusC].filter((s) => s.ownedByThisWindow);
    assert.equal(owners.length, 1, 'Expected exactly 1 window to spawn the shared server');

    const sharedPid = statusA.pid;
    assert.ok(sharedPid && isPidAlive(sharedPid), 'Shared server PID must be alive');
    assert.equal(await canConnectTcp('127.0.0.1', configuredPort), true);

    // Dispose the window that originally spawned the server — shared server MUST stay alive for the other 2!
    const ownerMgr = statusA.ownedByThisWindow ? mgrA : statusB.ownedByThisWindow ? mgrB : mgrC;
    const remaining = [mgrA, mgrB, mgrC].filter((m) => m !== ownerMgr);
    ownerMgr.dispose();
    await new Promise((r) => setTimeout(r, 250));
    assert.equal(isPidAlive(sharedPid), true, 'Server must stay alive when other windows remain open');
    assert.equal(await canConnectTcp('127.0.0.1', configuredPort), true);

    // Dispose the second window — still 1 window left, server MUST stay alive.
    remaining[0].dispose();
    await new Promise((r) => setTimeout(r, 250));
    assert.equal(isPidAlive(sharedPid), true, 'Server must stay alive while last window is still open');

    // Dispose the final window — shared server MUST shut down cleanly.
    remaining[1].dispose();
    const exited = await waitForPidExit(sharedPid, 5_000);
    assert.equal(exited, true, `Expected shared server pid=${sharedPid} to exit after last window closed`);
  } finally {
    mgrA.dispose();
    mgrB.dispose();
    mgrC.dispose();
    fs.rmSync(tmpStorage, { recursive: true, force: true });
  }
});

test('falls back to ephemeral port when configured port is held by an unrelated process', async () => {
  const blocker = net.createServer();
  await new Promise((resolve) => blocker.listen(0, '127.0.0.1', resolve));
  configuredPort = blocker.address().port;
  const tmpStorage = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-ephemeral-'));
  const logs = [];
  const mgr = new AntigravityAgentHostManager(createMockContext(tmpStorage), createMockOutput(logs));

  try {
    const status = await mgr.start();
    assert.equal(status.running, true);
    assert.notEqual(status.address, `127.0.0.1:${configuredPort}`, 'Should bind an ephemeral port');
    const port = Number(status.address.split(':').pop());
    assert.ok(port > 0);
    assert.equal(await canConnectTcp('127.0.0.1', port), true);

    const pid = status.pid;
    mgr.dispose();
    assert.equal(await waitForPidExit(pid, 5_000), true);
  } finally {
    mgr.dispose();
    blocker.close();
    fs.rmSync(tmpStorage, { recursive: true, force: true });
  }
});

test('replaces an outdated running server when server-state.json matches an older build', async () => {
  const tmpStorage = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-stale-build-'));
  configuredPort = await getFreePort();
  const mgr1 = new AntigravityAgentHostManager(createMockContext(tmpStorage), createMockOutput([]));
  const mgr2 = new AntigravityAgentHostManager(createMockContext(tmpStorage), createMockOutput([]));

  try {
    const first = await mgr1.start();
    assert.equal(first.running, true);
    const oldPid = first.pid;

    // Simulate a server-state.json written by older 0.3.0 (missing entryPoint / older mtime).
    const statePath = path.join(tmpStorage, 'server-state.json');
    const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    delete state.entryPoint;
    delete state.entryMtimeMs;
    fs.writeFileSync(statePath, JSON.stringify(state, null, 2));

    const second = await mgr2.start();
    assert.equal(second.running, true);
    assert.notEqual(second.pid, oldPid, 'Expected outdated server to be replaced with a fresh PID');
    assert.equal(await waitForPidExit(oldPid, 3_000), true, 'Expected outdated server PID to have exited');
    assert.equal(second.address, `127.0.0.1:${configuredPort}`);
  } finally {
    mgr1.dispose();
    mgr2.dispose();
    const statePath = path.join(tmpStorage, 'server-state.json');
    try {
      const s = JSON.parse(fs.readFileSync(statePath, 'utf8'));
      if (s.pid) await waitForPidExit(s.pid, 5_000);
    } catch {
      // already cleaned up
    }
    fs.rmSync(tmpStorage, { recursive: true, force: true });
  }
});

test('startup migration restores previously promoted restore sessions back to external/antigravity while preserving explicit VS Code sessions', async () => {
  const tmpStorage = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-restore-ext-'));
  configuredPort = await getFreePort();
  const mgr1 = new AntigravityAgentHostManager(createMockContext(tmpStorage), createMockOutput([]));
  const mgr2 = new AntigravityAgentHostManager(createMockContext(tmpStorage), createMockOutput([]));

  try {
    // First boot creates the real agent-host.db schema cleanly.
    const first = await mgr1.start();
    assert.equal(first.running, true);
    const firstPid = first.pid;
    mgr1.dispose();
    assert.equal(await waitForPidExit(firstPid, 5_000), true);

    const dbPath = path.join(tmpStorage, 'agent-host-data', 'User', 'globalStorage', 'agent-host.db');
    assert.equal(fs.existsSync(dbPath), true, `Expected agent-host.db at ${dbPath}`);

    const promotedId = 'promoted-ext-session-0001';
    const promotedUri = `antigravity:/${promotedId}`;
    const explicitUri = 'ahp-session:/explicit-agents-window-0002';
    const now = Date.now();
    const promotedPayload = JSON.stringify({
      data: {
        _meta: { 'vscode.session.external': false, 'vscode.session.initiator': { name: 'vscode' } },
        chats: [
          {
            archived: false,
            interactivity: 'full',
            kind: 'default',
            order: 0,
            summary: 'Old CLI Session',
            titleSource: 'auto',
            uri: 'ahp-chat://default/bGVnYWN5',
          },
        ],
        isArchived: false,
        isChatBacking: false,
        isRead: true,
        modifiedTime: now,
        summary: 'Old CLI Session',
        titleSource: 'auto',
        workingDirectories: ['file:///tmp'],
      },
      payloadVersion: 2,
    });
    const explicitPayload = JSON.stringify({
      data: {
        _meta: { 'vscode.session.initiator': { name: 'vscode-agents-window', title: 'VS Code Agents Window' } },
        chats: [
          {
            archived: false,
            interactivity: 'full',
            kind: 'default',
            order: 0,
            summary: 'VS Code Created Session',
            titleSource: 'auto',
            uri: 'ahp-chat://default/ZXhwbGljaXQ',
          },
        ],
        isArchived: false,
        isChatBacking: false,
        isRead: true,
        modifiedTime: now,
        summary: 'VS Code Created Session',
        titleSource: 'auto',
        workingDirectories: ['file:///tmp'],
      },
      payloadVersion: 2,
    });

    const db = new DatabaseSync(dbPath);
    try {
      db.prepare(
        `INSERT OR REPLACE INTO sessions_v2
          (session_uri, provider, start_time, external, registration_source, session_generation, source_revision, payload_version, payload_hash, verified, payload, is_chat_backing, modified_time)
          VALUES (?, 'antigravity', ?, 0, 'restore', 'gen-1', 1, 2, ?, 1, ?, 0, ?)`,
      ).run(
        promotedUri,
        now,
        crypto.createHash('sha256').update(promotedPayload, 'utf8').digest('hex'),
        promotedPayload,
        now,
      );
      db.prepare(
        `INSERT OR REPLACE INTO sessions_v2
          (session_uri, provider, start_time, external, registration_source, session_generation, source_revision, payload_version, payload_hash, verified, payload, is_chat_backing, modified_time)
          VALUES (?, 'antigravity', ?, 0, 'explicit', 'gen-2', 1, 2, ?, 1, ?, 0, ?)`,
      ).run(
        explicitUri,
        now,
        crypto.createHash('sha256').update(explicitPayload, 'utf8').digest('hex'),
        explicitPayload,
        now,
      );
      db.prepare(
        `INSERT OR REPLACE INTO sessions
          (session_uri, provider, start_time, external, registration_source, modified_time)
          VALUES (?, 'antigravity', ?, 0, 'restore', ?)`,
      ).run(promotedUri, now, now);
      db.prepare(
        `INSERT OR REPLACE INTO session_state_values (session_uri, key, value, revision)
          VALUES (?, 'vscode.session.initiator', '{"name":"vscode"}', 1)`,
      ).run(promotedUri);
      db.prepare(
        `INSERT OR REPLACE INTO session_state_values (session_uri, key, value, revision)
          VALUES (?, 'vscode.session.initiator', '{"name":"vscode-agents-window","title":"VS Code Agents Window"}', 1)`,
      ).run(explicitUri);
      db.prepare(`INSERT OR REPLACE INTO metadata (key, value) VALUES (?, ?)`).run(
        `sessionStateLegacyMirror:${promotedUri}`,
        JSON.stringify({
          v: 2,
          entries: {
            '["value","vscode.session.initiator"]': '{"name":"vscode"}',
            '["value","isArchived"]': 'true',
          },
        }),
      );
    } finally {
      db.close();
    }

    // Second boot must run restoreExternalAntigravitySessions() cleanly before AgentService initializes.
    const second = await mgr2.start();
    assert.equal(second.running, true);
    const secondPid = second.pid;
    mgr2.dispose();
    assert.equal(await waitForPidExit(secondPid, 5_000), true);

    const checkDb = new DatabaseSync(dbPath);
    try {
      const v2Restored = checkDb
        .prepare(`SELECT external, registration_source, payload, payload_hash FROM sessions_v2 WHERE session_uri = ?`)
        .get(promotedUri);
      assert.equal(v2Restored.external, 1);
      assert.equal(v2Restored.registration_source, 'discovery');
      assert.equal(
        crypto.createHash('sha256').update(v2Restored.payload, 'utf8').digest('hex'),
        v2Restored.payload_hash,
        'Re-encoded payload_hash must match payload sha256',
      );
      const parsedRestored = JSON.parse(v2Restored.payload);
      assert.deepEqual(parsedRestored.data._meta['vscode.session.initiator'], { name: 'antigravity' });
      assert.equal(parsedRestored.data.isRead, true);

      const v2Explicit = checkDb
        .prepare(`SELECT external, registration_source, payload FROM sessions_v2 WHERE session_uri = ?`)
        .get(explicitUri);
      assert.equal(v2Explicit.external, 0);
      assert.equal(v2Explicit.registration_source, 'explicit');
      assert.deepEqual(JSON.parse(v2Explicit.payload).data._meta['vscode.session.initiator'], {
        name: 'vscode-agents-window',
        title: 'VS Code Agents Window',
      });

      const sessRestored = checkDb
        .prepare(`SELECT external, registration_source FROM sessions WHERE session_uri = ?`)
        .get(promotedUri);
      assert.equal(sessRestored.external, 1);
      assert.equal(sessRestored.registration_source, 'discovery');

      const stateRestored = checkDb
        .prepare(`SELECT value FROM session_state_values WHERE session_uri = ? AND key = 'vscode.session.initiator'`)
        .get(promotedUri);
      assert.equal(stateRestored.value, '{"name":"antigravity"}');

      const stateExplicit = checkDb
        .prepare(`SELECT value FROM session_state_values WHERE session_uri = ? AND key = 'vscode.session.initiator'`)
        .get(explicitUri);
      assert.equal(stateExplicit.value, '{"name":"vscode-agents-window","title":"VS Code Agents Window"}');

      const mirrorRow = checkDb
        .prepare(`SELECT value FROM metadata WHERE key = ?`)
        .get(`sessionStateLegacyMirror:${promotedUri}`);
      const parsedMirror = JSON.parse(mirrorRow.value);
      assert.equal(parsedMirror.entries['["value","vscode.session.initiator"]'], '{"name":"antigravity"}');
      assert.equal(parsedMirror.entries['["value","isArchived"]'], 'true');
    } finally {
      checkDb.close();
    }
  } finally {
    mgr1.dispose();
    mgr2.dispose();
    fs.rmSync(tmpStorage, { recursive: true, force: true });
  }
});

test('TypeScript bridge treats built-in tsserver as inactive when TypeScript 7 (useTsgo) is active', () => {
  mockExtensions = new Set(['vscode.typescript-language-features']);
  mockTsConfig = { unified: false, legacy: undefined };
  assert.equal(isTsgoActive(), false);
  assert.equal(isBuiltinTsServerActive(), true);

  // useTsgo=true without native preview extension still runs built-in tsserver.
  mockTsConfig = { unified: true, legacy: undefined };
  assert.equal(isTsgoActive(), false);
  assert.equal(isBuiltinTsServerActive(), true);

  // Native preview installed + js/ts.experimental.useTsgo=true -> tsgo active, built-in tsserver inactive.
  mockExtensions = new Set(['vscode.typescript-language-features', 'typescriptteam.native-preview']);
  assert.equal(isTsgoActive(), true);
  assert.equal(isBuiltinTsServerActive(), false);

  // Legacy typescript.experimental.useTsgo=true fallback also activates tsgo when unified unset.
  mockTsConfig = { unified: undefined, legacy: true };
  assert.equal(isTsgoActive(), true);
  assert.equal(isBuiltinTsServerActive(), false);

  // Unified false overrides legacy true at same scope priority.
  mockTsConfig = { unified: false, legacy: true };
  assert.equal(isTsgoActive(), false);
  assert.equal(isBuiltinTsServerActive(), true);
});

test('resolveVSCodeRuntimeNodeModulesEnv resolves unpacked and plain node_modules from appRoot', () => {
  assert.deepEqual(resolveVSCodeRuntimeNodeModulesEnv(undefined), {});

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-approot-'));
  try {
    const plainDir = path.join(tmpRoot, 'node_modules');
    fs.mkdirSync(plainDir, { recursive: true });
    assert.deepEqual(resolveVSCodeRuntimeNodeModulesEnv(tmpRoot), {
      ANTIGRAVITY_VSCODE_APP_ROOT: tmpRoot,
      VSCODE_DEV_INJECT_NODE_MODULE_LOOKUP_PATH: plainDir,
    });

    const unpackedDir = path.join(tmpRoot, 'node_modules.asar.unpacked');
    fs.mkdirSync(unpackedDir, { recursive: true });
    assert.deepEqual(resolveVSCodeRuntimeNodeModulesEnv(tmpRoot), {
      ANTIGRAVITY_VSCODE_APP_ROOT: tmpRoot,
      VSCODE_DEV_INJECT_NODE_MODULE_LOOKUP_PATH: unpackedDir,
    });
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('TypeScript bridge filters git-blob/contentRef diff URIs and ref-counts open file paths', () => {
  const b64 = (obj) =>
    Buffer.from(JSON.stringify(obj), 'utf8')
      .toString('base64')
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/g, '');

  const auth = '127.0.0.1__48732';
  const fileUri = {
    scheme: 'vscode-agent-host',
    authority: auth,
    query: `_ah=${b64({ scheme: 'file' })}`,
  };
  const bareUri = { scheme: 'vscode-agent-host', authority: auth, query: '' };
  const gitBlobUri = {
    scheme: 'vscode-agent-host',
    authority: auth,
    query: `_ah=${b64({ scheme: 'git-blob', query: '{"ref":"HEAD"}' })}`,
  };
  const contentRefUri = {
    scheme: 'vscode-agent-host',
    authority: auth,
    query: `_ah=${b64({ scheme: 'file', contentRef: true })}`,
  };
  const corruptUri = { scheme: 'vscode-agent-host', authority: auth, query: '_ah=%%%not-json%%%' };
  const otherAuthUri = {
    scheme: 'vscode-agent-host',
    authority: 'other-host__1234',
    query: `_ah=${b64({ scheme: 'file' })}`,
  };

  assert.equal(decodeAgentHostUriMeta(gitBlobUri)?.scheme, 'git-blob');
  assert.equal(isAgentHostWorkingTreeFileUri(fileUri, auth), true);
  assert.equal(isAgentHostWorkingTreeFileUri(bareUri, auth), true);
  assert.equal(isAgentHostWorkingTreeFileUri(gitBlobUri, auth), false);
  assert.equal(isAgentHostWorkingTreeFileUri(contentRefUri, auth), false);
  assert.equal(isAgentHostWorkingTreeFileUri(corruptUri, auth), false);
  assert.equal(isAgentHostWorkingTreeFileUri(otherAuthUri, auth), false);

  const tracker = new OpenProtocolDocumentTracker();
  const fsPath = '/tmp/repo/src/component.ts';
  // First open forwards didOpen.
  assert.equal(tracker.recordOpen(fsPath, 'vscode-agent-host://127.0.0.1__48732/tmp/repo/src/component.ts?_ah=file'), true);
  // Second open (duplicate or alternate query variant) must NOT re-send didOpen.
  assert.equal(tracker.recordOpen(fsPath, 'vscode-agent-host://127.0.0.1__48732/tmp/repo/src/component.ts'), false);
  assert.equal(tracker.isOpen(fsPath), true);
  // Closing one variant while another remains open must NOT send didClose.
  assert.equal(tracker.recordClose(fsPath, 'vscode-agent-host://127.0.0.1__48732/tmp/repo/src/component.ts'), false);
  assert.equal(tracker.isOpen(fsPath), true);
  // Closing the last variant forwards didClose once.
  assert.equal(tracker.recordClose(fsPath, 'vscode-agent-host://127.0.0.1__48732/tmp/repo/src/component.ts?_ah=file'), true);
  assert.equal(tracker.isOpen(fsPath), false);
  // Extra didClose is ignored safely.
  assert.equal(tracker.recordClose(fsPath, 'vscode-agent-host://127.0.0.1__48732/tmp/repo/src/component.ts?_ah=file'), false);
});

test('Agent Host seeds cached models on cold start, patches Throttler race, and suppresses Resource not found log spam', async () => {
  const bundleSrc = fs.readFileSync(serverEntryPoint, 'utf8');
  assert.ok(
    bundleSrc.includes('const queuedFactory = this.queuedPromiseFactory;'),
    'Expected esbuild bundle to include patched Throttler.queue',
  );

  const tmpStorage = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-cache-log-'));
  const userDataDir = path.join(tmpStorage, 'agent-host-data');
  fs.mkdirSync(userDataDir, { recursive: true });
  fs.writeFileSync(
    path.join(userDataDir, 'antigravity-model-cache.json'),
    JSON.stringify({
      version: 1,
      updatedAt: Date.now(),
      currentModelId: 'gemini-4-carbon-medium',
      models: [
        { modelId: 'gemini-4-carbon-medium', name: 'Gemini 4 Carbon (Medium)' },
        { modelId: 'gemini-4-carbon-high', name: 'Gemini 4 Carbon (High)' },
        { modelId: 'claude-sonnet-4-medium', name: 'Claude Sonnet 4 (Medium)' },
      ],
      modes: [
        { id: 'default', name: 'Default' },
        { id: 'auto', name: 'Auto' },
        { id: 'plan', name: 'Plan' },
      ],
      currentModeId: 'auto',
    }),
  );

  configuredPort = await getFreePort();
  const mgr = new AntigravityAgentHostManager(createMockContext(tmpStorage), createMockOutput([]));
  try {
    const status = await mgr.start();
    assert.equal(status.running, true);

    // Connect over AHP and probe a missing resource + check initialized models immediately.
    const ws = new WebSocket(`ws://${status.address}?tkn=${encodeURIComponent(status.connectionToken)}`);
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true });
      ws.addEventListener('error', reject, { once: true });
    });

    const rpc = (id, method, params) =>
      new Promise((resolve) => {
        const onMsg = (ev) => {
          const msg = JSON.parse(String(ev.data));
          if (msg.id === id) {
            ws.removeEventListener('message', onMsg);
            resolve(msg);
          }
        };
        ws.addEventListener('message', onMsg);
        ws.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
      });

    try {
      await rpc(1, 'initialize', { protocolVersions: ['1.1.0'], clientId: 'unit-cache-client' });
      const missingResp = await rpc(2, 'resourceResolve', {
        channel: 'ahp-root://',
        uri: `file://${path.join(tmpStorage, 'definitely-missing-probe.json')}`,
      });
      assert.equal(missingResp.error?.code, -32008, 'Expected -32008 Resource not found response');
    } finally {
      ws.close();
    }

    await new Promise((r) => setTimeout(r, 250));
    const logContent = fs.readFileSync(mgr.agentHostLogPath, 'utf8');
    assert.match(
      logContent,
      /\[Antigravity\] Seeded 2 cached models \(default=gemini-4-carbon-medium\)/,
      `Expected cached model seed log, got:\n${logContent}`,
    );
    assert.doesNotMatch(
      logContent,
      /promiseFactory is not a function/,
      `Expected zero Throttler unhandled rejections, got:\n${logContent}`,
    );
    assert.doesNotMatch(
      logContent,
      /definitely-missing-probe\.json/,
      `Expected Resource not found probe to be suppressed from agent-host.log, got:\n${logContent}`,
    );
  } finally {
    const pid = mgr.status.pid;
    mgr.dispose();
    if (pid) await waitForPidExit(pid, 5_000);
    fs.rmSync(tmpStorage, { recursive: true, force: true });
  }
});

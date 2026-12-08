import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import Module from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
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
const registeredHosts = [];
const mockVscode = {
  workspace: {
    getConfiguration(section) {
      assert.equal(section, 'antigravityAgent');
      return {
        get(key, defaultValue) {
          if (key === 'port') return configuredPort;
          return defaultValue;
        },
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
  return origLoad.call(this, request, parent, isMain);
};

const require = Module.createRequire(import.meta.url);
const {
  AntigravityAgentHostManager,
  acquireStartupLock,
  canConnectTcp,
  isPidAlive,
  waitForPidExit,
} = require(path.join(repoRoot, 'out', 'agentHostManager.js'));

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

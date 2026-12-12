import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import readline from 'node:readline';
import test from 'node:test';
import * as esbuild from 'esbuild';
import {
  AGENT_HOST_OVERLAY_SRC,
  REPO_ROOT as repoRoot,
  createVscodeSourceOverlayPlugin,
  ensureVscodeSourceRoot,
} from '../scripts/vscode-source.mjs';

const vscodeRoot = ensureVscodeSourceRoot();
const vscodeSrcDir = path.join(vscodeRoot, 'src');
const overlayPlugin = createVscodeSourceOverlayPlugin(AGENT_HOST_OVERLAY_SRC, vscodeSrcDir);
const bridgeSource = path.join(
  AGENT_HOST_OVERLAY_SRC,
  'vs',
  'platform',
  'agentHost',
  'node',
  'antigravity',
  'antigravityClientToolBridge.ts',
);
const builtMcpBridgeScript = path.join(
  repoRoot,
  'out',
  'agent-host',
  'vs',
  'platform',
  'agentHost',
  'node',
  'antigravityMcpBridge.js',
);

async function loadBundledModule(entryPoint) {
  const result = await esbuild.build({
    entryPoints: [entryPoint],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node',
    target: 'node22',
    plugins: [overlayPlugin],
    logLevel: 'silent',
  });
  const code = result.outputFiles[0].text;
  return import(`data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`);
}

const {
  AntigravityClientToolBridge,
  isBridgedVsCodeToolName,
  stripVsCodeMcpPrefix,
} = await loadBundledModule(bridgeSource);

const noopLogService = {
  trace() {},
  debug() {},
  info() {},
  warn() {},
  error() {},
};

function spawnMcpShim(env) {
  const child = spawn(process.execPath, [builtMcpBridgeScript], {
    env: { ...process.env, ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let nextId = 1;
  const pending = new Map();
  const notifications = [];
  const notifWaiters = [];

  const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    const msg = JSON.parse(trimmed);
    if (msg.id !== undefined && msg.id !== null && pending.has(msg.id)) {
      const p = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) p.reject(new Error(JSON.stringify(msg.error)));
      else p.resolve(msg.result);
    } else if (msg.method) {
      notifications.push(msg);
      for (let i = notifWaiters.length - 1; i >= 0; i--) {
        if (notifWaiters[i].predicate(msg)) {
          const [waiter] = notifWaiters.splice(i, 1);
          waiter.resolve(msg);
        }
      }
    }
  });

  return {
    notifications,
    rpc(method, params = {}) {
      const id = nextId++;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      });
    },
    notify(method, params = {}) {
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
    },
    waitForNotification(predicate, timeoutMs = 5_000) {
      const existing = notifications.find(predicate);
      if (existing) {
        return Promise.resolve(existing);
      }
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new Error(`Timed out waiting for MCP notification (seen=${JSON.stringify(notifications)})`));
        }, timeoutMs);
        notifWaiters.push({
          predicate,
          resolve: (msg) => {
            clearTimeout(timer);
            resolve(msg);
          },
        });
      });
    },
    async close() {
      child.stdin.end();
      await new Promise((resolve) => {
        if (child.exitCode !== null) resolve();
        else child.once('exit', resolve);
      });
    },
  };
}

test('isBridgedVsCodeToolName and stripVsCodeMcpPrefix handle both plain and hash-disambiguated names', () => {
  assert.equal(isBridgedVsCodeToolName('mcp_vscode_openBrowserPage'), true);
  assert.equal(isBridgedVsCodeToolName('mcp_vscode_623677e9_openBrowserPage'), true);
  assert.equal(isBridgedVsCodeToolName('run_command'), false);
  assert.equal(isBridgedVsCodeToolName(undefined), false);

  assert.equal(stripVsCodeMcpPrefix('mcp_vscode_openBrowserPage'), 'openBrowserPage');
  assert.equal(stripVsCodeMcpPrefix('mcp_vscode_623677e9_openBrowserPage'), 'openBrowserPage');
  assert.equal(stripVsCodeMcpPrefix('mcp_vscode_2d073c11_runPlaywrightCode'), 'runPlaywrightCode');
  assert.equal(stripVsCodeMcpPrefix('read_file'), 'read_file');
});

test('AntigravityClientToolBridge + antigravityMcpBridge push notifications/tools/list_changed when tools update live', async () => {
  const sessionKey = 'ahp-chat:/bridge-live-test';
  let currentTools = [];
  const invoked = [];

  const bridge = new AntigravityClientToolBridge(
    {
      listTools: (key) => (key === sessionKey ? currentTools : []),
      invokeTool: async (key, name, args) => {
        invoked.push({ key, name, args });
        return {
          success: true,
          content: [{ type: 'text', text: `opened:${args.url}` }],
        };
      },
    },
    noopLogService,
  );

  await bridge.start();
  globalThis._VSCODE_FILE_ROOT = path.join(repoRoot, 'out', 'agent-host');
  const spec = bridge.buildMcpServerSpec(sessionKey);
  assert.ok(spec, 'Expected buildMcpServerSpec to locate bundled antigravityMcpBridge.js');
  const envMap = Object.fromEntries(spec.env.map((e) => [e.name, e.value]));
  assert.equal(envMap.ELECTRON_RUN_AS_NODE, '1', 'Expected ELECTRON_RUN_AS_NODE=1 in MCP spec env');

  const shim = spawnMcpShim(envMap);
  try {
    // 1. Initialize: shim must advertise tools.listChanged = true.
    const init = await shim.rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '0.1' } });
    assert.equal(init.capabilities?.tools?.listChanged, true, 'Expected MCP bridge to advertise capabilities.tools.listChanged=true');
    shim.notify('notifications/initialized');

    // 2. Initial tools/list while VS Code activeClient has 0 tools.
    const list0 = await shim.rpc('tools/list');
    assert.deepEqual(list0.tools, []);

    // 3. VS Code delivers browser tools after startup -> bridge notifies shim -> shim emits notifications/tools/list_changed!
    currentTools = [
      {
        name: 'openBrowserPage',
        description: 'Open URL in VS Code Integrated Browser',
        inputSchema: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] },
      },
    ];
    const notifPromise = shim.waitForNotification((m) => m.method === 'notifications/tools/list_changed');
    bridge.notifyToolsChanged(sessionKey);
    const notif = await notifPromise;
    assert.equal(notif.method, 'notifications/tools/list_changed');

    // 4. Subsequent tools/list returns the newly registered browser tool.
    const list1 = await shim.rpc('tools/list');
    assert.equal(list1.tools.length, 1);
    assert.equal(list1.tools[0].name, 'openBrowserPage');

    // 5. tools/call dispatches through the bridge and returns MCP text result.
    const callRes = await shim.rpc('tools/call', {
      name: 'openBrowserPage',
      arguments: { url: 'http://127.0.0.1:4010/' },
    });
    assert.equal(callRes.isError, undefined);
    assert.deepEqual(callRes.content, [{ type: 'text', text: 'opened:http://127.0.0.1:4010/' }]);
    assert.deepEqual(invoked, [{ key: sessionKey, name: 'openBrowserPage', args: { url: 'http://127.0.0.1:4010/' } }]);
  } finally {
    await shim.close();
    bridge.dispose();
  }
});

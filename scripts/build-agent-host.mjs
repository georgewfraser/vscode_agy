import * as esbuild from 'esbuild';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const vscodeRoot = path.resolve(process.env.VSCODE_SOURCE_ROOT ?? path.join(repoRoot, '..', 'vscode'));
const outBase = path.join(repoRoot, 'out', 'agent-host');
const nodeOutDir = path.join(outBase, 'vs', 'platform', 'agentHost', 'node');

if (!fs.existsSync(path.join(vscodeRoot, 'src', 'vs', 'platform', 'agentHost', 'node', 'antigravityAgentHostServerMain.ts'))) {
  console.error(`Expected VS Code fork at ${vscodeRoot} with antigravityAgentHostServerMain.ts`);
  process.exit(1);
}

const SQLITE3_SHIM = `
import * as fs from 'node:fs';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

function normalizeParam(v) {
  if (v === undefined || v === null) return null;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (v instanceof Uint8Array || Buffer.isBuffer(v)) return v;
  if (typeof v === 'string' || typeof v === 'number' || typeof v === 'bigint') return v;
  return String(v);
}

function normalizeParams(params) {
  if (params === undefined || params === null) return [];
  if (Array.isArray(params)) return params.map(normalizeParam);
  if (typeof params === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(params)) {
      out[k] = normalizeParam(v);
    }
    return [out];
  }
  return [normalizeParam(params)];
}

function normalizeRow(row) {
  if (!row || typeof row !== 'object') return row;
  const out = {};
  for (const [k, v] of Object.entries(row)) {
    if (v instanceof Uint8Array && !Buffer.isBuffer(v)) {
      out[k] = Buffer.from(v.buffer, v.byteOffset, v.byteLength);
    } else {
      out[k] = v;
    }
  }
  return out;
}

class Database {
  constructor(filename, modeOrCb, maybeCb) {
    const cb = typeof modeOrCb === 'function' ? modeOrCb : maybeCb;
    try {
      if (filename && filename !== ':memory:' && !filename.startsWith('file:')) {
        fs.mkdirSync(path.dirname(filename), { recursive: true });
      }
      this._db = new DatabaseSync(filename);
      if (cb) queueMicrotask(() => cb.call(this, null));
    } catch (err) {
      if (cb) queueMicrotask(() => cb.call(this, err));
      else throw err;
    }
  }

  serialize(cb) {
    if (cb) cb();
    return this;
  }

  parallelize(cb) {
    if (cb) cb();
    return this;
  }

  configure() {
    return this;
  }

  exec(sql, cb) {
    try {
      this._db.exec(sql);
      if (cb) queueMicrotask(() => cb.call(this, null));
    } catch (err) {
      if (cb) queueMicrotask(() => cb.call(this, err));
      else throw err;
    }
    return this;
  }

  run(sql, paramsOrCb, maybeCb) {
    const hasParams = typeof paramsOrCb !== 'function' && paramsOrCb !== undefined;
    const params = hasParams ? normalizeParams(paramsOrCb) : [];
    const cb = typeof paramsOrCb === 'function' ? paramsOrCb : maybeCb;
    try {
      const stmt = this._db.prepare(sql);
      const res = stmt.run(...params);
      const ctx = {
        changes: Number(res.changes ?? 0),
        lastID: Number(res.lastInsertRowid ?? 0),
      };
      if (cb) queueMicrotask(() => cb.call(ctx, null));
    } catch (err) {
      if (cb) queueMicrotask(() => cb.call({ changes: 0, lastID: 0 }, err));
      else throw err;
    }
    return this;
  }

  get(sql, paramsOrCb, maybeCb) {
    const hasParams = typeof paramsOrCb !== 'function' && paramsOrCb !== undefined;
    const params = hasParams ? normalizeParams(paramsOrCb) : [];
    const cb = typeof paramsOrCb === 'function' ? paramsOrCb : maybeCb;
    try {
      const stmt = this._db.prepare(sql);
      const row = stmt.get(...params);
      const normalized = row === undefined ? undefined : normalizeRow(row);
      if (cb) queueMicrotask(() => cb.call(this, null, normalized));
    } catch (err) {
      if (cb) queueMicrotask(() => cb.call(this, err));
      else throw err;
    }
    return this;
  }

  all(sql, paramsOrCb, maybeCb) {
    const hasParams = typeof paramsOrCb !== 'function' && paramsOrCb !== undefined;
    const params = hasParams ? normalizeParams(paramsOrCb) : [];
    const cb = typeof paramsOrCb === 'function' ? paramsOrCb : maybeCb;
    try {
      const stmt = this._db.prepare(sql);
      const rows = stmt.all(...params).map(normalizeRow);
      if (cb) queueMicrotask(() => cb.call(this, null, rows));
    } catch (err) {
      if (cb) queueMicrotask(() => cb.call(this, err));
      else throw err;
    }
    return this;
  }

  close(cb) {
    try {
      this._db?.close();
      if (cb) queueMicrotask(() => cb.call(this, null));
    } catch (err) {
      if (cb) queueMicrotask(() => cb.call(this, err));
      else throw err;
    }
    return this;
  }
}

export { Database };
export default { Database };
`;

const FS_COPYFILE_SHIM = `
import { cp } from 'node:fs/promises';
export { cp };
export default { cp };
`;

const PROXY_AGENT_SHIM = `
export const LogLevel = { Trace: 0, Debug: 1, Info: 2, Warning: 3, Error: 4, Critical: 5, Off: 6 };
export const ProxySupportSetting = { Off: 'off', On: 'on', Fallback: 'fallback', Override: 'override' };
export function createProxyResolver() { return async () => undefined; }
export function createProxyAuthorizationLookup() { return async () => undefined; }
export function createFetchPatch() { return (fn) => fn; }
export function createWebSocketPatch() { return (ws) => ws; }
export async function loadSystemCertificates() { return []; }
export function resetCaches() {}
export default { LogLevel, ProxySupportSetting, createProxyResolver, createProxyAuthorizationLookup, createFetchPatch, createWebSocketPatch, loadSystemCertificates, resetCaches };
`;

const COPILOT_API_SHIM = `
export class CAPIClient {}
export const RequestType = {};
export default { CAPIClient, RequestType };
`;

const COPILOT_SDK_SHIM = `
export class CopilotClient {}
export class RuntimeConnection {}
export class CopilotRequestHandler {}
export function createAttributedResult(x) { return x; }
export function createAttributedPermissionResult(x) { return x; }
export default { CopilotClient, RuntimeConnection, CopilotRequestHandler, createAttributedResult, createAttributedPermissionResult };
`;

const SPDLOG_SHIM = `
function makeLogger() {
  return {
    trace() {},
    debug() {},
    info(msg) {
      if (typeof msg === 'string' && msg.includes('[Antigravity]')) {
        process.stderr.write(msg + '\\n');
      }
    },
    warn(msg) {
      if (typeof msg === 'string') {
        process.stderr.write('[warn] ' + msg + '\\n');
      }
    },
    error(msg) {
      if (typeof msg === 'string') {
        // VS Code's ProtocolServer logs routine 404 probes for optional customization files
        // (.vscode/tasks.json, .claude, .cursorrules, .mcp.json, etc.) at error level.
        if (msg.includes('[ProtocolServer]') && msg.includes('Resource not found:')) {
          return;
        }
        process.stderr.write('[error] ' + msg + '\\n');
      }
    },
    critical(msg) {
      if (typeof msg === 'string') {
        process.stderr.write('[critical] ' + msg + '\\n');
      }
    },
    setLevel() {}, setPattern() {}, clearFormatters() {}, flush() {}, drop() {},
  };
}
export function setFlushOn() {}
export async function createRotatingLogger() { return makeLogger(); }
export async function createAsyncRotatingLogger() { return makeLogger(); }
export default { setFlushOn, createRotatingLogger, createAsyncRotatingLogger };
`;

const PARCEL_WATCHER_SHIM = `
import * as fs from 'node:fs';
import * as path from 'node:path';

export async function subscribe(dir, cb) {
  let watcher;
  try {
    watcher = fs.watch(dir, { recursive: true }, (eventType, filename) => {
      if (!filename) return;
      const fullPath = path.join(dir, filename.toString());
      let type = 'update';
      if (eventType === 'rename') {
        type = fs.existsSync(fullPath) ? 'create' : 'delete';
      }
      try {
        cb(null, [{ path: fullPath, type }]);
      } catch {
        // ignore callback errors
      }
    });
    watcher.on('error', (err) => {
      try { cb(err, []); } catch { /* ignore */ }
    });
  } catch (err) {
    throw err;
  }
  return {
    async unsubscribe() {
      try { watcher?.close(); } catch { /* ignore */ }
    },
  };
}
export default { subscribe };
`;

const HOST_APP_PACKAGE_LOADER = `
import * as __path from 'node:path';
import { createRequire as __createHostRequire } from 'node:module';

function __loadFromHostApp(pkgName) {
  const req = __createHostRequire(import.meta.url);
  const candidates = [];
  const appRoot = process.env.ANTIGRAVITY_VSCODE_APP_ROOT;
  if (appRoot) {
    candidates.push(
      __path.join(appRoot, 'node_modules.asar', pkgName),
      __path.join(appRoot, 'node_modules', pkgName),
      __path.join(appRoot, 'node_modules.asar.unpacked', pkgName),
    );
  }
  const injected = process.env.VSCODE_DEV_INJECT_NODE_MODULE_LOOKUP_PATH;
  if (injected) {
    candidates.push(
      __path.join(__path.dirname(injected), 'node_modules.asar', pkgName),
      __path.join(injected, pkgName),
    );
  }
  candidates.push(pkgName);
  let lastErr;
  for (const candidate of candidates) {
    try {
      return req(candidate);
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr ?? new Error(\`Cannot find package '\${pkgName}'\`);
}
`;

const NODE_PTY_SHIM = `
${HOST_APP_PACKAGE_LOADER}
const mod = __loadFromHostApp('node-pty');
export const spawn = mod.spawn;
export const fork = mod.fork;
export const createTerminal = mod.createTerminal;
export const open = mod.open;
export const native = mod.native;
export default mod;
`;

const TREE_SITTER_WASM_SHIM = `
${HOST_APP_PACKAGE_LOADER}
const mod = __loadFromHostApp('@vscode/tree-sitter-wasm');
export const Parser = mod.Parser;
export const Language = mod.Language;
export const Query = mod.Query;
export const Tree = mod.Tree;
export const Node = mod.Node;
export const TreeCursor = mod.TreeCursor;
export const LookaheadIterator = mod.LookaheadIterator;
export const CaptureQuantifier = mod.CaptureQuantifier;
export const LANGUAGE_VERSION = mod.LANGUAGE_VERSION;
export const MIN_COMPATIBLE_VERSION = mod.MIN_COMPATIBLE_VERSION;
export default mod;
`;

const VIRTUAL_SHIMS = new Map([
  ['@vscode/sqlite3', SQLITE3_SHIM],
  ['@vscode/fs-copyfile', FS_COPYFILE_SHIM],
  ['@vscode/proxy-agent', PROXY_AGENT_SHIM],
  ['@vscode/copilot-api', COPILOT_API_SHIM],
  ['@microsoft/copilot-sdk', COPILOT_SDK_SHIM],
  ['@vscode/spdlog', SPDLOG_SHIM],
  ['@parcel/watcher', PARCEL_WATCHER_SHIM],
  ['node-pty', NODE_PTY_SHIM],
  ['@vscode/tree-sitter-wasm', TREE_SITTER_WASM_SHIM],
]);

const OPTIONAL_EXTERNALS = [
  '@anthropic-ai/claude-agent-sdk',
  '@anthropic-ai/sdk',
  '@hpke/core',
  '@microsoft/1ds-core-js',
  '@microsoft/1ds-post-js',
  '@vscode/deviceid',
  '@vscode/ripgrep-universal',
  '@vscode/windows-registry',
  'http-proxy-agent',
  'https-proxy-agent',
  'kerberos',
  'libsodium-wrappers',
  'electron',
  'zod',
];

const shimsPlugin = {
  name: 'antigravity-agent-host-shims',
  setup(build) {
    build.onResolve(
      { filter: /^(@vscode\/(sqlite3|fs-copyfile|proxy-agent|copilot-api|spdlog|tree-sitter-wasm)|@microsoft\/copilot-sdk|@parcel\/watcher|node-pty)$/ },
      (args) => ({
        path: args.path,
        namespace: 'agy-shim',
      }),
    );
    build.onLoad({ filter: /.*/, namespace: 'agy-shim' }, (args) => ({
      contents: VIRTUAL_SHIMS.get(args.path) ?? 'export default {};',
      loader: 'js',
    }));
  },
};

/**
 * Patches an upstream VS Code `Throttler.queue` re-entrancy race in `vs/base/common/async.ts`
 * without editing upstream VS Code source: `onComplete` called `this.queue(this.queuedPromiseFactory!)`
 * before clearing `this.queuedPromiseFactory = null`, which clobbered the factory whenever
 * another task acquired `activePromise` before `onComplete` ran, causing unhandled
 * `TypeError: promiseFactory is not a function` rejections.
 */
const throttlerPatchPlugin = {
  name: 'antigravity-throttler-race-patch',
  setup(build) {
    build.onLoad({ filter: /[\\/]vs[\\/]base[\\/]common[\\/]async\.ts$/ }, async (args) => {
      const source = await fs.promises.readFile(args.path, 'utf8');
      const target = /const result = this\.queue\(this\.queuedPromiseFactory!\);\s*this\.queuedPromiseFactory = null;/;
      if (target.test(source)) {
        const patched = source.replace(
          target,
          [
            'const queuedFactory = this.queuedPromiseFactory;',
            '\t\t\t\t\tthis.queuedPromiseFactory = null;',
            '\t\t\t\t\tif (!queuedFactory) {',
            '\t\t\t\t\t\treturn;',
            '\t\t\t\t\t}',
            '\t\t\t\t\tconst result = this.queue(queuedFactory);',
          ].join('\n'),
        );
        return { contents: patched, loader: 'ts' };
      }
      if (!source.includes('const queuedFactory = this.queuedPromiseFactory')) {
        throw new Error(`Expected Throttler.queue pattern not found in ${args.path}`);
      }
      return { contents: source, loader: 'ts' };
    });
  },
};

const watcherOutDir = path.join(outBase, 'vs', 'platform', 'files', 'node', 'watcher');
fs.mkdirSync(nodeOutDir, { recursive: true });
fs.mkdirSync(watcherOutDir, { recursive: true });
fs.writeFileSync(path.join(outBase, 'package.json'), JSON.stringify({ type: 'module' }, null, 2) + '\n');
fs.writeFileSync(
  path.join(outBase, 'bootstrap-fork.js'),
  `import * as path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
const root = path.dirname(fileURLToPath(import.meta.url));
globalThis._VSCODE_FILE_ROOT = root;
const entry = process.env.VSCODE_ESM_ENTRYPOINT;
if (entry) {
  await import(pathToFileURL(path.join(root, entry + '.js')).href);
}
`,
);

const banner = {
  js: `import { createRequire as __agyCreateRequire } from 'node:module'; const require = __agyCreateRequire(import.meta.url);`,
};

async function buildAll() {
  const sharedOptions = {
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    sourcemap: true,
    tsconfigRaw: {
      compilerOptions: {
        useDefineForClassFields: false,
        experimentalDecorators: true,
      },
    },
    nodePaths: [path.join(repoRoot, 'node_modules')],
    external: OPTIONAL_EXTERNALS,
    plugins: [shimsPlugin, throttlerPatchPlugin],
    banner,
    logLevel: 'info',
  };

  await Promise.all([
    esbuild.build({
      ...sharedOptions,
      entryPoints: [path.join(vscodeRoot, 'src', 'vs', 'platform', 'agentHost', 'node', 'antigravityAgentHostServerMain.ts')],
      outfile: path.join(nodeOutDir, 'antigravityAgentHostServerMain.js'),
    }),
    esbuild.build({
      ...sharedOptions,
      entryPoints: [path.join(vscodeRoot, 'src', 'vs', 'platform', 'agentHost', 'node', 'diffWorkerMain.ts')],
      outfile: path.join(nodeOutDir, 'diffWorkerMain.js'),
    }),
    esbuild.build({
      ...sharedOptions,
      entryPoints: [path.join(vscodeRoot, 'src', 'vs', 'platform', 'agentHost', 'node', 'antigravity', 'antigravityMcpBridge.ts')],
      outfile: path.join(nodeOutDir, 'antigravityMcpBridge.js'),
    }),
    esbuild.build({
      ...sharedOptions,
      entryPoints: [path.join(vscodeRoot, 'src', 'vs', 'platform', 'files', 'node', 'watcher', 'watcherMain.ts')],
      outfile: path.join(watcherOutDir, 'watcherMain.js'),
    }),
  ]);

  // Mirror our TypeScript Server dedup plugin into node_modules/ so tsserver
  // resolves it via --pluginProbeLocations <extensionRoot>.
  const tsPluginSrc = path.join(repoRoot, 'ts-plugin', 'antigravity-ts-dedup-plugin');
  const tsPluginDest = path.join(repoRoot, 'node_modules', 'antigravity-ts-dedup-plugin');
  if (fs.existsSync(tsPluginSrc)) {
    fs.mkdirSync(tsPluginDest, { recursive: true });
    for (const file of fs.readdirSync(tsPluginSrc)) {
      fs.copyFileSync(path.join(tsPluginSrc, file), path.join(tsPluginDest, file));
    }
  }
}

buildAll().catch((err) => {
  console.error(err);
  process.exit(1);
});

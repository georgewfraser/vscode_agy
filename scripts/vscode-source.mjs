import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(__dirname, '..');
export const AGENT_HOST_OVERLAY_SRC = path.join(REPO_ROOT, 'agent-host', 'src');

export const VSCODE_REPO_URL = process.env.VSCODE_SOURCE_REPO ?? 'https://github.com/microsoft/vscode.git';
export const VSCODE_COMMIT = '7028aac972da9ddc38ee73d753375cd4efe2f7c2';

const SENTINEL_REL = path.join('src', 'vs', 'platform', 'agentHost', 'node', 'agentHostBootstrap.ts');
const REV_MARKER = '.vscode-rev';

const SPARSE_PATHS = [
  '/package.json',
  '/src/vs/amdX.ts',
  '/src/vs/nls.ts',
  '/src/vs/nls.messages.ts',
  '/src/vs/base/',
  '/src/vs/editor/common/',
  '/src/vs/platform/',
];

function isValidVscodeRoot(dir) {
  return (
    fs.existsSync(path.join(dir, 'package.json')) &&
    fs.existsSync(path.join(dir, SENTINEL_REL))
  );
}

function readCachedRev(dir) {
  try {
    return fs.readFileSync(path.join(dir, REV_MARKER), 'utf8').trim();
  } catch {
    return undefined;
  }
}

function runGit(cwd, args, stdio = 'pipe') {
  execFileSync('git', args, { cwd, stdio });
}

/**
 * Ensures an unmodified upstream `microsoft/vscode` source tree at `VSCODE_COMMIT`
 * is available locally for esbuild bundling.
 *
 * - Honors `VSCODE_SOURCE_ROOT` when explicitly set by a developer.
 * - Otherwise auto-fetches a sparse shallow checkout into `.cache/vscode-src`
 *   (only the `src/vs/{base,editor/common,platform}` subset needed by Agent Host)
 *   so `git clone && npm install && npm run compile` works standalone on any machine.
 */
export function ensureVscodeSourceRoot() {
  if (process.env.VSCODE_SOURCE_ROOT) {
    const explicit = path.resolve(process.env.VSCODE_SOURCE_ROOT);
    if (!isValidVscodeRoot(explicit)) {
      throw new Error(
        `VSCODE_SOURCE_ROOT=${explicit} does not contain ${SENTINEL_REL}`,
      );
    }
    return explicit;
  }

  const cacheBase = path.join(REPO_ROOT, '.cache');
  const cacheDir = path.join(cacheBase, 'vscode-src');
  if (readCachedRev(cacheDir) === VSCODE_COMMIT && isValidVscodeRoot(cacheDir)) {
    return cacheDir;
  }

  fs.mkdirSync(cacheBase, { recursive: true });
  const tmpDir = path.join(cacheBase, `vscode-src.tmp-${process.pid}-${Date.now()}`);
  console.log(
    `[build:agent-host] Fetching pinned upstream microsoft/vscode@${VSCODE_COMMIT.slice(0, 12)} (sparse checkout into .cache/vscode-src)...`,
  );

  try {
    fs.mkdirSync(tmpDir, { recursive: true });
    runGit(tmpDir, ['init', '-q']);
    runGit(tmpDir, ['remote', 'add', 'origin', VSCODE_REPO_URL]);
    runGit(tmpDir, ['sparse-checkout', 'init', '--no-cone']);
    runGit(tmpDir, ['sparse-checkout', 'set', ...SPARSE_PATHS]);

    try {
      runGit(tmpDir, ['fetch', '--depth=1', '--filter=blob:none', 'origin', VSCODE_COMMIT], 'inherit');
    } catch {
      // Fallback for older git clients or proxies that do not support partial clone filters.
      runGit(tmpDir, ['fetch', '--depth=1', 'origin', VSCODE_COMMIT], 'inherit');
    }

    runGit(tmpDir, ['checkout', '-q', '--detach', 'FETCH_HEAD']);
    if (!isValidVscodeRoot(tmpDir)) {
      throw new Error(`Fetched microsoft/vscode@${VSCODE_COMMIT} is missing ${SENTINEL_REL}`);
    }
    fs.writeFileSync(path.join(tmpDir, REV_MARKER), `${VSCODE_COMMIT}\n`, 'utf8');

    // Swap atomically into `.cache/vscode-src` (handling concurrent builds safely).
    if (readCachedRev(cacheDir) === VSCODE_COMMIT && isValidVscodeRoot(cacheDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      return cacheDir;
    }
    if (fs.existsSync(cacheDir)) {
      fs.rmSync(cacheDir, { recursive: true, force: true });
    }
    try {
      fs.renameSync(tmpDir, cacheDir);
    } catch (renameErr) {
      if (readCachedRev(cacheDir) === VSCODE_COMMIT && isValidVscodeRoot(cacheDir)) {
        fs.rmSync(tmpDir, { recursive: true, force: true });
        return cacheDir;
      }
      throw renameErr;
    }
    return cacheDir;
  } catch (err) {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    throw err;
  }
}

function resolveWithTsFallback(candidatePath) {
  const candidates = [];
  if (candidatePath.endsWith('.js')) {
    const stem = candidatePath.slice(0, -3);
    candidates.push(`${stem}.ts`, candidatePath, `${stem}.mts`, `${stem}.mjs`);
  } else if (candidatePath.endsWith('.mjs')) {
    const stem = candidatePath.slice(0, -4);
    candidates.push(`${stem}.mts`, candidatePath);
  } else {
    candidates.push(
      candidatePath,
      `${candidatePath}.ts`,
      `${candidatePath}.js`,
      `${candidatePath}.json`,
      path.join(candidatePath, 'index.ts'),
      path.join(candidatePath, 'index.js'),
    );
  }
  for (const c of candidates) {
    try {
      if (fs.statSync(c).isFile()) {
        return c;
      }
    } catch {
      // continue
    }
  }
  return undefined;
}

function isInsideDir(parentDir, targetPath) {
  const rel = path.relative(parentDir, targetPath);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * esbuild plugin that overlays Antigravity's files in `agent-host/src/` on top of
 * upstream `microsoft/vscode/src/` so relative imports (`../../../base/common/uri.js`,
 * `../agentHostBootstrap.js`, `./antigravity/antigravityAgent.js`, etc.) resolve cleanly
 * without modifying or copying any upstream VS Code files.
 */
export function createVscodeSourceOverlayPlugin(overlaySrcDir, vscodeSrcDir) {
  const resolvedOverlay = path.resolve(overlaySrcDir);
  const resolvedVscode = path.resolve(vscodeSrcDir);

  return {
    name: 'antigravity-vscode-source-overlay',
    setup(build) {
      build.onResolve({ filter: /^\.\.?(?:[\\/]|$)/ }, (args) => {
        if (!args.resolveDir || !isInsideDir(resolvedOverlay, args.resolveDir)) {
          return undefined;
        }
        const rawTarget = path.resolve(args.resolveDir, args.path);
        const relFromOverlay = path.relative(resolvedOverlay, rawTarget);
        if (relFromOverlay.startsWith('..') || path.isAbsolute(relFromOverlay)) {
          return undefined;
        }

        const overlayHit = resolveWithTsFallback(path.join(resolvedOverlay, relFromOverlay));
        if (overlayHit) {
          return { path: overlayHit };
        }
        const vscodeHit = resolveWithTsFallback(path.join(resolvedVscode, relFromOverlay));
        if (vscodeHit) {
          return { path: vscodeHit };
        }
        return undefined;
      });
    },
  };
}

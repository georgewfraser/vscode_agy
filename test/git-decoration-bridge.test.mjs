import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import Module from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

class MockEventEmitter {
  constructor() {
    this._listeners = [];
    this.event = (listener) => {
      this._listeners.push(listener);
      return {
        dispose: () => {
          const idx = this._listeners.indexOf(listener);
          if (idx >= 0) this._listeners.splice(idx, 1);
        },
      };
    };
  }
  fire(value) {
    for (const fn of [...this._listeners]) fn(value);
  }
  dispose() {
    this._listeners.length = 0;
  }
}

class MockThemeColor {
  constructor(id) {
    this.id = id;
  }
}

class MockFileDecoration {
  constructor(badge, tooltip, color) {
    this.badge = badge;
    this.tooltip = tooltip;
    this.color = color;
    this.propagate = undefined;
  }
}

const registeredProviders = [];
const createdSourceControls = [];
const registeredContentProviders = new Map();
const mockVscode = {
  EventEmitter: MockEventEmitter,
  ThemeColor: MockThemeColor,
  FileDecoration: MockFileDecoration,
  Uri: {
    from(components) {
      return {
        scheme: components.scheme,
        authority: components.authority ?? '',
        path: components.path ?? '',
        query: components.query ?? '',
        toString() {
          return `${this.scheme}://${this.authority}${this.path}${this.query ? `?${this.query}` : ''}`;
        },
      };
    },
  },
  scm: {
    createSourceControl(id, label) {
      const sc = {
        id,
        label,
        quickDiffProvider: undefined,
        disposed: false,
        dispose() {
          this.disposed = true;
          const idx = createdSourceControls.indexOf(sc);
          if (idx >= 0) createdSourceControls.splice(idx, 1);
        },
      };
      createdSourceControls.push(sc);
      return sc;
    },
  },
  window: {
    state: { focused: true },
    registerFileDecorationProvider(provider) {
      registeredProviders.push(provider);
      return {
        dispose() {
          const idx = registeredProviders.indexOf(provider);
          if (idx >= 0) registeredProviders.splice(idx, 1);
        },
      };
    },
    onDidChangeWindowState() {
      return { dispose() {} };
    },
  },
  workspace: {
    workspaceFolders: [],
    textDocuments: [],
    registerTextDocumentContentProvider(scheme, provider) {
      registeredContentProviders.set(scheme, provider);
      return {
        dispose() {
          registeredContentProviders.delete(scheme);
        },
      };
    },
    onDidOpenTextDocument() {
      return { dispose() {} };
    },
    onDidSaveTextDocument() {
      return { dispose() {} };
    },
    onDidCreateFiles() {
      return { dispose() {} };
    },
    onDidDeleteFiles() {
      return { dispose() {} };
    },
    onDidRenameFiles() {
      return { dispose() {} };
    },
    onDidChangeWorkspaceFolders() {
      return { dispose() {} };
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
  ANTIGRAVITY_GIT_ORIGINAL_SCHEME,
  AntigravityGitDecorationBridge,
  buildRepoStatusSnapshot,
  lookupDecorationInSnapshot,
  parseGitStatusPorcelainZ,
  shouldIgnoreWorkTreeWatchEvent,
} = require(path.join(repoRoot, 'out', 'gitDecorationBridge.js'));

const token = { isCancellationRequested: false };

function makeAgentHostUri(fsPath, authority = '127.0.0.1__48732') {
  return {
    scheme: 'vscode-agent-host',
    authority,
    path: fsPath,
    query: '_ah=eyJzY2hlbWUiOiJmaWxlIn0',
  };
}

test('parseGitStatusPorcelainZ handles modified, staged, renamed, conflict, and untracked dirs', () => {
  const raw = [
    ' M api_rebuild/tsconfig.json',
    'A  api_rebuild/src/new-staged.ts',
    'R  api_rebuild/src/renamed.ts',
    'api_rebuild/src/old-name.ts',
    'UU api_rebuild/src/conflict.ts',
    ' D api_rebuild/src/deleted.ts',
    '?? api_rebuild/src/components/',
    '?? api_rebuild/src/primitive.ts',
    '',
  ].join('\0');

  const entries = parseGitStatusPorcelainZ(raw);
  assert.deepEqual(entries, [
    { indexStatus: ' ', workTreeStatus: 'M', relPath: 'api_rebuild/tsconfig.json', isDirectory: false },
    { indexStatus: 'A', workTreeStatus: ' ', relPath: 'api_rebuild/src/new-staged.ts', isDirectory: false },
    {
      indexStatus: 'R',
      workTreeStatus: ' ',
      relPath: 'api_rebuild/src/renamed.ts',
      originalRelPath: 'api_rebuild/src/old-name.ts',
      isDirectory: false,
    },
    { indexStatus: 'U', workTreeStatus: 'U', relPath: 'api_rebuild/src/conflict.ts', isDirectory: false },
    { indexStatus: ' ', workTreeStatus: 'D', relPath: 'api_rebuild/src/deleted.ts', isDirectory: false },
    { indexStatus: '?', workTreeStatus: '?', relPath: 'api_rebuild/src/components', isDirectory: true },
    { indexStatus: '?', workTreeStatus: '?', relPath: 'api_rebuild/src/primitive.ts', isDirectory: false },
  ]);
});

test('buildRepoStatusSnapshot propagates highest-priority color to parent folders and inherits untracked dirs', () => {
  const root = '/tmp/fake-repo';
  const raw = [
    ' M api_rebuild/tsconfig.json',
    '?? api_rebuild/src/components/',
    '?? api_rebuild/src/primitive.ts',
    ' D removed_dir/gone.ts',
    '',
  ].join('\0');

  const snap = buildRepoStatusSnapshot(root, raw);

  // Direct modified file
  const mod = lookupDecorationInSnapshot(snap, '/tmp/fake-repo/api_rebuild/tsconfig.json');
  assert.equal(mod?.badge, 'M');
  assert.equal(mod?.colorId, 'gitDecoration.modifiedResourceForeground');

  // Parent folder `api_rebuild` has both modified (priority 2) and untracked (priority 1) -> Modified wins
  const apiDir = lookupDecorationInSnapshot(snap, '/tmp/fake-repo/api_rebuild');
  assert.equal(apiDir?.badge, '•');
  assert.equal(apiDir?.colorId, 'gitDecoration.modifiedResourceForeground');

  // `api_rebuild/src` has only untracked files -> Untracked color
  const srcDir = lookupDecorationInSnapshot(snap, '/tmp/fake-repo/api_rebuild/src');
  assert.equal(srcDir?.badge, '•');
  assert.equal(srcDir?.colorId, 'gitDecoration.untrackedResourceForeground');

  // Untracked dir and files nested inside it both get Untracked (`U`)
  const compDir = lookupDecorationInSnapshot(snap, '/tmp/fake-repo/api_rebuild/src/components');
  assert.equal(compDir?.badge, 'U');
  assert.equal(compDir?.colorId, 'gitDecoration.untrackedResourceForeground');

  const nestedUntracked = lookupDecorationInSnapshot(snap, '/tmp/fake-repo/api_rebuild/src/components/button.ts');
  assert.equal(nestedUntracked?.badge, 'U');
  assert.equal(nestedUntracked?.colorId, 'gitDecoration.untrackedResourceForeground');

  // Deleted file gets D, but does NOT propagate to parent folder
  const del = lookupDecorationInSnapshot(snap, '/tmp/fake-repo/removed_dir/gone.ts');
  assert.equal(del?.badge, 'D');
  assert.equal(lookupDecorationInSnapshot(snap, '/tmp/fake-repo/removed_dir'), undefined);
});

test('AntigravityGitDecorationBridge decorates real git repo files, folders, untracked dirs, ignored paths, and live edits', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-git-decor-'));
  const output = { appendLine() {}, show() {}, dispose() {} };
  const bridge = new AntigravityGitDecorationBridge(output);

  try {
    fs.mkdirSync(path.join(dir, 'api_rebuild', 'src', 'components'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'api_rebuild', 'dist'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.gitignore'), 'dist/\n*.log\n');
    fs.writeFileSync(path.join(dir, 'api_rebuild', 'tsconfig.json'), '{"compilerOptions":{}}\n');
    fs.writeFileSync(path.join(dir, 'api_rebuild', 'src', 'cache.ts'), 'export const cache = 1;\n');

    execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });

    // Create modified, untracked, untracked-dir nested, and gitignored files
    fs.writeFileSync(path.join(dir, 'api_rebuild', 'tsconfig.json'), '{"compilerOptions":{"strict":true}}\n');
    fs.writeFileSync(path.join(dir, 'api_rebuild', 'src', 'primitive.ts'), 'export const p = 1;\n');
    fs.writeFileSync(path.join(dir, 'api_rebuild', 'src', 'components', 'button.ts'), 'export const b = 1;\n');
    fs.writeFileSync(path.join(dir, 'api_rebuild', 'dist', 'bundle.js'), 'console.log(1);\n');

    const authority = '127.0.0.1__48732';
    bridge.start(authority);
    assert.equal(bridge.isActive, true);
    assert.equal(registeredProviders.includes(bridge), true);

    // Must ignore file:// and other authorities
    assert.equal(
      await bridge.provideFileDecoration({ scheme: 'file', authority: '', path: path.join(dir, 'api_rebuild', 'tsconfig.json') }, token),
      undefined,
    );
    assert.equal(
      await bridge.provideFileDecoration(makeAgentHostUri(path.join(dir, 'api_rebuild', 'tsconfig.json'), '127.0.0.1__99999'), token),
      undefined,
    );

    // Modified file
    const modDec = await bridge.provideFileDecoration(
      makeAgentHostUri(path.join(dir, 'api_rebuild', 'tsconfig.json'), authority),
      token,
    );
    assert.equal(modDec?.badge, 'M');
    assert.equal(modDec?.color?.id, 'gitDecoration.modifiedResourceForeground');

    // Parent folder bubbles Modified color
    const parentDec = await bridge.provideFileDecoration(
      makeAgentHostUri(path.join(dir, 'api_rebuild'), authority),
      token,
    );
    assert.equal(parentDec?.badge, '•');
    assert.equal(parentDec?.color?.id, 'gitDecoration.modifiedResourceForeground');

    // Untracked file & nested file inside untracked dir
    const untrackedDec = await bridge.provideFileDecoration(
      makeAgentHostUri(path.join(dir, 'api_rebuild', 'src', 'primitive.ts'), authority),
      token,
    );
    assert.equal(untrackedDec?.badge, 'U');
    assert.equal(untrackedDec?.color?.id, 'gitDecoration.untrackedResourceForeground');

    const nestedDec = await bridge.provideFileDecoration(
      makeAgentHostUri(path.join(dir, 'api_rebuild', 'src', 'components', 'button.ts'), authority),
      token,
    );
    assert.equal(nestedDec?.badge, 'U');
    assert.equal(nestedDec?.color?.id, 'gitDecoration.untrackedResourceForeground');

    // Clean tracked file has no decoration
    const cleanDec = await bridge.provideFileDecoration(
      makeAgentHostUri(path.join(dir, 'api_rebuild', 'src', 'cache.ts'), authority),
      token,
    );
    assert.equal(cleanDec, undefined);

    // Ignored dir and file get dimmed ignoredResourceForeground with no badge
    const ignoredDirDec = await bridge.provideFileDecoration(
      makeAgentHostUri(path.join(dir, 'api_rebuild', 'dist'), authority),
      token,
    );
    assert.equal(ignoredDirDec?.badge, undefined);
    assert.equal(ignoredDirDec?.color?.id, 'gitDecoration.ignoredResourceForeground');

    const ignoredFileDec = await bridge.provideFileDecoration(
      makeAgentHostUri(path.join(dir, 'api_rebuild', 'dist', 'bundle.js'), authority),
      token,
    );
    assert.equal(ignoredFileDec?.badge, undefined);
    assert.equal(ignoredFileDec?.color?.id, 'gitDecoration.ignoredResourceForeground');

    // Live edit on disk + refresh fires onDidChangeFileDecorations and colors newly modified file
    let changeEvents = 0;
    const sub = bridge.onDidChangeFileDecorations(() => {
      changeEvents++;
    });
    fs.writeFileSync(path.join(dir, 'api_rebuild', 'src', 'cache.ts'), 'export const cache = 2;\n');
    await bridge.refreshAll(false);
    sub.dispose();

    assert.equal(changeEvents, 1, 'Expected onDidChangeFileDecorations to fire once when git status changed');
    const nowModDec = await bridge.provideFileDecoration(
      makeAgentHostUri(path.join(dir, 'api_rebuild', 'src', 'cache.ts'), authority),
      token,
    );
    assert.equal(nowModDec?.badge, 'M');
    assert.equal(nowModDec?.color?.id, 'gitDecoration.modifiedResourceForeground');

    // Read-only git-blob diff snapshot URI on our authority must NOT be decorated as working-tree modified
    const gitBlobMeta = Buffer.from(JSON.stringify({ scheme: 'git-blob', query: '{"ref":"HEAD"}' }), 'utf8')
      .toString('base64')
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/g, '');
    const gitBlobDec = await bridge.provideFileDecoration(
      {
        scheme: 'vscode-agent-host',
        authority,
        path: path.join(dir, 'api_rebuild', 'src', 'cache.ts'),
        query: `_ah=${gitBlobMeta}`,
      },
      token,
    );
    assert.equal(gitBlobDec, undefined, 'Expected git-blob diff snapshot URI to be ignored');
  } finally {
    bridge.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('shouldIgnoreWorkTreeWatchEvent filters noisy internals while keeping source and .gitignore changes', () => {
  assert.equal(shouldIgnoreWorkTreeWatchEvent('.git/index'), true);
  assert.equal(shouldIgnoreWorkTreeWatchEvent('sub/.git/HEAD'), true);
  assert.equal(shouldIgnoreWorkTreeWatchEvent('node_modules/pkg/index.js'), true);
  assert.equal(shouldIgnoreWorkTreeWatchEvent('api/node_modules/foo.js'), true);
  assert.equal(shouldIgnoreWorkTreeWatchEvent('src/.DS_Store'), true);
  assert.equal(shouldIgnoreWorkTreeWatchEvent('.pytest_cache/v/cache'), true);
  assert.equal(shouldIgnoreWorkTreeWatchEvent('src/new-agent-file.ts'), false);
  assert.equal(shouldIgnoreWorkTreeWatchEvent('.gitignore'), false);
  assert.equal(shouldIgnoreWorkTreeWatchEvent(undefined), false);
});

test('externally created agent files turn green immediately on first provideFileDecoration and via working-tree watcher', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-git-instant-'));
  const authority = '127.0.0.1__48732';
  const bridge = new AntigravityGitDecorationBridge({ appendLine() {} });

  try {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'index.ts'), 'export const a = 1;\n');
    execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir, stdio: 'pipe' });
    execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'pipe' });

    bridge.start(authority);

    // Warm the initial clean snapshot.
    const cleanDec = await bridge.provideFileDecoration(
      makeAgentHostUri(path.join(dir, 'src', 'index.ts'), authority),
      token,
    );
    assert.equal(cleanDec, undefined);

    // Brief pause so the new file's timestamp is strictly newer than initial snapshot start.
    await new Promise((r) => setTimeout(r, 30));

    // 1) Simulate an agent creating a brand-new file on disk right before File Explorer asks for its decoration.
    const instantFile = path.join(dir, 'src', 'agent-created-instant.ts');
    fs.writeFileSync(instantFile, 'export const created = true;\n');

    // WITHOUT calling refreshAll() or waiting for the 3s poll, the VERY FIRST provideFileDecoration must return green `U`!
    const instantDec = await bridge.provideFileDecoration(makeAgentHostUri(instantFile, authority), token);
    assert.equal(instantDec?.badge, 'U', 'Expected newly created file to get U badge on first render');
    assert.equal(instantDec?.color?.id, 'gitDecoration.untrackedResourceForeground');

    // 2) Simulate an agent creating another file while VS Code isn't even calling provideFileDecoration yet:
    // the working-tree watcher must fire onDidChangeFileDecorations well under the 3s poll!
    await new Promise((r) => setTimeout(r, 150));
    const watchedFile = path.join(dir, 'src', 'agent-watched.ts');
    const fired = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        sub.dispose();
        reject(new Error('Timed out waiting for working-tree watcher to fire onDidChangeFileDecorations'));
      }, 1_500);
      const sub = bridge.onDidChangeFileDecorations(() => {
        clearTimeout(timer);
        sub.dispose();
        resolve(true);
      });
    });
    fs.writeFileSync(watchedFile, 'export const watched = true;\n');
    await fired;

    const watchedDec = await bridge.provideFileDecoration(makeAgentHostUri(watchedFile, authority), token);
    assert.equal(watchedDec?.badge, 'U');
    assert.equal(watchedDec?.color?.id, 'gitDecoration.untrackedResourceForeground');

    const parentDirDec = await bridge.provideFileDecoration(makeAgentHostUri(path.join(dir, 'src'), authority), token);
    assert.equal(parentDirDec?.badge, '•');
    assert.equal(parentDirDec?.color?.id, 'gitDecoration.untrackedResourceForeground');
  } finally {
    bridge.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('QuickDiffProvider serves HEAD baseline for tracked/renamed files, skips untracked/git-blob/file://, and lazily creates SourceControl', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-git-quickdiff-'));
  const authority = '127.0.0.1__48732';
  const bridge = new AntigravityGitDecorationBridge({ appendLine() {} });
  createdSourceControls.length = 0;

  try {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.gitignore'), 'dist/\n');
    fs.writeFileSync(path.join(dir, 'src', 'tracked.ts'), 'export const v = 1;\n');
    fs.writeFileSync(path.join(dir, 'src', 'old_name.ts'), 'export const renamed = "head";\n');
    execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir, stdio: 'pipe' });
    execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'pipe' });

    // Modify tracked file, rename old_name.ts -> new_name.ts, add untracked & ignored files
    fs.writeFileSync(path.join(dir, 'src', 'tracked.ts'), 'export const v = 2;\nexport const extra = 3;\n');
    execFileSync('git', ['mv', 'src/old_name.ts', 'src/new_name.ts'], { cwd: dir, stdio: 'pipe' });
    fs.writeFileSync(path.join(dir, 'src', 'new_name.ts'), 'export const renamed = "edited";\n');
    fs.writeFileSync(path.join(dir, 'src', 'untracked.ts'), 'export const u = 1;\n');
    fs.mkdirSync(path.join(dir, 'dist'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'dist', 'out.js'), 'ignored\n');

    bridge.start(authority);
    // No vscode-agent-host:// folders/docs seen yet -> must NOT clutter regular Editor SCM views.
    assert.equal(createdSourceControls.length, 0);
    assert.equal(registeredContentProviders.has(ANTIGRAVITY_GIT_ORIGINAL_SCHEME), true);

    // Once a vscode-agent-host:// URI is seen, SourceControl + quickDiffProvider registers lazily.
    await bridge.provideFileDecoration(makeAgentHostUri(path.join(dir, 'src', 'tracked.ts'), authority), token);
    assert.equal(createdSourceControls.length, 1);
    assert.equal(createdSourceControls[0].quickDiffProvider, bridge);

    // Tracked modified file -> original URI points to HEAD content ('export const v = 1;\n')
    const trackedOrig = await bridge.provideOriginalResource(
      makeAgentHostUri(path.join(dir, 'src', 'tracked.ts'), authority),
      token,
    );
    assert.equal(trackedOrig?.scheme, ANTIGRAVITY_GIT_ORIGINAL_SCHEME);
    assert.equal(await bridge.provideTextDocumentContent(trackedOrig, token), 'export const v = 1;\n');

    // Renamed + modified file -> original URI resolves HEAD content of the pre-rename path
    const renamedOrig = await bridge.provideOriginalResource(
      makeAgentHostUri(path.join(dir, 'src', 'new_name.ts'), authority),
      token,
    );
    assert.equal(renamedOrig?.scheme, ANTIGRAVITY_GIT_ORIGINAL_SCHEME);
    assert.equal(await bridge.provideTextDocumentContent(renamedOrig, token), 'export const renamed = "head";\n');

    // Untracked, ignored, local file://, and git-blob: URIs must all return undefined
    assert.equal(
      await bridge.provideOriginalResource(makeAgentHostUri(path.join(dir, 'src', 'untracked.ts'), authority), token),
      undefined,
    );
    assert.equal(
      await bridge.provideOriginalResource(makeAgentHostUri(path.join(dir, 'dist', 'out.js'), authority), token),
      undefined,
    );
    assert.equal(
      await bridge.provideOriginalResource({ scheme: 'file', authority: '', path: path.join(dir, 'src', 'tracked.ts'), query: '' }, token),
      undefined,
    );
    const gitBlobMeta = Buffer.from(JSON.stringify({ scheme: 'git-blob', query: '{"ref":"HEAD"}' }), 'utf8')
      .toString('base64')
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/g, '');
    assert.equal(
      await bridge.provideOriginalResource(
        { scheme: 'vscode-agent-host', authority, path: path.join(dir, 'src', 'tracked.ts'), query: `_ah=${gitBlobMeta}` },
        token,
      ),
      undefined,
    );

    // Committing changes fires onDidChange for tracked original URIs and updates HEAD content
    let contentChangeCount = 0;
    const sub = bridge.onDidChange(() => {
      contentChangeCount++;
    });
    execFileSync('git', ['add', 'src/tracked.ts'], { cwd: dir, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'update tracked'], { cwd: dir, stdio: 'pipe' });
    await bridge.refreshAll(false);
    sub.dispose();
    assert.ok(contentChangeCount >= 1, 'Expected onDidChange to fire for active QuickDiff URIs after commit');
    assert.equal(
      await bridge.provideTextDocumentContent(trackedOrig, token),
      'export const v = 2;\nexport const extra = 3;\n',
    );
  } finally {
    bridge.dispose();
    assert.equal(createdSourceControls.length, 0);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('_scheduleRepoRefresh queues a follow-up refresh when a git status run is already in flight', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-git-inflight-'));
  const authority = '127.0.0.1__48732';
  const bridge = new AntigravityGitDecorationBridge({ appendLine() {} });

  try {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    const trackedPath = path.join(dir, 'src', 'text_input.ts');
    fs.writeFileSync(trackedPath, 'export const v = 1;\n');
    execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir, stdio: 'pipe' });
    execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'pipe' });

    bridge.start(authority);
    assert.equal(
      await bridge.provideFileDecoration(makeAgentHostUri(trackedPath, authority), token),
      undefined,
    );

    const repo = [...bridge._repos.values()][0];
    assert.ok(repo, 'Expected tracked repo');

    // Simulate an older git status refresh currently in flight while a debounced watcher event arrives.
    let resolveInFlight;
    const inFlight = new Promise((resolve) => {
      resolveInFlight = resolve;
    });
    repo.refreshPromise = inFlight;

    bridge._scheduleRepoRefresh(repo, true);
    bridge._scheduleRepoRefresh(repo, false);

    // Wait past WATCH_DEBOUNCE_MS (100ms) so the debounced timer runs while inFlight is still pending.
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(repo.refreshPending, true, 'Expected scheduled refresh to queue follow-up while refresh is in flight');
    assert.equal(repo.pendingClearIgnoreCache, true, 'Expected earlier clearIgnoreCache=true to be preserved across debounce');

    // Clear the synthetic promise and verify real _refreshRepo.finally() automatically drains a queued follow-up.
    repo.refreshPromise = undefined;
    repo.refreshPending = false;
    repo.pendingClearIgnoreCache = false;
    resolveInFlight(repo.snapshot);

    let changeEvents = 0;
    const changed = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        sub.dispose();
        reject(new Error('Timed out waiting for follow-up refresh to fire onDidChangeFileDecorations'));
      }, 2_000);
      const sub = bridge.onDidChangeFileDecorations(() => {
        changeEvents++;
        clearTimeout(timer);
        sub.dispose();
        resolve(true);
      });
    });

    const firstRun = bridge._refreshRepo(repo, false);
    fs.writeFileSync(trackedPath, 'export const v = 2;\n');
    const followUp = bridge._refreshRepo(repo, false, true);
    await Promise.all([firstRun, followUp, changed]);

    assert.equal(changeEvents, 1);
    const modDec = await bridge.provideFileDecoration(makeAgentHostUri(trackedPath, authority), token);
    assert.equal(modDec?.badge, 'M');
    assert.equal(modDec?.color?.id, 'gitDecoration.modifiedResourceForeground');
  } finally {
    bridge.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

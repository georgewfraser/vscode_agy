import { execFile, spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { promisify } from 'node:util';
import * as vscode from 'vscode';
import { isAgentHostWorkingTreeFileUri } from './agentHostUriUtils';

const execFileAsync = promisify(execFile);

const CASE_INSENSITIVE_FS = process.platform === 'darwin' || process.platform === 'win32';
const POLL_INTERVAL_MS = 3_000;
const WATCH_DEBOUNCE_MS = 100;
const CHECK_IGNORE_DEBOUNCE_MS = 60;
const GIT_TIMEOUT_MS = 10_000;
const GIT_MAX_BUFFER = 16 * 1024 * 1024;
const STALE_TIMESTAMP_SLOP_MS = 10;

const IGNORED_WORKTREE_WATCH_SEGMENTS = new Set([
  '.git',
  'node_modules',
  '.vscode-test',
  '.pytest_cache',
  '.ruff_cache',
  '__pycache__',
  '.next',
  '.turbo',
]);

export function shouldIgnoreWorkTreeWatchEvent(filename: string | undefined): boolean {
  if (!filename) {
    return false;
  }
  const normalized = filename.replace(/\\/g, '/');
  const segments = normalized.split('/');
  for (const seg of segments) {
    if (!seg) {
      continue;
    }
    if (IGNORED_WORKTREE_WATCH_SEGMENTS.has(seg) || seg === '.DS_Store') {
      return true;
    }
  }
  return false;
}

export const ANTIGRAVITY_GIT_ORIGINAL_SCHEME = 'antigravity-git-head';

export interface ParsedGitEntry {
  readonly indexStatus: string;
  readonly workTreeStatus: string;
  readonly relPath: string;
  readonly originalRelPath?: string;
  readonly isDirectory: boolean;
}

export interface GitDecorationSpec {
  readonly badge?: string;
  readonly tooltip?: string;
  readonly colorId: string;
  readonly priority: number;
  readonly propagatesToParents: boolean;
}

export interface RepoStatusSnapshot {
  readonly rawOutput: string;
  readonly fileDecorations: Map<string, GitDecorationSpec>;
  readonly folderDecorations: Map<string, GitDecorationSpec>;
  readonly untrackedDirKeys: string[];
  readonly renamedFrom: Map<string, string>;
}

export function normalizeFsKey(fsPath: string): string {
  const resolved = path.resolve(fsPath);
  return CASE_INSENSITIVE_FS ? resolved.toLowerCase() : resolved;
}

/**
 * Parses `git status --porcelain=v1 -z` output.
 * In `-z` mode, records are NUL-separated: `XY PATH\0` (and for renames/copies
 * `XY NEW_PATH\0OLD_PATH\0`, where the second NUL-terminated field is the source path).
 */
export function parseGitStatusPorcelainZ(stdout: string): ParsedGitEntry[] {
  if (!stdout) {
    return [];
  }
  const tokens = stdout.split('\0');
  const entries: ParsedGitEntry[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (!token || token.length < 4) {
      continue;
    }
    const indexStatus = token[0];
    const workTreeStatus = token[1];
    if (token[2] !== ' ') {
      continue;
    }
    let rawRelPath = token.slice(3);
    let originalRelPath: string | undefined;
    // In porcelain v1 -z, renames/copies ('R' or 'C') are followed by an extra NUL-terminated original path.
    if (indexStatus === 'R' || indexStatus === 'C' || workTreeStatus === 'R' || workTreeStatus === 'C') {
      originalRelPath = tokens[++i] || undefined;
    }
    if (!rawRelPath) {
      continue;
    }
    const isDirectory = rawRelPath.endsWith('/');
    if (isDirectory) {
      rawRelPath = rawRelPath.slice(0, -1);
    }
    if (!rawRelPath) {
      continue;
    }
    entries.push({
      indexStatus,
      workTreeStatus,
      relPath: rawRelPath,
      ...(originalRelPath ? { originalRelPath } : {}),
      isDirectory,
    });
  }
  return entries;
}

/**
 * Maps a git porcelain v1 `XY` status pair to VS Code's standard `gitDecoration.*`
 * theme colors, badges, tooltips, and folder-bubble priority (mirroring `extensions/git`).
 */
export function classifyGitStatus(indexStatus: string, workTreeStatus: string): GitDecorationSpec | undefined {
  const xy = `${indexStatus}${workTreeStatus}`;

  // Merge conflicts (highest priority = 4)
  if (
    xy === 'DD' ||
    xy === 'AU' ||
    xy === 'UD' ||
    xy === 'UA' ||
    xy === 'DU' ||
    xy === 'AA' ||
    xy === 'UU'
  ) {
    return {
      badge: '!',
      tooltip: 'Merge Conflict',
      colorId: 'gitDecoration.conflictingResourceForeground',
      priority: 4,
      propagatesToParents: true,
    };
  }

  // Untracked
  if (xy === '??') {
    return {
      badge: 'U',
      tooltip: 'Untracked',
      colorId: 'gitDecoration.untrackedResourceForeground',
      priority: 1,
      propagatesToParents: true,
    };
  }

  // Ignored (not emitted unless --ignored is passed, handled defensively)
  if (xy === '!!') {
    return {
      colorId: 'gitDecoration.ignoredResourceForeground',
      priority: 0,
      propagatesToParents: false,
    };
  }

  // Working-tree status takes precedence when present (matches VS Code git extension)
  if (workTreeStatus === 'M') {
    return {
      badge: 'M',
      tooltip: 'Modified',
      colorId: 'gitDecoration.modifiedResourceForeground',
      priority: 2,
      propagatesToParents: true,
    };
  }
  if (workTreeStatus === 'T') {
    return {
      badge: 'T',
      tooltip: 'Type Changed',
      colorId: 'gitDecoration.modifiedResourceForeground',
      priority: 2,
      propagatesToParents: true,
    };
  }
  if (workTreeStatus === 'D') {
    return {
      badge: 'D',
      tooltip: 'Deleted',
      colorId: 'gitDecoration.deletedResourceForeground',
      priority: 1,
      propagatesToParents: false,
    };
  }
  if (workTreeStatus === 'A') {
    return {
      badge: 'A',
      tooltip: 'Intent to Add',
      colorId: 'gitDecoration.addedResourceForeground',
      priority: 1,
      propagatesToParents: true,
    };
  }
  if (workTreeStatus === 'R') {
    return {
      badge: 'R',
      tooltip: 'Intent to Rename',
      colorId: 'gitDecoration.renamedResourceForeground',
      priority: 1,
      propagatesToParents: true,
    };
  }

  // Staged / index status
  if (indexStatus === 'M') {
    return {
      badge: 'M',
      tooltip: 'Index Modified',
      colorId: 'gitDecoration.stageModifiedResourceForeground',
      priority: 2,
      propagatesToParents: true,
    };
  }
  if (indexStatus === 'T') {
    return {
      badge: 'T',
      tooltip: 'Index Type Changed',
      colorId: 'gitDecoration.stageModifiedResourceForeground',
      priority: 2,
      propagatesToParents: true,
    };
  }
  if (indexStatus === 'A') {
    return {
      badge: 'A',
      tooltip: 'Index Added',
      colorId: 'gitDecoration.addedResourceForeground',
      priority: 1,
      propagatesToParents: true,
    };
  }
  if (indexStatus === 'D') {
    return {
      badge: 'D',
      tooltip: 'Index Deleted',
      colorId: 'gitDecoration.stageDeletedResourceForeground',
      priority: 1,
      propagatesToParents: false,
    };
  }
  if (indexStatus === 'R') {
    return {
      badge: 'R',
      tooltip: 'Index Renamed',
      colorId: 'gitDecoration.renamedResourceForeground',
      priority: 1,
      propagatesToParents: true,
    };
  }
  if (indexStatus === 'C') {
    return {
      badge: 'C',
      tooltip: 'Index Copied',
      colorId: 'gitDecoration.renamedResourceForeground',
      priority: 1,
      propagatesToParents: true,
    };
  }

  return undefined;
}

/**
 * Builds direct file decorations AND explicit parent-folder decorations from parsed git status.
 *
 * Explicit folder propagation is required for `vscode-agent-host://` URIs because VS Code's
 * `DecorationsService` keys its `TernarySearchTree` including query parameters (`?_ah=...`),
 * which prevents `findSuperstr(folderUri)` from matching child file URIs automatically.
 */
export function buildRepoStatusSnapshot(repoRoot: string, rawOutput: string): RepoStatusSnapshot {
  const normalizedRoot = path.resolve(repoRoot);
  const rootKey = normalizeFsKey(normalizedRoot);
  const fileDecorations = new Map<string, GitDecorationSpec>();
  const folderDecorations = new Map<string, GitDecorationSpec>();
  const untrackedDirKeys: string[] = [];
  const renamedFrom = new Map<string, string>();

  for (const entry of parseGitStatusPorcelainZ(rawOutput)) {
    const spec = classifyGitStatus(entry.indexStatus, entry.workTreeStatus);
    if (!spec) {
      continue;
    }
    const absPath = path.resolve(normalizedRoot, entry.relPath);
    const key = normalizeFsKey(absPath);
    if (entry.originalRelPath) {
      renamedFrom.set(key, entry.originalRelPath);
    }
    const existing = fileDecorations.get(key);
    if (!existing || spec.priority >= existing.priority) {
      fileDecorations.set(key, spec);
    }

    if (entry.isDirectory && entry.indexStatus === '?' && entry.workTreeStatus === '?') {
      untrackedDirKeys.push(key);
    }

    if (spec.propagatesToParents) {
      let parent = path.dirname(absPath);
      while (parent && parent !== absPath) {
        const parentKey = normalizeFsKey(parent);
        const existingFolder = folderDecorations.get(parentKey);
        if (!existingFolder || spec.priority > existingFolder.priority) {
          folderDecorations.set(parentKey, {
            badge: '•',
            tooltip: `Contains ${spec.tooltip?.toLowerCase() ?? 'modified'} files`,
            colorId: spec.colorId,
            priority: spec.priority,
            propagatesToParents: false,
          });
        }
        if (parentKey === rootKey) {
          break;
        }
        const nextParent = path.dirname(parent);
        if (nextParent === parent) {
          break;
        }
        parent = nextParent;
      }
    }
  }

  // Sort longest-first so nested untracked checks match deterministically.
  untrackedDirKeys.sort((a, b) => b.length - a.length);

  return {
    rawOutput,
    fileDecorations,
    folderDecorations,
    untrackedDirKeys,
    renamedFrom,
  };
}

export function lookupDecorationInSnapshot(
  snapshot: RepoStatusSnapshot,
  fsPath: string,
): GitDecorationSpec | undefined {
  const key = normalizeFsKey(fsPath);
  const direct = snapshot.fileDecorations.get(key);
  if (direct) {
    return direct;
  }
  const folder = snapshot.folderDecorations.get(key);
  if (folder) {
    return folder;
  }
  for (const dirKey of snapshot.untrackedDirKeys) {
    const prefix = dirKey.endsWith(path.sep) ? dirKey : `${dirKey}${path.sep}`;
    if (key.startsWith(prefix)) {
      return {
        badge: 'U',
        tooltip: 'Untracked',
        colorId: 'gitDecoration.untrackedResourceForeground',
        priority: 1,
        propagatesToParents: false,
      };
    }
  }
  return undefined;
}

function resolveGitDir(repoRoot: string): string | undefined {
  const dotGit = path.join(repoRoot, '.git');
  try {
    const stat = fs.statSync(dotGit);
    if (stat.isDirectory()) {
      return dotGit;
    }
    if (stat.isFile()) {
      const content = fs.readFileSync(dotGit, 'utf8');
      const match = /^gitdir:\s*(.+)$/m.exec(content);
      if (match) {
        return path.resolve(repoRoot, match[1].trim());
      }
    }
  } catch {
    // ignore
  }
  return undefined;
}

export function findGitRepoRoot(fsPath: string): string | undefined {
  let current = path.resolve(fsPath);
  try {
    const stat = fs.statSync(current);
    if (!stat.isDirectory()) {
      current = path.dirname(current);
    }
  } catch {
    current = path.dirname(current);
  }

  for (let depth = 0; depth < 64; depth++) {
    const dotGit = path.join(current, '.git');
    try {
      fs.accessSync(dotGit);
      return current;
    } catch {
      // keep walking up
    }
    const parent = path.dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }
  return undefined;
}

interface PendingIgnoreRequest {
  readonly fsPath: string;
  readonly key: string;
  readonly resolvers: Array<(ignored: boolean) => void>;
}

interface TrackedRepo {
  readonly root: string;
  readonly rootKey: string;
  snapshot: RepoStatusSnapshot | undefined;
  refreshPromise: Promise<RepoStatusSnapshot> | undefined;
  refreshPending: boolean;
  pendingClearIgnoreCache: boolean;
  debounceClearIgnoreCache: boolean;
  lastRefreshStartedAt: number;
  lastRefreshedAt: number;
  gitWatcher: fs.FSWatcher | undefined;
  workTreeWatcher: fs.FSWatcher | undefined;
  debounceTimer: ReturnType<typeof setTimeout> | undefined;
  readonly ignoredCache: Map<string, boolean>;
  readonly pendingIgnores: Map<string, PendingIgnoreRequest>;
  ignoreTimer: ReturnType<typeof setTimeout> | undefined;
  readonly activeOriginalUris: Map<string, vscode.Uri>;
}

function toVsCodeFileDecoration(spec: GitDecorationSpec): vscode.FileDecoration {
  const dec = new vscode.FileDecoration(
    spec.badge,
    spec.tooltip,
    new vscode.ThemeColor(spec.colorId),
  );
  // Explicit folder propagation is handled in buildRepoStatusSnapshot.
  dec.propagate = false;
  return dec;
}

const IGNORED_DECORATION_SPEC: GitDecorationSpec = {
  colorId: 'gitDecoration.ignoredResourceForeground',
  priority: 0,
  propagatesToParents: false,
};

/**
 * Provides native Git file-tree colors, status badges (`M`, `U`, `A`, `D`, `R`, `!`),
 * parent-folder change indicators, and `.gitignore` dimming for local
 * `vscode-agent-host://<authority>` files in VS Code's Agents Window.
 */
export class AntigravityGitDecorationBridge
  implements vscode.FileDecorationProvider, vscode.QuickDiffProvider, vscode.TextDocumentContentProvider, vscode.Disposable
{
  private readonly _onDidChangeFileDecorations = new vscode.EventEmitter<vscode.Uri | vscode.Uri[] | undefined>();
  readonly onDidChangeFileDecorations = this._onDidChangeFileDecorations.event;

  private readonly _onDidChangeOriginalContent = new vscode.EventEmitter<vscode.Uri>();
  readonly onDidChange = this._onDidChangeOriginalContent.event;

  private _authority: string | undefined;
  private _authorityLower: string | undefined;
  private _registration: vscode.Disposable | undefined;
  private _contentProviderRegistration: vscode.Disposable | undefined;
  private _sourceControl: vscode.SourceControl | undefined;
  private _pollTimer: ReturnType<typeof setInterval> | undefined;
  private readonly _repos = new Map<string, TrackedRepo>();
  private readonly _dirToRepoRoot = new Map<string, string | null>();
  private readonly _disposables: vscode.Disposable[] = [];
  private _disposed = false;

  constructor(private readonly _output: vscode.LogOutputChannel) {
    this._disposables.push(
      this._onDidChangeFileDecorations,
      this._onDidChangeOriginalContent,
      vscode.workspace.onDidSaveTextDocument((doc) => {
        if (!this._isOurHostUri(doc.uri)) {
          return;
        }
        const clearIgnore = /(?:^|\/)\.gitignore$/.test(doc.uri.path);
        this._scheduleRefreshForPath(doc.uri.path, clearIgnore);
      }),
      ...(typeof vscode.workspace.onDidOpenTextDocument === 'function'
        ? [
            vscode.workspace.onDidOpenTextDocument((doc) => {
              if (this._isOurHostUri(doc.uri)) {
                this._ensureQuickDiffRegistered();
              }
            }),
          ]
        : []),
      vscode.workspace.onDidCreateFiles((event) => {
        for (const uri of event.files) {
          if (this._isOurHostUri(uri)) {
            this._scheduleRefreshForPath(uri.path, false);
          }
        }
      }),
      vscode.workspace.onDidDeleteFiles((event) => {
        for (const uri of event.files) {
          if (this._isOurHostUri(uri)) {
            this._scheduleRefreshForPath(uri.path, false);
          }
        }
      }),
      vscode.workspace.onDidRenameFiles((event) => {
        for (const { oldUri, newUri } of event.files) {
          if (this._isOurHostUri(oldUri)) {
            this._scheduleRefreshForPath(oldUri.path, false);
          }
          if (this._isOurHostUri(newUri)) {
            this._scheduleRefreshForPath(newUri.path, false);
          }
        }
      }),
      vscode.workspace.onDidChangeWorkspaceFolders(() => {
        this._dirToRepoRoot.clear();
        this._warmWorkspaceFolders();
        this._onDidChangeFileDecorations.fire(undefined);
      }),
      vscode.window.onDidChangeWindowState((state) => {
        if (state.focused) {
          void this.refreshAll(false, true);
        }
      }),
    );
  }

  get isActive(): boolean {
    return Boolean(this._registration && this._authority);
  }

  start(authority: string): void {
    if (this._disposed) {
      return;
    }
    const lower = authority.toLowerCase();
    if (this._registration && this._authorityLower === lower) {
      return;
    }
    this.stop();
    this._authority = authority;
    this._authorityLower = lower;
    this._registration = vscode.window.registerFileDecorationProvider(this);
    if (typeof vscode.workspace.registerTextDocumentContentProvider === 'function') {
      this._contentProviderRegistration = vscode.workspace.registerTextDocumentContentProvider(
        ANTIGRAVITY_GIT_ORIGINAL_SCHEME,
        this,
      );
    }
    this._pollTimer = setInterval(() => {
      if (vscode.window.state.focused && this._repos.size > 0) {
        void this.refreshAll(false);
      }
    }, POLL_INTERVAL_MS);
    this._pollTimer.unref?.();
    this._warmWorkspaceFolders();
    if (this._hasOpenHostDocuments()) {
      this._ensureQuickDiffRegistered();
    }
    this._output.appendLine(`[git-decorations] Active for vscode-agent-host://${authority}`);
  }

  stop(): void {
    if (this._pollTimer) {
      clearInterval(this._pollTimer);
      this._pollTimer = undefined;
    }
    if (this._registration) {
      this._registration.dispose();
      this._registration = undefined;
    }
    if (this._contentProviderRegistration) {
      this._contentProviderRegistration.dispose();
      this._contentProviderRegistration = undefined;
    }
    if (this._sourceControl) {
      this._sourceControl.dispose();
      this._sourceControl = undefined;
    }
    for (const repo of this._repos.values()) {
      this._disposeRepo(repo);
    }
    this._repos.clear();
    this._dirToRepoRoot.clear();
    this._authority = undefined;
    this._authorityLower = undefined;
  }

  async refreshAll(clearIgnoreCache = false, queueFollowUpIfInFlight = false): Promise<void> {
    if (this._disposed || !this._authority) {
      return;
    }
    const repos = [...this._repos.values()];
    await Promise.all(
      repos.map((repo) => this._refreshRepo(repo, clearIgnoreCache, queueFollowUpIfInFlight)),
    );
  }

  async provideFileDecoration(
    uri: vscode.Uri,
    token: vscode.CancellationToken,
  ): Promise<vscode.FileDecoration | undefined> {
    if (this._disposed || !this._isOurHostUri(uri) || !uri.path) {
      return undefined;
    }
    this._ensureQuickDiffRegistered();
    const fsPath = path.resolve(uri.path);
    // Never decorate `.git` internals
    if (/(?:^|[\\/])\.git(?:[\\/]|$)/.test(fsPath)) {
      return undefined;
    }

    const repo = this._getOrTrackRepoForPath(fsPath);
    if (!repo) {
      return undefined;
    }

    let snapshot = repo.snapshot ?? (await this._refreshRepo(repo, false));
    if (token.isCancellationRequested) {
      return undefined;
    }

    let spec = lookupDecorationInSnapshot(snapshot, fsPath);
    if (spec) {
      return toVsCodeFileDecoration(spec);
    }

    // If a file was just created or modified on disk by an external process (e.g. an agent)
    // after our cached `git status` snapshot started, refresh immediately so the very first
    // render shows the green `U` / amber `M` badge instead of flashing plain white.
    if (await this._isPathNewerThanSnapshot(repo, fsPath)) {
      if (token.isCancellationRequested) {
        return undefined;
      }
      snapshot = await this._refreshRepo(repo, false, true);
      if (token.isCancellationRequested) {
        return undefined;
      }
      spec = lookupDecorationInSnapshot(snapshot, fsPath);
      if (spec) {
        return toVsCodeFileDecoration(spec);
      }
    }

    // Not modified/untracked — check if gitignored (dims node_modules, dist, caches, etc.)
    if (normalizeFsKey(fsPath) === repo.rootKey) {
      return undefined;
    }
    const ignored = await this._isIgnored(repo, fsPath);
    if (token.isCancellationRequested) {
      return undefined;
    }
    return ignored ? toVsCodeFileDecoration(IGNORED_DECORATION_SPEC) : undefined;
  }

  private async _isPathNewerThanSnapshot(repo: TrackedRepo, fsPath: string): Promise<boolean> {
    if (repo.lastRefreshStartedAt <= 0) {
      return false;
    }
    try {
      const stat = await fs.promises.stat(fsPath);
      const newestMs = Math.max(stat.mtimeMs || 0, stat.ctimeMs || 0, stat.birthtimeMs || 0);
      const now = Date.now();
      return (
        newestMs >= repo.lastRefreshStartedAt - STALE_TIMESTAMP_SLOP_MS &&
        newestMs <= now + 5_000
      );
    } catch {
      return false;
    }
  }

  private _isOurHostUri(uri: vscode.Uri): boolean {
    return (
      Boolean(this._authorityLower) &&
      isAgentHostWorkingTreeFileUri(uri, this._authorityLower!)
    );
  }

  private _hasOpenHostDocuments(): boolean {
    for (const folder of vscode.workspace.workspaceFolders ?? []) {
      if (this._isOurHostUri(folder.uri)) {
        return true;
      }
    }
    for (const doc of vscode.workspace.textDocuments ?? []) {
      if (this._isOurHostUri(doc.uri)) {
        return true;
      }
    }
    return false;
  }

  private _ensureQuickDiffRegistered(): void {
    if (this._disposed || !this._authority || this._sourceControl) {
      return;
    }
    if (typeof vscode.scm?.createSourceControl !== 'function') {
      return;
    }
    try {
      const sc = vscode.scm.createSourceControl('antigravity-git', 'Antigravity Git');
      sc.quickDiffProvider = this;
      this._sourceControl = sc;
    } catch (err) {
      this._output.appendLine(
        `[git-decorations] Failed to register QuickDiffProvider: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  async provideOriginalResource(
    uri: vscode.Uri,
    token?: vscode.CancellationToken,
  ): Promise<vscode.Uri | undefined> {
    if (this._disposed || !this._isOurHostUri(uri) || !uri.path) {
      return undefined;
    }
    const fsPath = path.resolve(uri.path);
    if (/(?:^|[\\/])\.git(?:[\\/]|$)/.test(fsPath)) {
      return undefined;
    }

    const repo = this._getOrTrackRepoForPath(fsPath);
    if (!repo) {
      return undefined;
    }

    const snapshot = repo.snapshot ?? (await this._refreshRepo(repo, false));
    if (token?.isCancellationRequested) {
      return undefined;
    }

    const spec = lookupDecorationInSnapshot(snapshot, fsPath);
    // Untracked files have no HEAD baseline (matches built-in vscode.git QuickDiffProvider).
    if (spec?.badge === 'U') {
      return undefined;
    }

    if (normalizeFsKey(fsPath) === repo.rootKey) {
      return undefined;
    }
    const ignored = await this._isIgnored(repo, fsPath);
    if (token?.isCancellationRequested || ignored) {
      return undefined;
    }

    const key = normalizeFsKey(fsPath);
    const relPath =
      snapshot.renamedFrom.get(key) ??
      path.relative(repo.root, fsPath).split(path.sep).join('/');
    if (!relPath || relPath.startsWith('..') || path.isAbsolute(relPath)) {
      return undefined;
    }

    const originalUri = vscode.Uri.from({
      scheme: ANTIGRAVITY_GIT_ORIGINAL_SCHEME,
      path: fsPath,
      query: encodeURIComponent(JSON.stringify({ root: repo.root, relPath })),
    });
    repo.activeOriginalUris.set(originalUri.toString(), originalUri);
    return originalUri;
  }

  async provideTextDocumentContent(
    uri: vscode.Uri,
    token?: vscode.CancellationToken,
  ): Promise<string> {
    if (uri.scheme !== ANTIGRAVITY_GIT_ORIGINAL_SCHEME || !uri.query) {
      return '';
    }
    let parsed: { root?: unknown; relPath?: unknown };
    try {
      parsed = JSON.parse(decodeURIComponent(uri.query)) as { root?: unknown; relPath?: unknown };
    } catch {
      return '';
    }
    if (typeof parsed.root !== 'string' || typeof parsed.relPath !== 'string' || !parsed.relPath) {
      return '';
    }
    if (token?.isCancellationRequested) {
      return '';
    }
    try {
      const result = await execFileAsync(
        'git',
        ['--no-optional-locks', 'show', `HEAD:${parsed.relPath}`],
        {
          cwd: parsed.root,
          timeout: GIT_TIMEOUT_MS,
          maxBuffer: GIT_MAX_BUFFER,
          env: {
            ...process.env,
            GIT_OPTIONAL_LOCKS: '0',
          },
        },
      );
      return result.stdout;
    } catch {
      // Newly added/staged files or repos with no commits yet have no HEAD blob -> empty baseline.
      return '';
    }
  }

  private _warmWorkspaceFolders(): void {
    for (const folder of vscode.workspace.workspaceFolders ?? []) {
      if (this._isOurHostUri(folder.uri) && folder.uri.path) {
        this._ensureQuickDiffRegistered();
        const repo = this._getOrTrackRepoForPath(folder.uri.path);
        if (repo) {
          void this._refreshRepo(repo, false);
        }
      }
    }
  }

  private _getOrTrackRepoForPath(fsPath: string): TrackedRepo | undefined {
    const resolved = path.resolve(fsPath);
    const lookupDir = this._resolveLookupDir(resolved);
    const lookupKey = normalizeFsKey(lookupDir);

    let root = this._dirToRepoRoot.get(lookupKey);
    if (root === undefined) {
      root = findGitRepoRoot(resolved) ?? null;
      this._dirToRepoRoot.set(lookupKey, root);
    }
    if (!root) {
      return undefined;
    }

    const rootKey = normalizeFsKey(root);
    let repo = this._repos.get(rootKey);
    if (!repo) {
      repo = {
        root,
        rootKey,
        snapshot: undefined,
        refreshPromise: undefined,
        refreshPending: false,
        pendingClearIgnoreCache: false,
        debounceClearIgnoreCache: false,
        lastRefreshStartedAt: 0,
        lastRefreshedAt: 0,
        gitWatcher: undefined,
        workTreeWatcher: undefined,
        debounceTimer: undefined,
        ignoredCache: new Map(),
        pendingIgnores: new Map(),
        ignoreTimer: undefined,
        activeOriginalUris: new Map(),
      };
      this._repos.set(rootKey, repo);
      this._startGitWatcher(repo);
      this._startWorkTreeWatcher(repo);
    }
    return repo;
  }

  private _resolveLookupDir(resolvedFsPath: string): string {
    try {
      if (fs.statSync(resolvedFsPath).isDirectory()) {
        return resolvedFsPath;
      }
    } catch {
      // fall through to dirname
    }
    return path.dirname(resolvedFsPath);
  }

  private _startGitWatcher(repo: TrackedRepo): void {
    const gitDir = resolveGitDir(repo.root);
    if (!gitDir) {
      return;
    }
    try {
      const watcher = fs.watch(gitDir, (_eventType, filename) => {
        const name = typeof filename === 'string' ? filename : '';
        if (name && name.endsWith('.lock')) {
          return;
        }
        this._scheduleRepoRefresh(repo, name === 'exclude');
      });
      watcher.on('error', () => {
        try {
          watcher.close();
        } catch {
          // ignore
        }
        if (repo.gitWatcher === watcher) {
          repo.gitWatcher = undefined;
        }
      });
      repo.gitWatcher = watcher;
    } catch {
      // Non-fatal: periodic polling and VS Code save/file events still refresh status.
    }
  }

  private _startWorkTreeWatcher(repo: TrackedRepo): void {
    try {
      const watcher = fs.watch(repo.root, { recursive: true }, (_eventType, filename) => {
        const name = typeof filename === 'string' ? filename : undefined;
        if (shouldIgnoreWorkTreeWatchEvent(name)) {
          return;
        }
        if (name) {
          const fullPath = path.resolve(repo.root, name);
          // Skip writes inside paths we already know are gitignored (e.g. dist/, build outputs)
          // unless `.gitignore` itself changed.
          const isGitIgnore = /(?:^|[\\/])\.gitignore$/.test(name);
          if (!isGitIgnore && this._isCachedAsIgnored(repo, fullPath)) {
            return;
          }
          this._scheduleRepoRefresh(repo, isGitIgnore);
          return;
        }
        this._scheduleRepoRefresh(repo, false);
      });
      watcher.on('error', () => {
        try {
          watcher.close();
        } catch {
          // ignore
        }
        if (repo.workTreeWatcher === watcher) {
          repo.workTreeWatcher = undefined;
        }
      });
      repo.workTreeWatcher = watcher;
    } catch {
      // Non-fatal on platforms/filesystems without recursive fs.watch support.
    }
  }

  private _isCachedAsIgnored(repo: TrackedRepo, resolvedFsPath: string): boolean {
    let current = resolvedFsPath;
    for (let depth = 0; depth < 32; depth++) {
      const key = normalizeFsKey(current);
      if (key === repo.rootKey) {
        return false;
      }
      const cached = repo.ignoredCache.get(key);
      if (cached === true) {
        return true;
      }
      const parent = path.dirname(current);
      if (!parent || parent === current) {
        return false;
      }
      current = parent;
    }
    return false;
  }

  private _scheduleRefreshForPath(fsPath: string, clearIgnoreCache: boolean): void {
    const repo = this._getOrTrackRepoForPath(fsPath);
    if (repo) {
      this._scheduleRepoRefresh(repo, clearIgnoreCache);
    }
  }

  private _scheduleRepoRefresh(repo: TrackedRepo, clearIgnoreCache: boolean): void {
    if (clearIgnoreCache) {
      repo.ignoredCache.clear();
      repo.debounceClearIgnoreCache = true;
    }
    if (repo.debounceTimer) {
      clearTimeout(repo.debounceTimer);
    }
    repo.debounceTimer = setTimeout(() => {
      repo.debounceTimer = undefined;
      const nextClearIgnore = repo.debounceClearIgnoreCache;
      repo.debounceClearIgnoreCache = false;
      void this._refreshRepo(repo, nextClearIgnore, true);
    }, WATCH_DEBOUNCE_MS);
    repo.debounceTimer.unref?.();
  }

  private async _refreshRepo(
    repo: TrackedRepo,
    clearIgnoreCache: boolean,
    queueFollowUpIfInFlight = false,
  ): Promise<RepoStatusSnapshot> {
    if (clearIgnoreCache) {
      repo.ignoredCache.clear();
    }
    if (repo.refreshPromise) {
      if (queueFollowUpIfInFlight) {
        repo.refreshPending = true;
        repo.pendingClearIgnoreCache = repo.pendingClearIgnoreCache || clearIgnoreCache;
        await repo.refreshPromise;
        if (repo.refreshPromise) {
          return repo.refreshPromise;
        }
        return repo.snapshot ?? buildRepoStatusSnapshot(repo.root, '');
      }
      return repo.refreshPromise;
    }

    const run = (async (): Promise<RepoStatusSnapshot> => {
      const prevRaw = repo.snapshot?.rawOutput;
      repo.lastRefreshStartedAt = Date.now();
      let stdout = '';
      try {
        const result = await execFileAsync(
          'git',
          ['--no-optional-locks', 'status', '--porcelain=v1', '-z'],
          {
            cwd: repo.root,
            timeout: GIT_TIMEOUT_MS,
            maxBuffer: GIT_MAX_BUFFER,
            env: {
              ...process.env,
              GIT_OPTIONAL_LOCKS: '0',
            },
          },
        );
        stdout = result.stdout;
      } catch (err) {
        this._output.appendLine(
          `[git-decorations] git status failed in ${repo.root}: ${err instanceof Error ? err.message : String(err)}`,
        );
        const fallback = repo.snapshot ?? buildRepoStatusSnapshot(repo.root, '');
        repo.snapshot = fallback;
        return fallback;
      }

      const nextSnapshot = buildRepoStatusSnapshot(repo.root, stdout);
      repo.snapshot = nextSnapshot;
      repo.lastRefreshedAt = Date.now();

      if (prevRaw !== undefined && (prevRaw !== stdout || clearIgnoreCache)) {
        repo.ignoredCache.clear();
        this._onDidChangeFileDecorations.fire(undefined);
        for (const originalUri of repo.activeOriginalUris.values()) {
          this._onDidChangeOriginalContent.fire(originalUri);
        }
      } else if (clearIgnoreCache) {
        this._onDidChangeFileDecorations.fire(undefined);
        for (const originalUri of repo.activeOriginalUris.values()) {
          this._onDidChangeOriginalContent.fire(originalUri);
        }
      }
      return nextSnapshot;
    })().finally(() => {
      if (repo.refreshPromise === run) {
        repo.refreshPromise = undefined;
      }
      if (repo.refreshPending && !this._disposed && this._repos.has(repo.rootKey)) {
        const nextClearIgnore = repo.pendingClearIgnoreCache;
        repo.refreshPending = false;
        repo.pendingClearIgnoreCache = false;
        void this._refreshRepo(repo, nextClearIgnore, false);
      }
    });

    repo.refreshPromise = run;
    return run;
  }

  private _isIgnored(repo: TrackedRepo, fsPath: string): Promise<boolean> {
    const key = normalizeFsKey(fsPath);
    const cached = repo.ignoredCache.get(key);
    if (cached !== undefined) {
      return Promise.resolve(cached);
    }

    return new Promise<boolean>((resolve) => {
      let pending = repo.pendingIgnores.get(key);
      if (!pending) {
        pending = { fsPath, key, resolvers: [] };
        repo.pendingIgnores.set(key, pending);
      }
      pending.resolvers.push(resolve);

      if (!repo.ignoreTimer) {
        repo.ignoreTimer = setTimeout(() => {
          repo.ignoreTimer = undefined;
          void this._flushPendingIgnores(repo);
        }, CHECK_IGNORE_DEBOUNCE_MS);
        repo.ignoreTimer.unref?.();
      }
    });
  }

  private async _flushPendingIgnores(repo: TrackedRepo): Promise<void> {
    if (repo.pendingIgnores.size === 0) {
      return;
    }
    const batch = [...repo.pendingIgnores.values()];
    repo.pendingIgnores.clear();

    const relToItems = new Map<string, PendingIgnoreRequest[]>();
    const relPaths: string[] = [];
    for (const item of batch) {
      const rel = path.relative(repo.root, item.fsPath);
      if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
        repo.ignoredCache.set(item.key, false);
        for (const r of item.resolvers) r(false);
        continue;
      }
      const posixRel = rel.split(path.sep).join('/');
      const normRel = CASE_INSENSITIVE_FS ? posixRel.toLowerCase() : posixRel;
      let list = relToItems.get(normRel);
      if (!list) {
        list = [];
        relToItems.set(normRel, list);
        relPaths.push(posixRel);
      }
      list.push(item);
    }

    if (relPaths.length === 0) {
      return;
    }

    const ignoredRelSet = new Set<string>();
    try {
      const stdout = await runGitCheckIgnore(repo.root, relPaths);
      for (const token of stdout.split('\0')) {
        if (!token) {
          continue;
        }
        const cleaned = token.endsWith('/') ? token.slice(0, -1) : token;
        ignoredRelSet.add(CASE_INSENSITIVE_FS ? cleaned.toLowerCase() : cleaned);
      }
    } catch {
      // git check-ignore exits with code 1 when none of the paths are ignored; handled inside runGitCheckIgnore.
    }

    for (const [normRel, items] of relToItems.entries()) {
      const isIgnored = ignoredRelSet.has(normRel);
      for (const item of items) {
        repo.ignoredCache.set(item.key, isIgnored);
        for (const r of item.resolvers) r(isIgnored);
      }
    }
  }

  private _disposeRepo(repo: TrackedRepo): void {
    if (repo.debounceTimer) {
      clearTimeout(repo.debounceTimer);
      repo.debounceTimer = undefined;
    }
    if (repo.ignoreTimer) {
      clearTimeout(repo.ignoreTimer);
      repo.ignoreTimer = undefined;
    }
    if (repo.gitWatcher) {
      try {
        repo.gitWatcher.close();
      } catch {
        // ignore
      }
      repo.gitWatcher = undefined;
    }
    if (repo.workTreeWatcher) {
      try {
        repo.workTreeWatcher.close();
      } catch {
        // ignore
      }
      repo.workTreeWatcher = undefined;
    }
    for (const pending of repo.pendingIgnores.values()) {
      for (const r of pending.resolvers) r(false);
    }
    repo.pendingIgnores.clear();
    repo.ignoredCache.clear();
    repo.activeOriginalUris.clear();
  }

  dispose(): void {
    this._disposed = true;
    this.stop();
    for (const d of this._disposables) {
      d.dispose();
    }
    this._disposables.length = 0;
  }
}

function runGitCheckIgnore(repoRoot: string, relPaths: readonly string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn('git', ['--no-optional-locks', 'check-ignore', '--stdin', '-z'], {
      cwd: repoRoot,
      env: {
        ...process.env,
        GIT_OPTIONAL_LOCKS: '0',
      },
      stdio: ['pipe', 'pipe', 'ignore'],
    });

    let stdout = '';
    let settled = false;
    const finish = (err: Error | null, output: string) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      if (err) {
        reject(err);
      } else {
        resolve(output);
      }
    };

    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
      finish(new Error('git check-ignore timed out'), '');
    }, GIT_TIMEOUT_MS);
    timer.unref?.();

    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.on('error', (err) => finish(err, ''));
    child.on('close', (code) => {
      // Exit code 0 = at least one ignored, 1 = none ignored (normal), 128 = error.
      if (code === 0 || code === 1) {
        finish(null, stdout);
      } else {
        finish(new Error(`git check-ignore exited with code ${code}`), '');
      }
    });

    child.stdin.on('error', () => {
      // ignore EPIPE if git exited early
    });
    child.stdin.end(`${relPaths.join('\0')}\0`);
  });
}

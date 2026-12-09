import * as vscode from 'vscode';

export interface StartupTabRecoveryDeps {
  readonly getTabGroups: () => readonly vscode.TabGroup[];
  readonly getVisibleTextEditorUris: () => readonly string[];
  readonly statUri: (uri: vscode.Uri) => Promise<unknown>;
  readonly reopenTextTab: (
    uri: vscode.Uri,
    options: { viewColumn: vscode.ViewColumn; preview: boolean; preserveFocus: boolean },
  ) => Promise<unknown>;
  readonly reopenDiffTab: (
    original: vscode.Uri,
    modified: vscode.Uri,
    label: string,
    options: { viewColumn: vscode.ViewColumn; preview: boolean; preserveFocus: boolean },
  ) => Promise<unknown>;
  readonly onDidChangeTabs?: (listener: () => void) => vscode.Disposable;
  readonly log?: (line: string) => void;
  readonly pollIntervalMs?: number;
  readonly settleDelayMs?: number;
  readonly maxWaitMs?: number;
  readonly watchWindowMs?: number;
}

interface CandidateTab {
  readonly key: string;
  readonly kind: 'text' | 'diff';
  readonly probeUri: vscode.Uri;
  readonly originalUri?: vscode.Uri;
  readonly modifiedUri?: vscode.Uri;
  readonly label: string;
  readonly viewColumn: vscode.ViewColumn;
  readonly isPreview: boolean;
  readonly isGroupActive: boolean;
}

function isUnavailableAuthorityError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  const code = (err as { code?: unknown } | null)?.code;
  return code === 'Unavailable' || /No connection for authority|Unavailable/i.test(message);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function collectActiveAgentHostTabs(
  groups: readonly vscode.TabGroup[],
  authority: string,
): CandidateTab[] {
  const results: CandidateTab[] = [];
  for (const group of groups) {
    for (const tab of group.tabs) {
      if (!tab.isActive) {
        continue;
      }
      const input = tab.input;
      if (input instanceof vscode.TabInputText) {
        if (input.uri.scheme === 'vscode-agent-host' && input.uri.authority === authority) {
          results.push({
            key: `text:${group.viewColumn}:${input.uri.toString()}`,
            kind: 'text',
            probeUri: input.uri,
            label: tab.label,
            viewColumn: group.viewColumn,
            isPreview: tab.isPreview,
            isGroupActive: group.isActive,
          });
        }
      } else if (input instanceof vscode.TabInputTextDiff) {
        const modMatch = input.modified.scheme === 'vscode-agent-host' && input.modified.authority === authority;
        const origMatch = input.original.scheme === 'vscode-agent-host' && input.original.authority === authority;
        if (modMatch || origMatch) {
          results.push({
            key: `diff:${group.viewColumn}:${input.original.toString()}->${input.modified.toString()}`,
            kind: 'diff',
            probeUri: modMatch ? input.modified : input.original,
            originalUri: input.original,
            modifiedUri: input.modified,
            label: tab.label,
            viewColumn: group.viewColumn,
            isPreview: tab.isPreview,
            isGroupActive: group.isActive,
          });
        }
      }
    }
  }
  return results;
}

/**
 * Recovers active `vscode-agent-host://<authority>` editor tabs that hit
 * VS Code's `ErrorPlaceholderEditor` ("The editor could not be opened due to an
 * unexpected error") during startup when VS Code restores open session tabs
 * milliseconds before `RemoteAgentHostService` finishes its WebSocket handshake
 * and registers the filesystem authority.
 *
 * Waits until `workspace.fs.stat()` succeeds for the authority, checks whether
 * the tab is still active and still missing from `visibleTextEditors`, and
 * reopens it in-place once (identical to clicking "Try Again").
 */
export function startStartupTabRecovery(
  authority: string,
  deps: StartupTabRecoveryDeps,
): vscode.Disposable {
  const pollIntervalMs = deps.pollIntervalMs ?? 120;
  const settleDelayMs = deps.settleDelayMs ?? 200;
  const maxWaitMs = deps.maxWaitMs ?? 10_000;
  const watchWindowMs = deps.watchWindowMs ?? 10_000;

  let disposed = false;
  const attemptedKeys = new Set<string>();
  const inFlightKeys = new Set<string>();

  const isVisible = (candidate: CandidateTab): boolean => {
    const visible = new Set(deps.getVisibleTextEditorUris());
    if (candidate.kind === 'text') {
      return visible.has(candidate.probeUri.toString());
    }
    return Boolean(
      candidate.modifiedUri && visible.has(candidate.modifiedUri.toString())
      && candidate.originalUri && visible.has(candidate.originalUri.toString()),
    );
  };

  const recoverCandidate = async (candidate: CandidateTab): Promise<void> => {
    if (disposed || attemptedKeys.has(candidate.key) || inFlightKeys.has(candidate.key)) {
      return;
    }
    if (isVisible(candidate)) {
      return;
    }
    inFlightKeys.add(candidate.key);
    try {
      const deadline = Date.now() + maxWaitMs;
      let sawUnavailable = false;
      while (!disposed) {
        if (isVisible(candidate)) {
          return;
        }
        try {
          await deps.statUri(candidate.probeUri);
          break;
        } catch (err) {
          if (!isUnavailableAuthorityError(err) || Date.now() >= deadline) {
            return;
          }
          sawUnavailable = true;
          await delay(pollIntervalMs);
        }
      }
      if (disposed) {
        return;
      }

      // Give any in-flight normal editor load a brief chance to settle before reopening.
      await delay(sawUnavailable ? Math.min(settleDelayMs, 100) : settleDelayMs);
      if (disposed || isVisible(candidate)) {
        return;
      }

      // Re-verify the tab is still active in the same view column.
      const stillActive = collectActiveAgentHostTabs(deps.getTabGroups(), authority).find(
        (c) => c.key === candidate.key,
      );
      if (!stillActive || isVisible(stillActive)) {
        return;
      }

      attemptedKeys.add(candidate.key);
      const options = {
        viewColumn: stillActive.viewColumn,
        preview: stillActive.isPreview,
        preserveFocus: !stillActive.isGroupActive,
      };
      deps.log?.(`[extension] Reopening startup-raced editor tab: ${stillActive.probeUri.path}`);
      if (stillActive.kind === 'text') {
        await deps.reopenTextTab(stillActive.probeUri, options);
      } else if (stillActive.originalUri && stillActive.modifiedUri) {
        await deps.reopenDiffTab(stillActive.originalUri, stillActive.modifiedUri, stillActive.label, options);
      }
    } catch (err) {
      deps.log?.(`[extension] Startup tab recovery skipped for ${candidate.probeUri.path}: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      inFlightKeys.delete(candidate.key);
    }
  };

  const scan = (): void => {
    if (disposed) {
      return;
    }
    for (const candidate of collectActiveAgentHostTabs(deps.getTabGroups(), authority)) {
      void recoverCandidate(candidate);
    }
  };

  const tabListener = deps.onDidChangeTabs?.(() => scan());
  const watchTimer = setTimeout(() => {
    tabListener?.dispose();
  }, watchWindowMs);
  if (typeof watchTimer.unref === 'function') {
    watchTimer.unref();
  }

  scan();

  return {
    dispose: () => {
      disposed = true;
      clearTimeout(watchTimer);
      tabListener?.dispose();
    },
  };
}

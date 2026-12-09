import * as path from 'node:path';
import * as vscode from 'vscode';
import {
  decodeAgentHostUriMeta,
  encodeBase64Url,
  isAgentHostWorkingTreeFileUri,
  type AgentHostUriMeta,
} from './agentHostUriUtils';
import {
  ExecuteCommandRequest,
  LanguageClient,
  type DynamicFeature,
  type ExecuteCommandParams,
  type ExecuteCommandRegistrationOptions,
  type FeatureState,
  type LanguageClientOptions,
  type RegistrationData,
  type ServerCapabilities,
  type ServerOptions,
  type StaticFeature,
} from 'vscode-languageclient/node';

const SUPPORTED_LANGUAGES = [
  'typescript',
  'typescriptreact',
  'javascript',
  'javascriptreact',
] as const;

const COMMAND_PREFIX = 'antigravity-ts.';
const TS_DEDUP_PLUGIN_NAME = 'antigravity-ts-dedup-plugin';
const TS_BRIDGE_AUTHORITY_ENV = 'ANTIGRAVITY_TS_BRIDGE_AUTHORITY';
const TS_NATIVE_EXTENSION_IDS = [
  'typescriptteam.vscode-typescript',
  'typescriptteam.vscode-typescript-nightly',
  'typescriptteam.native-preview',
] as const;

const CONFIG_SCOPES = [
  'globalValue',
  'workspaceValue',
  'workspaceFolderValue',
  'defaultLanguageValue',
  'globalLanguageValue',
  'workspaceLanguageValue',
  'workspaceFolderLanguageValue',
] as const;

function getConfigScopePriority(
  inspect: ReturnType<vscode.WorkspaceConfiguration['inspect']>,
): number {
  for (let i = CONFIG_SCOPES.length - 1; i >= 0; i--) {
    if (inspect?.[CONFIG_SCOPES[i]] !== undefined) {
      return i;
    }
  }
  return -1;
}

/**
 * Mirrors built-in `vscode.typescript-language-features` activation gating for
 * TypeScript 7 (`tsgo` Native Preview): when `js/ts.experimental.useTsgo` (or
 * legacy `typescript.experimental.useTsgo`) is true and a native-preview
 * extension is installed, built-in `tsserver` is disabled and `tsgo` only
 * registers on `file://` / `untitled:`, leaving `vscode-agent-host://` without
 * outline, folding, formatting, selection ranges, or linked editing unless our
 * bridge serves them.
 */
export function isTsgoActive(): boolean {
  const hasNativeExtension = TS_NATIVE_EXTENSION_IDS.some((id) =>
    Boolean(vscode.extensions.getExtension(id)),
  );
  if (!hasNativeExtension) {
    return false;
  }
  const unified = vscode.workspace.getConfiguration('js/ts');
  const legacy = vscode.workspace.getConfiguration('typescript');
  const unifiedPriority = getConfigScopePriority(unified.inspect<boolean>('experimental.useTsgo'));
  const legacyPriority = getConfigScopePriority(legacy.inspect<boolean>('experimental.useTsgo'));
  if (unifiedPriority >= 0 && unifiedPriority >= legacyPriority) {
    return unified.get<boolean>('experimental.useTsgo', false) === true;
  }
  return legacy.get<boolean>('experimental.useTsgo', false) === true;
}

export function isBuiltinTsServerActive(): boolean {
  if (!vscode.extensions.getExtension('vscode.typescript-language-features')) {
    return false;
  }
  return !isTsgoActive();
}

interface BuiltinTypeScriptApiV0 {
  configurePlugin(pluginId: string, configuration: Record<string, unknown>): void;
}

interface BuiltinTypeScriptExtensionExports {
  getAPI?(version: number): BuiltinTypeScriptApiV0 | undefined;
}

export {
  decodeAgentHostUriMeta,
  isAgentHostWorkingTreeFileUri,
  type AgentHostUriMeta,
};

/**
 * Defense-in-depth transport guard: `code2Protocol` converts every valid working-tree
 * `vscode-agent-host://` URI to `file://`, so any outgoing LSP request/notification
 * whose `textDocument.uri` (or `uri`) still starts with `vscode-agent-host:` came
 * from a rejected non-working-tree document (e.g. a `git-blob:` diff snapshot) and
 * must not be sent to `typescript-language-server`.
 */
export function hasBlockedAgentHostProtocolUri(params: unknown): boolean {
  if (!params || typeof params !== 'object') {
    return false;
  }
  const obj = params as { textDocument?: { uri?: unknown }; uri?: unknown };
  const docUri = obj.textDocument?.uri;
  if (typeof docUri === 'string' && docUri.startsWith('vscode-agent-host:')) {
    return true;
  }
  if (typeof obj.uri === 'string' && obj.uri.startsWith('vscode-agent-host:')) {
    return true;
  }
  return false;
}

/**
 * Tracks open VS Code document URIs per canonical `file://` path so multiple
 * VS Code URI variants pointing at the same local file never send duplicate
 * `textDocument/didOpen` or unmatched `textDocument/didClose` notifications to
 * `typescript-language-server`.
 */
export class OpenProtocolDocumentTracker {
  private readonly _openDocsByPath = new Map<string, Set<string>>();

  recordOpen(fsPath: string, docUriString: string): boolean {
    let set = this._openDocsByPath.get(fsPath);
    if (!set) {
      set = new Set<string>([docUriString]);
      this._openDocsByPath.set(fsPath, set);
      return true;
    }
    set.add(docUriString);
    return false;
  }

  recordClose(fsPath: string, docUriString: string): boolean {
    const set = this._openDocsByPath.get(fsPath);
    if (!set || !set.delete(docUriString)) {
      return false;
    }
    if (set.size === 0) {
      this._openDocsByPath.delete(fsPath);
      return true;
    }
    return false;
  }

  isOpen(fsPath: string): boolean {
    const set = this._openDocsByPath.get(fsPath);
    return Boolean(set && set.size > 0);
  }

  clear(): void {
    this._openDocsByPath.clear();
  }
}

const FILE_SCHEME_META_QUERY = `_ah=${encodeBase64Url(JSON.stringify({ scheme: 'file' }))}`;

export function toAgentHostFileUri(fsPath: string, authority: string): vscode.Uri {
  const normalizedPath = fsPath.startsWith('/') ? fsPath : `/${fsPath}`;
  return vscode.Uri.from({
    scheme: 'vscode-agent-host',
    authority,
    path: normalizedPath,
    query: FILE_SCHEME_META_QUERY,
  });
}

function namespaceCommandId(command: string): string {
  return command.startsWith(COMMAND_PREFIX) ? command : `${COMMAND_PREFIX}${command}`;
}

function rewriteCodeActionCommands(
  items: Array<vscode.Command | vscode.CodeAction> | null | undefined,
): Array<vscode.Command | vscode.CodeAction> | null | undefined {
  if (!items) {
    return items;
  }
  return items.map((item) => {
    if ('command' in item && item.command && typeof item.command === 'object') {
      item.command = {
        ...item.command,
        command: namespaceCommandId(item.command.command),
      };
      return item;
    }
    if ('command' in item && typeof item.command === 'string') {
      return {
        ...item,
        command: namespaceCommandId(item.command),
      };
    }
    return item;
  });
}

/**
 * Replaces vscode-languageclient's built-in ExecuteCommandFeature so server
 * commands advertised by typescript-language-server (such as
 * `_typescript.configurePlugin`) are registered under an `antigravity-ts.`
 * prefix instead of colliding with VS Code's built-in
 * `vscode.typescript-language-features` extension.
 */
class NamespacedExecuteCommandFeature implements DynamicFeature<ExecuteCommandRegistrationOptions> {
  private readonly _commands = new Map<string, vscode.Disposable[]>();

  constructor(private readonly _client: LanguageClient) {}

  getState(): FeatureState {
    return {
      kind: 'workspace',
      id: this.registrationType.method,
      registrations: this._commands.size > 0,
    };
  }

  get registrationType() {
    return ExecuteCommandRequest.type;
  }

  fillClientCapabilities(capabilities: { workspace?: { executeCommand?: { dynamicRegistration?: boolean } } }): void {
    capabilities.workspace = capabilities.workspace ?? {};
    capabilities.workspace.executeCommand = capabilities.workspace.executeCommand ?? {};
    capabilities.workspace.executeCommand.dynamicRegistration = true;
  }

  initialize(capabilities: ServerCapabilities): void {
    if (!capabilities.executeCommandProvider) {
      return;
    }
    this.register({
      id: `init-${Date.now()}`,
      registerOptions: { ...capabilities.executeCommandProvider },
    });
  }

  register(data: RegistrationData<ExecuteCommandRegistrationOptions>): void {
    const commands = data.registerOptions?.commands;
    if (!commands?.length) {
      return;
    }
    const disposables: vscode.Disposable[] = [];
    for (const rawCommand of commands) {
      const namespaced = namespaceCommandId(rawCommand);
      disposables.push(
        vscode.commands.registerCommand(namespaced, (...args: unknown[]) => {
          const params: ExecuteCommandParams = {
            command: rawCommand,
            arguments: args,
          };
          return this._client.sendRequest(ExecuteCommandRequest.type, params);
        }),
      );
    }
    this._commands.set(data.id, disposables);
  }

  unregister(id: string): void {
    const disposables = this._commands.get(id);
    if (disposables) {
      this._commands.delete(id);
      for (const d of disposables) {
        d.dispose();
      }
    }
  }

  clear(): void {
    for (const list of this._commands.values()) {
      for (const d of list) {
        d.dispose();
      }
    }
    this._commands.clear();
  }
}

class NamespacedCommandLanguageClient extends LanguageClient {
  override registerFeature(feature: StaticFeature | DynamicFeature<unknown>): void {
    if (
      'registrationType' in feature &&
      feature.registrationType?.method === ExecuteCommandRequest.type.method
    ) {
      super.registerFeature(new NamespacedExecuteCommandFeature(this));
      return;
    }
    super.registerFeature(feature);
  }
}

export class AntigravityTypeScriptBridge implements vscode.Disposable {
  private _client: LanguageClient | undefined;
  private _authority: string | undefined;
  private _startPromise: Promise<void> | undefined;
  private readonly _uriCache = new Map<string, vscode.Uri>();
  private readonly _openDocs = new OpenProtocolDocumentTracker();
  private _disposed = false;

  constructor(private readonly _output: vscode.LogOutputChannel) {}

  get isRunning(): boolean {
    return Boolean(this._client && this._client.isRunning());
  }

  get authority(): string | undefined {
    return this._authority;
  }

  async start(authority: string): Promise<void> {
    if (this._disposed) {
      return;
    }
    const enabled = vscode.workspace
      .getConfiguration('antigravityAgent')
      .get<boolean>('typescriptIntelligence', true);
    if (!enabled) {
      this._output.appendLine('[ts-bridge] Disabled by antigravityAgent.typescriptIntelligence setting.');
      return;
    }
    if (this._client && this._authority === authority && this._client.isRunning()) {
      return;
    }
    if (this._startPromise) {
      await this._startPromise;
      if (this._authority === authority && this._client?.isRunning()) {
        return;
      }
    }
    await this.stop();
    this._startPromise = this._startInternal(authority).finally(() => {
      this._startPromise = undefined;
    });
    return this._startPromise;
  }

  async stop(): Promise<void> {
    const client = this._client;
    this._client = undefined;
    this._authority = undefined;
    this._uriCache.clear();
    this._openDocs.clear();
    delete process.env[TS_BRIDGE_AUTHORITY_ENV];
    await this._configureBuiltinTsDedupPlugin(false, '');
    if (client) {
      try {
        await client.stop();
      } catch (err) {
        this._output.appendLine(
          `[ts-bridge] Error stopping language client: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }

  private async _configureBuiltinTsDedupPlugin(enabled: boolean, authority: string): Promise<void> {
    if (enabled && isTsgoActive()) {
      this._output.appendLine(
        '[ts-bridge] TypeScript 7 (useTsgo) active — skipping legacy tsserver dedup plugin and keeping outline/folding/formatting enabled.',
      );
      return;
    }
    const builtinTs = vscode.extensions.getExtension<BuiltinTypeScriptExtensionExports>(
      'vscode.typescript-language-features',
    );
    if (!builtinTs || (!enabled && !builtinTs.isActive)) {
      return;
    }
    try {
      const exportsObj = builtinTs.isActive ? builtinTs.exports : await builtinTs.activate();
      const api = exportsObj?.getAPI?.(0);
      if (api && typeof api.configurePlugin === 'function') {
        api.configurePlugin(TS_DEDUP_PLUGIN_NAME, { enabled, authority });
        this._output.appendLine(
          `[ts-bridge] Configured built-in TS dedup plugin (enabled=${enabled}, authority=${authority || 'none'})`,
        );
      }
    } catch (err) {
      this._output.appendLine(
        `[ts-bridge] Could not configure built-in TS dedup plugin: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  private async _startInternal(authority: string): Promise<void> {
    const tslsCliPath = require.resolve('typescript-language-server/lib/cli.mjs');
    const tsserverPath = require.resolve('typescript/lib/tsserver.js');
    const expectedAuthorityLower = authority.toLowerCase();

    const isOurHostUri = (uri: vscode.Uri): boolean =>
      isAgentHostWorkingTreeFileUri(uri, expectedAuthorityLower);

    const serverOptions: ServerOptions = {
      command: process.execPath,
      args: [tslsCliPath, '--stdio'],
      options: {
        env: {
          ...process.env,
          ELECTRON_RUN_AS_NODE: '1',
        },
      },
    };

    const documentSelector = SUPPORTED_LANGUAGES.map((language) => ({
      scheme: 'vscode-agent-host',
      language,
    }));

    const shouldServeAuxiliaryFeatures = (uri: vscode.Uri): boolean =>
      isOurHostUri(uri) && !isBuiltinTsServerActive();

    const clientOptions: LanguageClientOptions = {
      documentSelector,
      outputChannel: this._output,
      initializationOptions: {
        tsserver: {
          path: tsserverPath,
        },
        preferences: {
          includeCompletionsForModuleExports: true,
          includeCompletionsWithInsertText: true,
        },
      },
      uriConverters: {
        code2Protocol: (uri: vscode.Uri): string => {
          if (isOurHostUri(uri)) {
            const fsPath = path.resolve(uri.path);
            this._uriCache.set(fsPath, uri);
            return vscode.Uri.file(fsPath).toString();
          }
          return uri.toString();
        },
        protocol2Code: (value: string): vscode.Uri => {
          const parsed = vscode.Uri.parse(value);
          if (parsed.scheme === 'file') {
            const fsPath = path.resolve(parsed.fsPath);
            const cached = this._uriCache.get(fsPath);
            if (cached) {
              return cached;
            }
            return toAgentHostFileUri(fsPath, authority);
          }
          return parsed;
        },
      },
      middleware: {
        didOpen: (doc, next) => {
          if (!isOurHostUri(doc.uri)) {
            return Promise.resolve();
          }
          const fsPath = path.resolve(doc.uri.path);
          if (!this._openDocs.recordOpen(fsPath, doc.uri.toString())) {
            return Promise.resolve();
          }
          return next(doc);
        },
        didChange: (event, next) => {
          if (!isOurHostUri(event.document.uri)) {
            return Promise.resolve();
          }
          const fsPath = path.resolve(event.document.uri.path);
          return this._openDocs.isOpen(fsPath) ? next(event) : Promise.resolve();
        },
        didClose: (doc, next) => {
          if (!isOurHostUri(doc.uri)) {
            return Promise.resolve();
          }
          const fsPath = path.resolve(doc.uri.path);
          if (!this._openDocs.recordClose(fsPath, doc.uri.toString())) {
            return Promise.resolve();
          }
          return next(doc);
        },
        didSave: (doc, next) => {
          if (!isOurHostUri(doc.uri)) {
            return Promise.resolve();
          }
          const fsPath = path.resolve(doc.uri.path);
          return this._openDocs.isOpen(fsPath) ? next(doc) : Promise.resolve();
        },
        provideHover: (doc, pos, token, next) =>
          isOurHostUri(doc.uri) ? next(doc, pos, token) : undefined,
        provideDefinition: (doc, pos, token, next) =>
          isOurHostUri(doc.uri) ? next(doc, pos, token) : undefined,
        provideDeclaration: (doc, pos, token, next) =>
          isOurHostUri(doc.uri) ? next(doc, pos, token) : undefined,
        provideTypeDefinition: (doc, pos, token, next) =>
          isOurHostUri(doc.uri) ? next(doc, pos, token) : undefined,
        provideImplementation: (doc, pos, token, next) =>
          isOurHostUri(doc.uri) ? next(doc, pos, token) : undefined,
        provideReferences: (doc, pos, ctx, token, next) =>
          isOurHostUri(doc.uri) ? next(doc, pos, ctx, token) : undefined,
        provideCompletionItem: (doc, pos, ctx, token, next) =>
          isOurHostUri(doc.uri) ? next(doc, pos, ctx, token) : undefined,
        provideSignatureHelp: (doc, pos, ctx, token, next) =>
          isOurHostUri(doc.uri) ? next(doc, pos, ctx, token) : undefined,
        provideDocumentSymbols: (doc, token, next) =>
          shouldServeAuxiliaryFeatures(doc.uri) ? next(doc, token) : undefined,
        provideFoldingRanges: (doc, ctx, token, next) =>
          shouldServeAuxiliaryFeatures(doc.uri) ? next(doc, ctx, token) : undefined,
        provideDocumentFormattingEdits: (doc, opts, token, next) =>
          shouldServeAuxiliaryFeatures(doc.uri) ? next(doc, opts, token) : undefined,
        provideDocumentRangeFormattingEdits: (doc, range, opts, token, next) =>
          shouldServeAuxiliaryFeatures(doc.uri) ? next(doc, range, opts, token) : undefined,
        provideDocumentRangesFormattingEdits: (doc, ranges, opts, token, next) =>
          shouldServeAuxiliaryFeatures(doc.uri) ? next(doc, ranges, opts, token) : undefined,
        provideOnTypeFormattingEdits: (doc, pos, ch, opts, token, next) =>
          shouldServeAuxiliaryFeatures(doc.uri) ? next(doc, pos, ch, opts, token) : undefined,
        provideSelectionRanges: (doc, positions, token, next) =>
          shouldServeAuxiliaryFeatures(doc.uri) ? next(doc, positions, token) : undefined,
        provideLinkedEditingRange: (doc, pos, token, next) =>
          shouldServeAuxiliaryFeatures(doc.uri) ? next(doc, pos, token) : undefined,
        provideDocumentHighlights: (doc, pos, token, next) =>
          isOurHostUri(doc.uri) ? next(doc, pos, token) : undefined,
        provideCodeLenses: (doc, token, next) =>
          isOurHostUri(doc.uri) ? next(doc, token) : undefined,
        provideDocumentLinks: (doc, token, next) =>
          isOurHostUri(doc.uri) ? next(doc, token) : undefined,
        provideDocumentColors: (doc, token, next) =>
          isOurHostUri(doc.uri) ? next(doc, token) : undefined,
        provideInlayHints: (doc, viewPort, token, next) =>
          isOurHostUri(doc.uri) ? next(doc, viewPort, token) : undefined,
        provideInlineCompletionItems: (doc, pos, ctx, token, next) =>
          isOurHostUri(doc.uri) ? next(doc, pos, ctx, token) : undefined,
        provideInlineValues: (doc, viewPort, ctx, token, next) =>
          isOurHostUri(doc.uri) ? next(doc, viewPort, ctx, token) : undefined,
        provideDocumentSemanticTokens: (doc, token, next) =>
          isOurHostUri(doc.uri) ? next(doc, token) : undefined,
        provideDocumentSemanticTokensEdits: (doc, previousResultId, token, next) =>
          isOurHostUri(doc.uri) ? next(doc, previousResultId, token) : undefined,
        provideDocumentRangeSemanticTokens: (doc, range, token, next) =>
          isOurHostUri(doc.uri) ? next(doc, range, token) : undefined,
        provideDiagnostics: (docOrUri, previousResultId, token, next) => {
          const uri = 'uri' in docOrUri ? docOrUri.uri : docOrUri;
          return isOurHostUri(uri) ? next(docOrUri, previousResultId, token) : undefined;
        },
        prepareCallHierarchy: (doc, pos, token, next) =>
          isOurHostUri(doc.uri) ? next(doc, pos, token) : undefined,
        prepareTypeHierarchy: (doc, pos, token, next) =>
          isOurHostUri(doc.uri) ? next(doc, pos, token) : undefined,
        provideCodeActions: async (doc, range, ctx, token, next) => {
          if (!isOurHostUri(doc.uri)) {
            return undefined;
          }
          const result = await next(doc, range, ctx, token);
          return rewriteCodeActionCommands(result);
        },
        provideRenameEdits: (doc, pos, newName, token, next) =>
          isOurHostUri(doc.uri) ? next(doc, pos, newName, token) : undefined,
        prepareRename: (doc, pos, token, next) =>
          isOurHostUri(doc.uri) ? next(doc, pos, token) : undefined,
        sendRequest: (type, param, token, next) => {
          if (hasBlockedAgentHostProtocolUri(param)) {
            return Promise.resolve(null as never);
          }
          return next(type, param, token);
        },
        sendNotification: (type, next, params) => {
          if (hasBlockedAgentHostProtocolUri(params)) {
            return Promise.resolve();
          }
          return next(type, params);
        },
      },
    };

    const client = new NamespacedCommandLanguageClient(
      'antigravity-typescript-bridge',
      'Antigravity TypeScript Bridge',
      serverOptions,
      clientOptions,
    );

    this._output.appendLine(
      `[ts-bridge] Starting TypeScript LSP for authority=${authority} (tsserver=${tsserverPath})`,
    );
    // Expose authority via env before configuring built-in TS so both syntax
    // and semantic tsserver processes suppress duplicate single-file results.
    process.env[TS_BRIDGE_AUTHORITY_ENV] = authority;
    await this._configureBuiltinTsDedupPlugin(true, authority);
    await client.start();
    if (this._disposed) {
      await client.stop();
      return;
    }
    this._client = client;
    this._authority = authority;
    this._output.appendLine(`[ts-bridge] TypeScript LSP ready for vscode-agent-host://${authority}`);
  }

  dispose(): void {
    this._disposed = true;
    void this.stop();
  }
}

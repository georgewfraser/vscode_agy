'use strict';

/**
 * Official TypeScript Server Plugin contributed by Antigravity Agent.
 *
 * VS Code's built-in `vscode.typescript-language-features` extension registers
 * several language features (hover, completions, definitions, references,
 * signature help, document highlights) on `selector.syntax` (all schemes),
 * feeding `vscode-agent-host://` documents to tsserver under an in-memory
 * `^/vscode-agent-host/<authority>/...` path without project/tsconfig context.
 *
 * When Antigravity's semantic TypeScript LSP bridge is active for our host
 * authority, this plugin suppresses those overlapping single-file responses
 * strictly for `^/vscode-agent-host/<authority>/...` paths so VS Code displays
 * a single semantic hover/completion/definition with zero duplicates, while
 * leaving `file://`, `untitled:`, and all other hosts untouched.
 */

let enabled = Boolean(process.env.ANTIGRAVITY_TS_BRIDGE_AUTHORITY);
let authorityLower = String(process.env.ANTIGRAVITY_TS_BRIDGE_AUTHORITY || '').toLowerCase();

function applyConfig(config) {
  if (!config || typeof config !== 'object') {
    return;
  }
  if (typeof config.enabled === 'boolean') {
    enabled = config.enabled;
  }
  if (typeof config.authority === 'string') {
    authorityLower = config.authority.toLowerCase();
  }
}

function shouldSuppress(fileName) {
  if (!enabled || !authorityLower || typeof fileName !== 'string') {
    return false;
  }
  const normalized = fileName.replace(/\\/g, '/').toLowerCase();
  return (
    normalized.startsWith(`^/vscode-agent-host/${authorityLower}/`) ||
    normalized.startsWith(`/vscode-agent-host/${authorityLower}/`)
  );
}

const UNDEFINED_METHODS = [
  'getQuickInfoAtPosition',
  'getCompletionsAtPosition',
  'getCompletionEntryDetails',
  'getDefinitionAtPosition',
  'getDefinitionAndBoundSpan',
  'getTypeDefinitionAtPosition',
  'findReferences',
  'getReferencesAtPosition',
  'getSignatureHelpItems',
  'getDocumentHighlights',
];

const EMPTY_ARRAY_METHODS = [
  'getSyntacticDiagnostics',
  'getSemanticDiagnostics',
  'getSuggestionDiagnostics',
];

function init() {
  return {
    create(info) {
      applyConfig(info && info.config);

      const original = info.languageService;
      const proxy = Object.create(null);

      for (const key of Object.keys(original)) {
        const value = original[key];
        proxy[key] = typeof value === 'function' ? (...args) => value.apply(original, args) : value;
      }

      for (const method of UNDEFINED_METHODS) {
        if (typeof original[method] === 'function') {
          proxy[method] = (fileName, ...rest) => {
            if (shouldSuppress(fileName)) {
              return undefined;
            }
            return original[method].call(original, fileName, ...rest);
          };
        }
      }

      for (const method of EMPTY_ARRAY_METHODS) {
        if (typeof original[method] === 'function') {
          proxy[method] = (fileName, ...rest) => {
            if (shouldSuppress(fileName)) {
              return [];
            }
            return original[method].call(original, fileName, ...rest);
          };
        }
      }

      return proxy;
    },

    onConfigurationChanged(newConfig) {
      applyConfig(newConfig);
    },
  };
}

module.exports = init;

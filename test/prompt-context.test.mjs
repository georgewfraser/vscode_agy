import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const vscodeRoot = path.resolve(process.env.VSCODE_SOURCE_ROOT ?? path.join(repoRoot, '..', 'vscode'));
const promptContextEntry = path.join(
  vscodeRoot,
  'src',
  'vs',
  'platform',
  'agentHost',
  'node',
  'antigravity',
  'antigravityPromptContext.ts',
);
const uriEntry = path.join(vscodeRoot, 'src', 'vs', 'base', 'common', 'uri.ts');

async function loadBundledModule(entryPoint) {
  const result = await esbuild.build({
    entryPoints: [entryPoint],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node',
    target: 'node22',
    logLevel: 'silent',
  });
  const code = result.outputFiles[0].text;
  return import(`data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`);
}

const [{ buildAntigravityPromptBlocks }, { URI }] = await Promise.all([
  loadBundledModule(promptContextEntry),
  loadBundledModule(uriEntry),
]);

test('buildAntigravityPromptBlocks drops ambient workspace context reminders (empty and shared Browser Pages)', () => {
  const unsharedBrowserReminder = [
    'No browser pages are currently shared with you.',
    '',
    '1 page is open but not shared.',
    "Use the 'open_browser_page' tool to open a new page or to help the user share an existing page.",
  ].join('\n');

  const sharedBrowserReminder = [
    'The following browser pages are currently shared with you and can be interacted with using the browser tools:',
    '- [96ebeafa-43f2-4679-9996-55dd5180c451] Example Domain (https://example.com/) (active)',
  ].join('\n');

  assert.deepEqual(
    buildAntigravityPromptBlocks('fix the build', [
      {
        type: 'simple',
        label: 'Browser Pages',
        displayKind: 'workspace',
        modelRepresentation: unsharedBrowserReminder,
      },
    ]),
    [{ type: 'text', text: 'fix the build' }],
  );

  assert.deepEqual(
    buildAntigravityPromptBlocks('run tests', [
      {
        type: 'simple',
        label: 'Browser Pages',
        displayKind: 'workspace',
        modelRepresentation: sharedBrowserReminder,
      },
    ]),
    [{ type: 'text', text: 'run tests' }],
  );
});

test('buildAntigravityPromptBlocks preserves explicit browser, element, paste, file selection, and image attachments', () => {
  const attachments = [
    {
      type: 'simple',
      label: 'Browser Pages',
      displayKind: 'workspace',
      modelRepresentation: 'No browser pages are currently shared with you.',
    },
    {
      type: 'resource',
      uri: URI.file('/tmp/skill/SKILL.md').toString(),
      label: 'my-skill',
      displayKind: 'skill',
    },
    {
      type: 'resource',
      uri: URI.file('/tmp/app/index.ts').toString(),
      label: 'index.ts',
      displayKind: 'selection',
      selection: {
        range: {
          start: { line: 9, character: 0 },
          end: { line: 25, character: 0 },
        },
      },
    },
    {
      type: 'resource',
      uri: URI.file('/tmp/app/single.ts').toString(),
      label: 'single.ts',
      displayKind: 'selection',
      selection: {
        range: {
          start: { line: 4, character: 2 },
          end: { line: 4, character: 18 },
        },
      },
    },
    {
      type: 'simple',
      label: 'Example Domain',
      displayKind: 'browser',
      modelRepresentation: 'Browser page: Example Domain. The pageId is "abc-123".',
    },
    {
      type: 'simple',
      label: 'Explicit paste',
      modelRepresentation: 'pasted snippet',
    },
    {
      type: 'embeddedResource',
      label: 'screenshot.png',
      contentType: 'image/png',
      data: 'iVBORw0KGgo=',
    },
  ];

  const blocks = buildAntigravityPromptBlocks('explain this', attachments);
  assert.deepEqual(blocks, [
    {
      type: 'text',
      text: [
        'explain this',
        '',
        'Attached file: /tmp/app/index.ts (lines 10-25)',
        'Attached file: /tmp/app/single.ts (line 5)',
        'Browser page: Example Domain. The pageId is "abc-123".',
        'pasted snippet',
      ].join('\n'),
    },
    {
      type: 'image',
      data: 'iVBORw0KGgo=',
      mimeType: 'image/png',
    },
  ]);
});

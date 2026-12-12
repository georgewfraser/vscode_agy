import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import * as esbuild from 'esbuild';
import {
  AGENT_HOST_OVERLAY_SRC,
  createVscodeSourceOverlayPlugin,
  ensureVscodeSourceRoot,
} from '../scripts/vscode-source.mjs';

const vscodeRoot = ensureVscodeSourceRoot();
const vscodeSrcDir = path.join(vscodeRoot, 'src');
const overlayPlugin = createVscodeSourceOverlayPlugin(AGENT_HOST_OVERLAY_SRC, vscodeSrcDir);
const promptContextEntry = path.join(
  AGENT_HOST_OVERLAY_SRC,
  'vs',
  'platform',
  'agentHost',
  'node',
  'antigravity',
  'antigravityPromptContext.ts',
);
const uriEntry = path.join(vscodeSrcDir, 'vs', 'base', 'common', 'uri.ts');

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

const [{ buildAntigravityPromptBlocks, parseReplayedUserChunk }, { URI }] = await Promise.all([
  loadBundledModule(promptContextEntry),
  loadBundledModule(uriEntry),
]);

const BROWSER_PAGES_CONTEXT = [
  'No browser pages are currently shared with you.',
  '',
  '1 page is open but not shared.',
  "Use the 'open_browser_page' tool to open a new page or to help the user share an existing page.",
].join('\n');

test('buildAntigravityPromptBlocks keeps prompt text clean and sends VS Code attachments as native ACP blocks', () => {
  const fileUri = URI.file('/tmp/app/index.ts').toString();
  const selUri = URI.file('/tmp/app/sel.ts').toString();

  const blocks = buildAntigravityPromptBlocks('lets fill out our set of primitives', [
    {
      type: 'simple',
      label: 'Browser Pages',
      displayKind: 'workspace',
      modelRepresentation: BROWSER_PAGES_CONTEXT,
    },
    {
      type: 'resource',
      uri: URI.file('/tmp/skill/SKILL.md').toString(),
      label: 'my-skill',
      displayKind: 'skill',
    },
    {
      type: 'resource',
      uri: fileUri,
      label: 'index.ts',
      displayKind: 'document',
    },
    {
      type: 'resource',
      uri: selUri,
      label: 'sel.ts',
      displayKind: 'selection',
      selection: {
        range: {
          start: { line: 9, character: 0 },
          end: { line: 25, character: 0 },
        },
      },
    },
    {
      type: 'embeddedResource',
      label: 'unsaved.ts',
      contentType: 'text/plain',
      data: Buffer.from('const x = 1;', 'utf8').toString('base64'),
    },
    {
      type: 'embeddedResource',
      label: 'screenshot.png',
      contentType: 'image/png',
      data: 'iVBORw0KGgo=',
    },
  ]);

  assert.equal(blocks.length, 6);
  // 1. Primary text block is strictly the user's prompt.
  assert.deepEqual(blocks[0], { type: 'text', text: 'lets fill out our set of primitives' });
  // 2. Simple workspace attachment becomes a native ACP `resource` block.
  assert.equal(blocks[1].type, 'resource');
  assert.equal(blocks[1].resource.text, BROWSER_PAGES_CONTEXT);
  assert.ok(blocks[1].resource.uri.startsWith('vscode-context://simple?'));
  // 3. Whole-file resource becomes a native ACP `resource_link` block.
  assert.deepEqual(blocks[2], {
    type: 'resource_link',
    uri: fileUri,
    name: 'index.ts',
  });
  // 4. Selection resource carries path + line range in an ACP `resource` block.
  assert.equal(blocks[3].type, 'resource');
  assert.equal(blocks[3].resource.text, 'Attached file: /tmp/app/sel.ts (lines 10-25)');
  assert.ok(blocks[3].resource.uri.startsWith('vscode-context://selection?'));
  // 5. Textual embedded resource becomes an ACP `resource` block.
  assert.equal(blocks[4].type, 'resource');
  assert.equal(blocks[4].resource.text, 'const x = 1;');
  // 6. Image embedded resource becomes a native ACP `image` block.
  assert.deepEqual(blocks[5], {
    type: 'image',
    data: 'iVBORw0KGgo=',
    mimeType: 'image/png',
  });
});

test('parseReplayedUserChunk separates prompt text from replayed ACP resource and resource_link chunks', () => {
  const fileUri = URI.file('/tmp/app/index.ts').toString();
  const selUri = URI.file('/tmp/app/sel.ts').toString();
  const blocks = buildAntigravityPromptBlocks('lets fill out our set of primitives', [
    {
      type: 'simple',
      label: 'Browser Pages',
      displayKind: 'workspace',
      modelRepresentation: BROWSER_PAGES_CONTEXT,
    },
    {
      type: 'resource',
      uri: fileUri,
      label: 'index.ts',
      displayKind: 'document',
    },
    {
      type: 'resource',
      uri: selUri,
      label: 'sel.ts',
      displayKind: 'selection',
      selection: {
        range: {
          start: { line: 9, character: 0 },
          end: { line: 25, character: 0 },
        },
      },
    },
  ]);

  // Simulate exact `agy acp` `session/load` replay chunks for each block.
  const simulatedUpdates = [
    { sessionUpdate: 'user_message_chunk', content: blocks[0] },
    {
      sessionUpdate: 'user_message_chunk',
      content: { type: 'text', text: `\nContent of ${blocks[1].resource.uri}:\n${blocks[1].resource.text}\n` },
    },
    { sessionUpdate: 'user_message_chunk', content: blocks[2] },
    {
      sessionUpdate: 'user_message_chunk',
      content: { type: 'text', text: `\nContent of ${blocks[3].resource.uri}:\n${blocks[3].resource.text}\n` },
    },
  ];

  let userText = '';
  const attachments = [];
  for (const u of simulatedUpdates) {
    const parsed = parseReplayedUserChunk(u);
    if (parsed.attachment) {
      attachments.push(parsed.attachment);
    } else if (parsed.text) {
      userText += parsed.text;
    }
  }

  assert.equal(userText, 'lets fill out our set of primitives');
  assert.deepEqual(attachments, [
    {
      type: 'simple',
      label: 'Browser Pages',
      displayKind: 'workspace',
      modelRepresentation: BROWSER_PAGES_CONTEXT,
    },
    {
      type: 'resource',
      uri: fileUri,
      label: 'index.ts',
      displayKind: 'document',
    },
    {
      type: 'resource',
      uri: selUri,
      label: 'sel.ts',
      displayKind: 'selection',
      selection: {
        range: {
          start: { line: 9, character: 0 },
          end: { line: 24, character: 0 },
        },
      },
    },
  ]);

  // Direct ACP `resource` chunk format is also handled if a future agy version emits it directly.
  assert.deepEqual(
    parseReplayedUserChunk({
      sessionUpdate: 'user_message_chunk',
      content: blocks[1],
    }),
    {
      attachment: {
        type: 'simple',
        label: 'Browser Pages',
        displayKind: 'workspace',
        modelRepresentation: BROWSER_PAGES_CONTEXT,
      },
    },
  );
});

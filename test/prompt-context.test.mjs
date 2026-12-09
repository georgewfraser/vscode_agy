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

const [promptContext, uriMod] = await Promise.all([
  loadBundledModule(promptContextEntry),
  loadBundledModule(uriEntry),
]);

const {
  buildAntigravityPromptBlocks,
  createPromptContextTracker,
  isEmptyBrowserPagesContext,
  parseReplayedUserMessage,
} = promptContext;
const { URI } = uriMod;

const EMPTY_BROWSER_REMINDER = [
  'No browser pages are currently shared with you.',
  '',
  '1 page is open but not shared.',
  "Use the 'open_browser_page' tool to open a new page or to help the user share an existing page.",
].join('\n');

const SHARED_BROWSER_PAGES_1 = [
  'The following browser pages are currently shared with you and can be interacted with using the browser tools:',
  '- [96ebeafa-43f2-4679-9996-55dd5180c451] Example Domain (https://example.com/) (active)',
].join('\n');

const SHARED_BROWSER_PAGES_2 = [
  'The following browser pages are currently shared with you and can be interacted with using the browser tools:',
  '- [96ebeafa-43f2-4679-9996-55dd5180c451] Example Domain (https://example.com/) (not visible)',
  '- [de1e61f6-c87f-4a01-a52d-8b7f23396c9a] Local App (http://127.0.0.1:3000/) (active)',
  '',
  '2 pages are open but not shared.',
  "Use the 'open_browser_page' tool to open a new page or to help the user share an existing page.",
  '',
  '1 page is open but cannot be shared because network policy blocks the current address.',
  '',
  'Network domain policy is active. Blocked requests may fail with `net::ERR_BLOCKED_BY_CLIENT`.',
].join('\n');

test('isEmptyBrowserPagesContext identifies empty browser page reminders only', () => {
  assert.equal(isEmptyBrowserPagesContext(EMPTY_BROWSER_REMINDER), true);
  assert.equal(isEmptyBrowserPagesContext('No browser pages are currently shared with you.'), true);
  assert.equal(isEmptyBrowserPagesContext(SHARED_BROWSER_PAGES_1), false);
  assert.equal(isEmptyBrowserPagesContext('Regular workspace info'), false);
});

test('buildAntigravityPromptBlocks drops empty Browser Pages workspace reminders on every turn', () => {
  const tracker = createPromptContextTracker();
  const attachments = [
    {
      type: 'simple',
      label: 'Browser Pages',
      displayKind: 'workspace',
      modelRepresentation: EMPTY_BROWSER_REMINDER,
    },
  ];

  const turn1 = buildAntigravityPromptBlocks('fix the build', attachments, [], tracker);
  assert.deepEqual(turn1, [{ type: 'text', text: 'fix the build' }]);

  const turn2 = buildAntigravityPromptBlocks('run tests', attachments, [], tracker);
  assert.deepEqual(turn2, [{ type: 'text', text: 'run tests' }]);
});

test('buildAntigravityPromptBlocks deduplicates shared workspace context across turns and re-sends only on change', () => {
  const tracker = createPromptContextTracker();
  const shared1 = [
    {
      type: 'simple',
      label: 'Browser Pages',
      displayKind: 'workspace',
      modelRepresentation: SHARED_BROWSER_PAGES_1,
    },
  ];
  const shared2 = [
    {
      type: 'simple',
      label: 'Browser Pages',
      displayKind: 'workspace',
      modelRepresentation: SHARED_BROWSER_PAGES_2,
    },
  ];
  const unshared = [
    {
      type: 'simple',
      label: 'Browser Pages',
      displayKind: 'workspace',
      modelRepresentation: EMPTY_BROWSER_REMINDER,
    },
  ];

  // Turn 1: shared pages included ONCE after the prompt text.
  const turn1 = buildAntigravityPromptBlocks('inspect the page', shared1, [], tracker);
  assert.deepEqual(turn1, [{ type: 'text', text: `inspect the page\n\n${SHARED_BROWSER_PAGES_1}` }]);

  // Turn 2: unchanged shared pages are NOT repeated.
  const turn2 = buildAntigravityPromptBlocks('click login', shared1, [], tracker);
  assert.deepEqual(turn2, [{ type: 'text', text: 'click login' }]);

  // Turn 3: changed shared pages are sent once.
  const turn3 = buildAntigravityPromptBlocks('check local app', shared2, [], tracker);
  assert.deepEqual(turn3, [{ type: 'text', text: `check local app\n\n${SHARED_BROWSER_PAGES_2}` }]);

  // Turn 4: all pages unshared -> empty reminder dropped and cache cleared.
  const turn4 = buildAntigravityPromptBlocks('back to code', unshared, [], tracker);
  assert.deepEqual(turn4, [{ type: 'text', text: 'back to code' }]);

  // Turn 5: page shared again later -> sent once again.
  const turn5 = buildAntigravityPromptBlocks('check page again', shared1, [], tracker);
  assert.deepEqual(turn5, [{ type: 'text', text: `check page again\n\n${SHARED_BROWSER_PAGES_1}` }]);
});

test('buildAntigravityPromptBlocks deduplicates additional workspace roots across turns', () => {
  const tracker = createPromptContextTracker();
  const rootA = [URI.file('/tmp/root-a')];
  const rootAB = [URI.file('/tmp/root-a'), URI.file('/tmp/root-b')];

  const turn1 = buildAntigravityPromptBlocks('first', undefined, rootA, tracker);
  assert.equal(turn1[0].text, 'first\n\nAdditional workspace roots: /tmp/root-a');

  const turn2 = buildAntigravityPromptBlocks('second', undefined, rootA, tracker);
  assert.equal(turn2[0].text, 'second');

  const turn3 = buildAntigravityPromptBlocks('third', undefined, rootAB, tracker);
  assert.equal(turn3[0].text, 'third\n\nAdditional workspace roots: /tmp/root-a, /tmp/root-b');
});

test('buildAntigravityPromptBlocks handles Resource selections with TextSelection.range, skips skills, and preserves images', () => {
  const tracker = createPromptContextTracker();
  const attachments = [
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
          end: { line: 25, character: 0 }, // exclusive trailing newline -> lines 10-25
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
      type: 'embeddedResource',
      label: 'screenshot.png',
      contentType: 'image/png',
      data: 'iVBORw0KGgo=',
    },
    {
      type: 'simple',
      label: 'Explicit paste',
      modelRepresentation: 'pasted snippet',
    },
  ];

  const blocks = buildAntigravityPromptBlocks('explain this', attachments, [], tracker);
  assert.equal(blocks.length, 2);
  assert.deepEqual(blocks[0], {
    type: 'text',
    text: [
      'explain this',
      '',
      'Attached file: /tmp/app/index.ts (lines 10-25)',
      'Attached file: /tmp/app/single.ts (line 5)',
      'pasted snippet',
    ].join('\n'),
  });
  assert.deepEqual(blocks[1], {
    type: 'image',
    data: 'iVBORw0KGgo=',
    mimeType: 'image/png',
  });
});

test('parseReplayedUserMessage strips exact legacy Browser Pages prefix from user screenshot', () => {
  const raw = `${EMPTY_BROWSER_REMINDER}\n\nlets fill out our set of primitives and stop when we get to something that needs api changes`;
  const parsed = parseReplayedUserMessage(raw);
  assert.equal(
    parsed.text,
    'lets fill out our set of primitives and stop when we get to something that needs api changes',
  );
  assert.deepEqual(parsed.attachments, []);
});

test('parseReplayedUserMessage strips combined legacy Browser Pages + Attached file and restores attachment chip', () => {
  const raw = [
    EMPTY_BROWSER_REMINDER,
    'Attached file: /Users/george/Documents/mother/api_rebuild/src/components/column.ts',
    '',
    'show me what a simple container example looks like',
  ].join('\n');

  const parsed = parseReplayedUserMessage(raw);
  assert.equal(parsed.text, 'show me what a simple container example looks like');
  assert.deepEqual(parsed.attachments, [
    {
      type: 'resource',
      uri: URI.file('/Users/george/Documents/mother/api_rebuild/src/components/column.ts').toString(),
      label: 'column.ts',
      displayKind: 'document',
    },
  ]);

  const legacyLocation = [
    'Attached location: /Users/george/Documents/mother/api/src/components/scroll.ts:31-35',
    EMPTY_BROWSER_REMINDER,
    '',
    'why is scroll offset off by one?',
  ].join('\n');
  const parsedLoc = parseReplayedUserMessage(legacyLocation);
  assert.equal(parsedLoc.text, 'why is scroll offset off by one?');
  assert.deepEqual(parsedLoc.attachments, [
    {
      type: 'resource',
      uri: URI.file('/Users/george/Documents/mother/api/src/components/scroll.ts').toString(),
      label: 'scroll.ts',
      displayKind: 'selection',
      selection: {
        range: {
          start: { line: 30, character: 0 },
          end: { line: 34, character: 0 },
        },
      },
    },
  ]);
});

test('parseReplayedUserMessage strips legacy [VS Code Integrated Browser] and duplicate browser blocks', () => {
  const raw = [
    '[VS Code Integrated Browser]',
    'No browser pages are currently shared with you.',
    '',
    '1 page is open but not shared.',
    "Use the 'open_browser_page' tool to open a new page.",
    'Note: You can call `mcp_vscode_open_browser_page` (omitting `url` to prompt the user).',
    'Use the `mcp_vscode_*` Integrated Browser tools (`open_browser_page`, `read_page`) to interact.',
    EMPTY_BROWSER_REMINDER,
    '',
    'actual user question',
  ].join('\n');

  const parsed = parseReplayedUserMessage(raw);
  assert.equal(parsed.text, 'actual user question');
  assert.deepEqual(parsed.attachments, []);
});

test('parseReplayedUserMessage strips leading and trailing shared browser pages + roots + attached selections', () => {
  // Leading shared browser pages (legacy session).
  const leadingRaw = `${SHARED_BROWSER_PAGES_2}\n\nverify the layout`;
  assert.deepEqual(parseReplayedUserMessage(leadingRaw), {
    text: 'verify the layout',
    attachments: [],
  });

  // Trailing context (new format: prompt first, then \n\n + injected blocks).
  const tracker = createPromptContextTracker();
  const blocks = buildAntigravityPromptBlocks(
    'Paragraph one.\n\nParagraph two.',
    [
      {
        type: 'simple',
        label: 'Browser Pages',
        displayKind: 'workspace',
        modelRepresentation: SHARED_BROWSER_PAGES_2,
      },
      {
        type: 'resource',
        uri: URI.file('/tmp/repo/foo.ts').toString(),
        label: 'foo.ts',
        displayKind: 'selection',
        selection: {
          range: {
            start: { line: 9, character: 0 },
            end: { line: 24, character: 5 },
          },
        },
      },
    ],
    [URI.file('/tmp/extra-root')],
    tracker,
  );

  const roundTripped = parseReplayedUserMessage(blocks[0].text);
  assert.equal(roundTripped.text, 'Paragraph one.\n\nParagraph two.');
  assert.deepEqual(roundTripped.attachments, [
    {
      type: 'resource',
      uri: URI.file('/tmp/repo/foo.ts').toString(),
      label: 'foo.ts',
      displayKind: 'selection',
      selection: {
        range: {
          start: { line: 9, character: 0 },
          end: { line: 24, character: 0 },
        },
      },
    },
  ]);
});

test('parseReplayedUserMessage leaves normal prompts byte-for-byte untouched and never blanks standalone text', () => {
  const normal = 'explain how open_browser_page works\r\n\r\n- item 1\r\n- item 2';
  assert.deepEqual(parseReplayedUserMessage(normal), {
    text: normal,
    attachments: [],
  });

  // If a turn somehow contains ONLY the empty browser reminder and no user text/attachments, keep it.
  const onlyReminder = 'No browser pages are currently shared with you.';
  assert.deepEqual(parseReplayedUserMessage(onlyReminder), {
    text: onlyReminder,
    attachments: [],
  });

  // Attachment-only turn (empty prompt + Attached file) preserves the attachment cleanly.
  const attachmentOnly = 'Attached file: /tmp/only.ts';
  assert.deepEqual(parseReplayedUserMessage(attachmentOnly), {
    text: '',
    attachments: [
      {
        type: 'resource',
        uri: URI.file('/tmp/only.ts').toString(),
        label: 'only.ts',
        displayKind: 'document',
      },
    ],
  });
});

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { applyEdits, modify, parse } from 'jsonc-parser';

const root = fileURLToPath(new URL('../', import.meta.url));

function run(command, args, capture = false) {
	const result = spawnSync(command, args, {
		cwd: root,
		stdio: capture ? ['ignore', 'pipe', 'inherit'] : 'inherit',
		encoding: 'utf8',
	});
	if (result.error) {
		throw new Error(`Could not run ${command}: ${result.error.message}`);
	}
	if (result.status !== 0) {
		throw new Error(`${command} failed (${result.signal ?? result.status}).`);
	}
	return result.stdout?.trim();
}

function findInsidersCli() {
	const candidates = [
		process.env.VSCODE_INSIDERS_CLI,
		'code-insiders',
		'/Applications/Visual Studio Code - Insiders.app/Contents/Resources/app/bin/code',
	].filter(Boolean);

	for (const candidate of candidates) {
		const probe = spawnSync(candidate, ['--version'], { stdio: 'pipe', encoding: 'utf8' });
		if (!probe.error && probe.status === 0) {
			return { cli: candidate, version: probe.stdout.trim().split('\n')[0] };
		}
	}
	throw new Error(
		'Could not find VS Code Insiders CLI (`code-insiders`). Install VS Code Insiders or set VSCODE_INSIDERS_CLI.'
	);
}

function enableProposedApiInArgv(argvPath, extensionId) {
	const original = existsSync(argvPath) ? readFileSync(argvPath, 'utf8') : '{\n}\n';
	const parsed = parse(original) ?? {};
	const current = Array.isArray(parsed['enable-proposed-api'])
		? [...parsed['enable-proposed-api']]
		: [];

	if (current.includes(extensionId)) {
		return false;
	}

	current.push(extensionId);
	const edits = modify(original, ['enable-proposed-api'], current, {
		formattingOptions: { tabSize: 4, insertSpaces: true, eol: '\n' },
	});
	const updated = applyEdits(original, edits);
	mkdirSync(dirname(argvPath), { recursive: true });
	writeFileSync(argvPath, updated, 'utf8');
	return true;
}

try {
	const { values } = parseArgs({
		options: {
			'package-only': { type: 'boolean', default: false },
			help: { type: 'boolean', short: 'h', default: false },
		},
	});

	if (values.help) {
		console.log('Usage: npm run install:insiders -- [--package-only]');
		console.log('Builds and packages the VSIX, installs it into VS Code Insiders,');
		console.log('and enables the remoteAgentHost proposed API in ~/.vscode-insiders/argv.json.');
		process.exit(0);
	}

	const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
	const extensionId = `${manifest.publisher}.${manifest.name}`;
	const vsixPath = join(root, `${manifest.name}-${manifest.version}.vsix`);

	// 1. Type-check and production bundle
	run(process.execPath, [join(root, 'node_modules/typescript/bin/tsc'), '--noEmit']);
	run(process.execPath, [join(root, 'esbuild.js'), '--production']);

	// 2. Package VSIX (esbuild bundles runtime deps into dist/extension.js)
	run(process.execPath, [
		join(root, 'node_modules/@vscode/vsce/vsce'),
		'package',
		'--no-dependencies',
		'--skip-license',
		'--no-rewrite-relative-links',
		'--out',
		vsixPath,
	]);

	if (values['package-only']) {
		console.log(`Packaged ${vsixPath}`);
		process.exit(0);
	}

	// 3. Install into VS Code Insiders and enable proposed API
	const { cli, version } = findInsidersCli();
	console.log(`Installing into VS Code Insiders (${version}) via ${cli}...`);
	run(cli, ['--install-extension', vsixPath, '--force']);

	const argvPath = join(homedir(), '.vscode-insiders', 'argv.json');
	const changed = enableProposedApiInArgv(argvPath, extensionId);
	if (changed) {
		console.log(`Enabled proposed API for ${extensionId} in ${argvPath}.`);
	} else {
		console.log(`Proposed API already enabled for ${extensionId} in ${argvPath}.`);
	}
	console.log('Fully quit and reopen VS Code Insiders to activate Antigravity in Agents Window & Chat.');
} catch (error) {
	console.error(error instanceof Error ? error.message : String(error));
	process.exitCode = 1;
}

import { spawnSync } from 'node:child_process';
import { readFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { enableProposedApi, readRuntimeArguments, writeRuntimeArguments } from './runtime-arguments.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));

function run(command, args, capture = false) {
	const result = spawnSync(command, args, {
		cwd: root,
		stdio: capture ? ['ignore', 'pipe', 'inherit'] : 'inherit',
		encoding: 'utf8',
	});
	if (result.error) {
		throw new Error(`Could not run ${command}: ${result.error.message}. Make sure it is on your PATH.`);
	}
	if (result.status !== 0) throw new Error(`${command} failed (${result.signal ?? result.status}).`);
	return result.stdout?.trim();
}

function resolveCli(insiders) {
	const candidates = insiders
		? [process.env.VSCODE_INSIDERS_CLI, 'code-insiders', '/Applications/Visual Studio Code - Insiders.app/Contents/Resources/app/bin/code'].filter(Boolean)
		: ['code'];

	for (const candidate of candidates) {
		const probe = spawnSync(candidate, ['--version'], { stdio: 'pipe', encoding: 'utf8' });
		if (!probe.error && probe.status === 0) {
			return { cli: candidate, version: probe.stdout.trim().split('\n')[0] };
		}
	}
	throw new Error(`Could not find ${insiders ? 'code-insiders' : 'code'}. Make sure it is on your PATH.`);
}

try {
	const { values } = parseArgs({
		options: {
			insiders: { type: 'boolean', default: false },
			'package-only': { type: 'boolean', default: false },
			help: { type: 'boolean', short: 'h', default: false },
		},
	});

	if (values.help) {
		console.log('Usage: npm run install:insiders [-- --package-only] | npm run install:vscode [-- --insiders]');
		console.log('Packages and installs the extension, then persistently enables its proposed APIs.');
		console.log('Fully quit and reopen VS Code Insiders afterward, then open the Agents Window and pick the Antigravity environment.');
	} else {
		const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
		const extensionId = `${manifest.publisher}.${manifest.name}`;
		const vsix = join(root, `${manifest.name}-${manifest.version}.vsix`);
		const argvPath = join(homedir(), values.insiders ? '.vscode-insiders' : '.vscode', 'argv.json');

		let cli;
		let original;
		let updated;
		if (!values['package-only']) {
			const resolved = resolveCli(values.insiders);
			cli = resolved.cli;
			console.log(`Target: ${cli} ${resolved.version}`);
			original = readRuntimeArguments(argvPath);
			updated = enableProposedApi(original, extensionId);
		}

		rmSync(join(root, 'out'), { recursive: true, force: true });
		run(process.execPath, [join(root, 'node_modules/typescript/bin/tsc'), '-p', root]);
		run(process.execPath, [join(root, 'scripts/build-agent-host.mjs')]);
		run(process.execPath, [
			join(root, 'node_modules/@vscode/vsce/vsce'),
			'package',
			'--allow-star-activation',
			'--allow-missing-repository',
			'--skip-license',
			'--no-rewrite-relative-links',
			'--out',
			vsix,
		]);

		if (!values['package-only']) {
			run(cli, ['--install-extension', vsix, '--force']);
			writeRuntimeArguments(argvPath, original, updated);
			console.log(`Proposed APIs enabled for ${extensionId} in ${argvPath}.`);
			console.log('Fully quit VS Code Insiders and reopen it, then open the Agents Window and select the Antigravity environment.');
		}
	}
} catch (error) {
	console.error(error instanceof Error ? error.message : String(error));
	process.exitCode = 1;
}

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse } from 'jsonc-parser';
import { enableProposedApi, readRuntimeArguments, writeRuntimeArguments } from '../scripts/runtime-arguments.mjs';

const id = 'local.vscode-antigravity-agent';

test('preserves comments, other settings, and existing proposal opt-ins', () => {
	const original = '{\r\n  // Keep this\r\n  "disable-hardware-acceleration": true,\r\n  "enable-proposed-api": [\r\n    "other.extension", // Keep this too\r\n  ],\r\n}\r\n';
	const updated = enableProposedApi(original, id);
	assert.deepEqual(parse(updated), {
		'disable-hardware-acceleration': true,
		'enable-proposed-api': ['other.extension', id],
	});
	assert.ok(updated.includes('// Keep this\r\n'));
	assert.ok(updated.includes('// Keep this too'));
	assert.ok(!updated.replaceAll('\r\n', '').includes('\n'));
	assert.equal(enableProposedApi(updated, id), updated);
});

test('creates a setting in an empty or comments-only configuration', () => {
	for (const source of ['', '{}\n', '// Runtime arguments\n']) {
		assert.deepEqual(parse(enableProposedApi(source, id)), { 'enable-proposed-api': [id] });
	}
});

test('recognizes an existing ID regardless of case', () => {
	const source = JSON.stringify({ 'enable-proposed-api': [id.toUpperCase()] });
	assert.equal(enableProposedApi(source, id), source);
});

test('rejects malformed JSON and invalid settings', () => {
	for (const source of ['{"unfinished":', 'null', '[]', '42', '{"enable-proposed-api": true}', '{"enable-proposed-api": [1]}']) {
		assert.throws(() => enableProposedApi(source, id), /No settings were changed/);
	}
});

test('creates the file and preserves the first backup across repeated updates', () => {
	const directory = mkdtempSync(join(tmpdir(), 'agy-argv-'));
	try {
		const path = join(directory, '.vscode-insiders', 'argv.json');
		const original = readRuntimeArguments(path);
		const updated = enableProposedApi(original, id);
		writeRuntimeArguments(path, original, updated);
		assert.equal(readFileSync(path, 'utf8'), updated);
		const second = enableProposedApi(updated, 'another.extension');
		writeRuntimeArguments(path, updated, second);
		assert.equal(readFileSync(`${path}.bak`, 'utf8'), updated);
		writeRuntimeArguments(path, second, enableProposedApi(second, 'third.extension'));
		assert.equal(readFileSync(`${path}.bak`, 'utf8'), updated);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

test('refuses to overwrite a configuration edited during installation', () => {
	const directory = mkdtempSync(join(tmpdir(), 'agy-argv-'));
	try {
		const path = join(directory, 'argv.json');
		writeFileSync(path, '{"new-setting": true}');
		assert.throws(() => writeRuntimeArguments(path, '{}', enableProposedApi('{}', id)), /changed during installation/);
		assert.equal(readFileSync(path, 'utf8'), '{"new-setting": true}');
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

test('installer targets stable and Insiders and leaves settings alone if installation fails', { skip: process.platform === 'win32' }, () => {
	const directory = mkdtempSync(join(tmpdir(), 'agy-install-'));
	try {
		const bin = join(directory, 'bin');
		mkdirSync(bin);
		const fakeCli = `#!/usr/bin/env node
const fs = require('node:fs');
if (process.argv[2] === '--version') { console.log('1.150.0-insider'); process.exit(0); }
fs.appendFileSync(process.env.INSTALL_LOG, JSON.stringify(process.argv.slice(2)) + '\\n');
process.exit(process.env.INSTALL_FAIL === '1' ? 1 : 0);
`;
		for (const cli of ['code', 'code-insiders']) {
			writeFileSync(join(bin, cli), fakeCli, { mode: 0o755 });
		}
		const log = join(directory, 'install.log');
		const script = fileURLToPath(new URL('../scripts/install-vscode.mjs', import.meta.url));
		const env = { ...process.env, HOME: directory, PATH: `${bin}:${process.env.PATH}`, INSTALL_LOG: log };
		for (const insiders of [false, true]) {
			const configDirectory = join(directory, insiders ? '.vscode-insiders' : '.vscode');
			mkdirSync(configDirectory);
			const path = join(configDirectory, 'argv.json');
			const original = '{\n\t// Existing preference\n\t"disable-hardware-acceleration": true\n}\n';
			writeFileSync(path, original);
			const args = [script, ...(insiders ? ['--insiders'] : [])];
			const failed = spawnSync(process.execPath, args, { env: { ...env, INSTALL_FAIL: '1' }, encoding: 'utf8' });
			assert.equal(failed.status, 1, failed.stdout + failed.stderr);
			assert.equal(readFileSync(path, 'utf8'), original);
			const installed = spawnSync(process.execPath, args, { env, encoding: 'utf8' });
			assert.equal(installed.status, 0, installed.stdout + installed.stderr);
			assert.deepEqual(parse(readFileSync(path, 'utf8'))['enable-proposed-api'], [id]);
			assert.equal(readFileSync(`${path}.bak`, 'utf8'), original);
		}
		const calls = readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line));
		assert.equal(calls.length, 4);
		const pkg = JSON.parse(readFileSync(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8'));
		for (const args of calls) {
			assert.equal(args[0], '--install-extension');
			assert.ok(args[1].endsWith(`/${pkg.name}-${pkg.version}.vsix`));
			assert.equal(args[2], '--force');
		}
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

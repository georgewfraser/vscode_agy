import { copyFileSync, constants, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { applyEdits, modify, parse } from 'jsonc-parser';

export function enableProposedApi(source, extensionId) {
	const errors = [];
	const config = parse(source, errors, { allowTrailingComma: true, allowEmptyContent: true });
	if (errors.length || (config !== undefined && (!config || typeof config !== 'object' || Array.isArray(config)))) {
		throw new Error('Runtime arguments must contain a valid JSON-with-comments object. No settings were changed.');
	}
	const enabled = config?.['enable-proposed-api'];
	if (enabled !== undefined && (!Array.isArray(enabled) || enabled.some(id => typeof id !== 'string'))) {
		throw new Error('The existing enable-proposed-api setting must be an array of extension IDs. No settings were changed.');
	}
	if (enabled?.some(id => id.toLowerCase() === extensionId.toLowerCase())) {
		return source;
	}
	const indentation = source.match(/^( +)"/m)?.[1];
	return applyEdits(source, modify(
		source,
		enabled ? ['enable-proposed-api', -1] : ['enable-proposed-api'],
		enabled ? extensionId : [extensionId],
		{ formattingOptions: { insertSpaces: Boolean(indentation), tabSize: indentation?.length ?? 4, eol: source.includes('\r\n') ? '\r\n' : '\n' } },
	));
}

export function readRuntimeArguments(path) {
	try {
		return readFileSync(path, 'utf8');
	} catch (error) {
		if (error.code !== 'ENOENT') throw error;
		return '{}\n';
	}
}

export function writeRuntimeArguments(path, original, updated) {
	if (original === updated) return;
	if (readRuntimeArguments(path) !== original) {
		throw new Error('Runtime arguments changed during installation. Run the installer again.');
	}
	mkdirSync(dirname(path), { recursive: true });
	if (existsSync(path)) {
		try {
			copyFileSync(path, `${path}.bak`, constants.COPYFILE_EXCL);
		} catch (error) {
			if (error.code !== 'EEXIST') throw error;
		}
	}
	writeFileSync(path, updated, { mode: 0o600 });
}

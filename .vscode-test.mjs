import { copyFileSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { defineConfig } from '@vscode/test-cli';

const macInsidersBin = '/Applications/Visual Studio Code - Insiders.app/Contents/MacOS/Code - Insiders';
const fromPath = process.env.VSCODE_INSIDERS_BIN || (existsSync(macInsidersBin) ? macInsidersBin : undefined);

// Isolate agy acp state into a relative --app-data-dir under ~/.gemini so
// vscode-test runs never pollute ~/.gemini/antigravity-cli.
const isolatedAppDataName = `agy-vscode-test-${process.pid}-${Date.now()}`;
const isolatedAppDataDir = path.join(os.homedir(), '.gemini', isolatedAppDataName);
mkdirSync(path.join(isolatedAppDataDir, 'cache'), { recursive: true });
const realCliDir = path.join(os.homedir(), '.gemini', 'antigravity-cli');
for (const rel of [
  'antigravity-oauth-token',
  'settings.json',
  'installation_id',
  path.join('cache', 'onboarding.json'),
  path.join('cache', 'default_project_id.txt'),
]) {
  const src = path.join(realCliDir, rel);
  if (existsSync(src)) {
    copyFileSync(src, path.join(isolatedAppDataDir, rel));
  }
}
process.once('exit', () => {
  try {
    rmSync(isolatedAppDataDir, { recursive: true, force: true });
  } catch {
    // ignore cleanup error
  }
});

export default defineConfig({
  files: 'out/test/**/*.test.js',
  ...(fromPath ? { useInstallation: { fromPath } } : { version: 'insiders' }),
  env: {
    ANTIGRAVITY_ACP_APP_DATA_DIR: isolatedAppDataName,
  },
  launchArgs: [
    '--agents',
    '--enable-proposed-api=local.vscode-antigravity-agent',
  ],
});

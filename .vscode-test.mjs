import { existsSync } from 'node:fs';
import { defineConfig } from '@vscode/test-cli';

const macInsidersBin = '/Applications/Visual Studio Code - Insiders.app/Contents/MacOS/Code - Insiders';
const fromPath = process.env.VSCODE_INSIDERS_BIN || (existsSync(macInsidersBin) ? macInsidersBin : undefined);

export default defineConfig({
  files: 'out/test/**/*.test.js',
  ...(fromPath ? { useInstallation: { fromPath } } : { version: 'insiders' }),
  launchArgs: [
    '--disable-extensions',
    '--enable-proposed-api=local.vscode-antigravity-agent',
  ],
});

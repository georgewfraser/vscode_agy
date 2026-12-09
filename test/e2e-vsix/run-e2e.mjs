import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runTests } from '@vscode/test-electron';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../..');
const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
const vsixPath = path.join(repoRoot, `${pkg.name}-${pkg.version}.vsix`);

function resolveInsidersExecutable() {
  const appExe = '/Applications/Visual Studio Code - Insiders.app/Contents/MacOS/Electron';
  if (fs.existsSync(appExe)) {
    return appExe;
  }
  const appCode = '/Applications/Visual Studio Code - Insiders.app/Contents/MacOS/Code - Insiders';
  if (fs.existsSync(appCode)) {
    return appCode;
  }
  throw new Error('Could not find VS Code Insiders executable.');
}

function resolveInsidersCli() {
  const candidates = [
    process.env.VSCODE_INSIDERS_CLI,
    'code-insiders',
    '/Applications/Visual Studio Code - Insiders.app/Contents/Resources/app/bin/code',
  ].filter(Boolean);
  for (const c of candidates) {
    try {
      execFileSync(c, ['--version'], { stdio: 'pipe' });
      return c;
    } catch {
      // try next
    }
  }
  throw new Error('Could not find code-insiders CLI.');
}

async function main() {
  console.log('[e2e] Building and packaging fresh VSIX...');
  execFileSync(process.execPath, [path.join(repoRoot, 'scripts/install-vscode.mjs'), '--package-only'], {
    cwd: repoRoot,
    stdio: 'inherit',
  });

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-e2e-vsix-'));
  const userDataDir = path.join(tmpRoot, 'user-data');
  const extensionsDir = path.join(tmpRoot, 'extensions');
  const harnessDir = path.join(tmpRoot, 'harness');
  const isolatedAppDataName = `agy-e2e-test-${process.pid}-${Date.now()}`;
  const isolatedAppDataDir = path.join(os.homedir(), '.gemini', isolatedAppDataName);
  fs.mkdirSync(userDataDir, { recursive: true });
  fs.mkdirSync(extensionsDir, { recursive: true });
  fs.mkdirSync(harnessDir, { recursive: true });
  fs.mkdirSync(path.join(isolatedAppDataDir, 'cache'), { recursive: true });

  // Copy auth + onboarding metadata (never conversations) into the isolated
  // relative --app-data-dir so E2E runs stay fast and never pollute ~/.gemini/antigravity-cli.
  const realCliDir = path.join(os.homedir(), '.gemini', 'antigravity-cli');
  for (const rel of [
    'antigravity-oauth-token',
    'settings.json',
    'installation_id',
    path.join('cache', 'onboarding.json'),
    path.join('cache', 'default_project_id.txt'),
  ]) {
    const src = path.join(realCliDir, rel);
    if (fs.existsSync(src)) {
      fs.copyFileSync(src, path.join(isolatedAppDataDir, rel));
    }
  }

  // Minimal dummy harness extension so local.vscode-antigravity-agent loads
  // 100% from the installed VSIX in `extensionsDir` (NOT extensionDevelopmentPath).
  fs.writeFileSync(
    path.join(harnessDir, 'package.json'),
    JSON.stringify({
      name: 'antigravity-e2e-harness',
      publisher: 'local',
      version: '0.0.1',
      engines: { vscode: '*' },
      capabilities: { agentsWindow: { supported: true } },
    }, null, 2),
  );

  try {
    const cli = resolveInsidersCli();
    console.log(`[e2e] Installing ${path.basename(vsixPath)} into isolated extensions dir ${extensionsDir}...`);
    execFileSync(
      cli,
      ['--extensions-dir', extensionsDir, '--user-data-dir', userDataDir, '--install-extension', vsixPath, '--force'],
      { stdio: 'inherit' },
    );

    const installedExtDir = path.join(extensionsDir, `${pkg.publisher}.${pkg.name}-${pkg.version}`);
    if (!fs.existsSync(installedExtDir)) {
      throw new Error(`Expected installed extension at ${installedExtDir}`);
    }

    console.log('[e2e] Launching VS Code Insiders Agents Window against installed VSIX...');
    await runTests({
      vscodeExecutablePath: resolveInsidersExecutable(),
      extensionDevelopmentPath: harnessDir,
      extensionTestsPath: path.join(__dirname, 'suite.cjs'),
      extensionTestsEnv: {
        AGY_E2E_EXPECTED_EXT_DIR: installedExtDir,
        AGY_E2E_NODE_MODULES: path.join(repoRoot, 'node_modules'),
        ANTIGRAVITY_ACP_APP_DATA_DIR: isolatedAppDataName,
      },
      launchArgs: [
        '--agents',
        '--user-data-dir',
        userDataDir,
        '--extensions-dir',
        extensionsDir,
        `--enable-proposed-api=${pkg.publisher}.${pkg.name}`,
      ],
    });
    console.log('[e2e] ALL INSTALLED-VSIX E2E TESTS PASSED!');
  } catch (err) {
    // Dump Antigravity Agent.log on failure to aid debugging before tmp cleanup
    try {
      const logsRoot = path.join(userDataDir, 'logs');
      if (fs.existsSync(logsRoot)) {
        for (const rel of fs.readdirSync(logsRoot, { recursive: true })) {
          if (String(rel).endsWith('Antigravity Agent.log')) {
            console.error(`\n=== ${rel} ===\n${fs.readFileSync(path.join(logsRoot, String(rel)), 'utf8')}`);
          }
        }
      }
    } catch {
      // ignore
    }
    throw err;
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    fs.rmSync(isolatedAppDataDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('[e2e] FAILED:', err);
  process.exit(1);
});

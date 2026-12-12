/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Standalone Antigravity Agent Host server using VS Code's native AgentService
// and WebSocket AHP transport — zero Copilot/Claude/Codex SDK dependencies.
//
// Usage:
//   node antigravityAgentHostServerMain.js [--port <port>] [--host <host>]
//        [--connection-token <token> | --without-connection-token]
//        [--user-data-dir <dir>] [--logsPath <dir>] [--log <level>]

import { fileURLToPath } from 'url';

// Set _VSCODE_FILE_ROOT so FileAccess resolves sibling workers (diffWorkerMain.js, antigravityMcpBridge.js).
globalThis._VSCODE_FILE_ROOT = fileURLToPath(new URL('../../../..', import.meta.url));

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { DisposableStore } from '../../../base/common/lifecycle.js';
import { URI } from '../../../base/common/uri.js';
import { generateUuid } from '../../../base/common/uuid.js';
import { localize } from '../../../nls.js';
import { NativeEnvironmentService } from '../../environment/node/environmentService.js';
import { parseArgs, OPTIONS } from '../../environment/node/argv.js';
import { IFileService } from '../../files/common/files.js';
import { getLogLevel, ILogService } from '../../log/common/log.js';
import { LogService } from '../../log/common/logService.js';
import { LoggerService } from '../../log/node/loggerService.js';
import { OtlpEmitterLogger, OtlpLogEmitter } from '../common/otlp/otlpLogEmitter.js';
import product from '../../product/common/product.js';
import { IProductService } from '../../product/common/productService.js';
import { parseShutdownTimeoutArg, shutdownAgentHostBeforeDispose } from './agentHostShutdown.js';
import { createAgentHostRuntime } from './agentHostBootstrap.js';
import { IAgentHostCompletions } from './agentHostCompletions.js';
import { IAgentHostCustomizationEnablementService } from './agentHostCustomizationEnablementService.js';
import { IAgentHostStateManager } from './agentHostStateManager.js';
import { BANG_COMMAND_PREFIX } from './agentHostBangCommand.js';
import { IAgentHostProviderService } from './agentHostProviderService.js';
import { AgentModelRefreshScheduler, MODEL_REFRESH_INTERVAL_MS } from './agentModelRefreshScheduler.js';
import { AgentHostRestartRequestedExitCode } from '../common/agentHostProcessExit.js';
import { WebSocketProtocolServer } from './webSocketTransport.js';
import { ProtocolServerHandler } from './protocolServerHandler.js';
import { AgentHostClientFileSystemProvider } from '../common/agentHostClientFileSystemProvider.js';
import { AGENT_CLIENT_SCHEME } from '../common/agentClientUri.js';
import { resolveServerUrls } from './serverUrls.js';
import { AgentHostLaunchKind } from '../common/agentHostTelemetry.js';
import { ISessionDataService } from '../common/sessionDataService.js';
import { localProcessPathStyle } from '../common/agentHostPathStyle.js';
import { AntigravityAgent } from './antigravity/antigravityAgent.js';

function log(msg: string): void {
	try {
		process.stderr.write(`[AntigravityAgentHost] ${msg}\n`);
	} catch {
		// ignore EPIPE if parent closed stderr
	}
}

process.stdout.on('error', () => { /* ignore EPIPE */ });
process.stderr.on('error', () => { /* ignore EPIPE */ });

process.on('uncaughtException', (err) => {
	log(`Uncaught exception: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
});
process.on('unhandledRejection', (reason) => {
	log(`Unhandled rejection: ${reason instanceof Error ? reason.stack ?? reason.message : String(reason)}`);
});

interface IServerOptions {
	readonly port: number;
	readonly host: string | undefined;
	readonly shutdownTimeoutMs: number;
	readonly connectionToken: string | undefined;
	readonly readyFile: string | undefined;
	readonly clientPidsDir: string | undefined;
}

function isPidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (err: unknown) {
		return (err as NodeJS.ErrnoException)?.code === 'EPERM';
	}
}

function parseServerOptions(): IServerOptions {
	const argv = process.argv.slice(2);
	const envPort = parseInt(process.env['VSCODE_AGENT_HOST_PORT'] ?? '48732', 10);
	const portIdx = argv.indexOf('--port');
	const port = portIdx >= 0 ? parseInt(argv[portIdx + 1], 10) : envPort;
	const hostIdx = argv.indexOf('--host');
	const host = hostIdx >= 0 ? argv[hostIdx + 1] : '127.0.0.1';
	const readyFileIdx = argv.indexOf('--ready-file');
	const readyFile = readyFileIdx >= 0 ? argv[readyFileIdx + 1] : undefined;
	const clientPidsDirIdx = argv.indexOf('--client-pids-dir');
	const clientPidsDir = clientPidsDirIdx >= 0 ? argv[clientPidsDirIdx + 1] : undefined;
	const shutdownTimeout = parseShutdownTimeoutArg(argv);
	if (shutdownTimeout.error !== undefined) {
		log(`Error: ${shutdownTimeout.error}`);
		process.exit(1);
	}
	const withoutConnectionToken = argv.includes('--without-connection-token');
	const tokenIdx = argv.indexOf('--connection-token');
	const tokenFileIdx = argv.indexOf('--connection-token-file');
	let connectionToken: string | undefined;
	if (withoutConnectionToken) {
		connectionToken = undefined;
	} else if (tokenIdx >= 0) {
		connectionToken = argv[tokenIdx + 1];
	} else if (tokenFileIdx >= 0) {
		connectionToken = fs.readFileSync(argv[tokenFileIdx + 1], 'utf8').trim();
	} else {
		connectionToken = generateUuid();
	}

	return {
		port: Number.isNaN(port) ? 0 : port,
		host,
		shutdownTimeoutMs: shutdownTimeout.timeoutMs,
		connectionToken,
		readyFile,
		clientPidsDir,
	};
}

async function main(): Promise<void> {
	const options = parseServerOptions();
	const disposables = new DisposableStore();

	const productService: IProductService = { _serviceBrand: undefined, ...product };
	const environmentService = new NativeEnvironmentService(parseArgs(process.argv, OPTIONS), productService);
	const loggerService = new LoggerService(getLogLevel(environmentService), environmentService.logsHome);
	const logger = loggerService.createLogger('antigravity-agenthost', { name: localize('antigravityAgentHost', "Antigravity Agent Host") });
	const otlpLogEmitter = disposables.add(new OtlpLogEmitter());
	const otlpLogger = disposables.add(new OtlpEmitterLogger(otlpLogEmitter));
	const logService: ILogService = new LogService(logger, [otlpLogger]);

	// Bind the WebSocket listener BEFORE opening SQLite or spawning `agy acp` so any
	// EADDRINUSE failure exits immediately with zero side effects.
	let wsServer: WebSocketProtocolServer;
	try {
		wsServer = disposables.add(await WebSocketProtocolServer.create({
			port: options.port,
			host: options.host,
			connectionTokenValidate: options.connectionToken
				? token => token === options.connectionToken
				: undefined,
		}, logService));
		await wsServer.whenListening;
	} catch (err) {
		log(`Failed to bind WebSocket server on ${options.host ?? '127.0.0.1'}:${options.port}: ${err instanceof Error ? err.message : String(err)}`);
		disposables.dispose();
		loggerService.dispose();
		throw err;
	}

	const runtime = disposables.add(await createAgentHostRuntime({
		environmentService,
		productService,
		logService,
		loggerService,
		disableTelemetry: true,
		transientProxyConfiguration: true,
		hostLaunchKind: AgentHostLaunchKind.VSCodeCLI,
		providerConfigurations: [],
		byok: { kind: 'unavailable' },
	}));

	const { instantiationService, agentService } = runtime;
	const runtimeServices = instantiationService.invokeFunction(accessor => ({
		fileService: accessor.get(IFileService),
		sessionDataService: accessor.get(ISessionDataService),
		providerService: accessor.get(IAgentHostProviderService),
		stateManager: accessor.get(IAgentHostStateManager),
		completions: accessor.get(IAgentHostCompletions),
		customizationEnablementService: accessor.get(IAgentHostCustomizationEnablementService),
	}));

	const antigravityAgent = instantiationService.createInstance(AntigravityAgent);
	runtimeServices.providerService.registerProvider(antigravityAgent);
	log('AntigravityAgent registered');

	disposables.add(instantiationService.createInstance(AgentModelRefreshScheduler, runtime.agents, runtime.onDidStartTurn, MODEL_REFRESH_INTERVAL_MS));

	const clientFileSystemProvider = disposables.add(new AgentHostClientFileSystemProvider());
	disposables.add(runtimeServices.fileService.registerProvider(AGENT_CLIENT_SCHEME, clientFileSystemProvider));

	const protocolHandler = disposables.add(instantiationService.createInstance(
		ProtocolServerHandler,
		agentService,
		runtimeServices.stateManager,
		wsServer,
		{
			hostLaunchKind: AgentHostLaunchKind.VSCodeCLI,
			environment: { pathStyle: localProcessPathStyle },
			defaultDirectory: URI.file(os.homedir()).toString(),
			completionTriggerCharacters: runtimeServices.completions.triggerCharacters,
			terminalCommandPrefix: BANG_COMMAND_PREFIX,
			otlpLogEmitter,
			requestRestart: () => { void shutdown(AgentHostRestartRequestedExitCode); },
		},
		clientFileSystemProvider,
	));

	function reportReady(addr: string): void {
		const listeningPort = wsServer.boundPort ?? Number(addr.split(':').pop());
		if (options.readyFile) {
			try {
				const tmp = `${options.readyFile}.tmp.${process.pid}`;
				fs.writeFileSync(tmp, JSON.stringify({ pid: process.pid, port: listeningPort }));
				fs.renameSync(tmp, options.readyFile);
			} catch (err) {
				log(`Failed to write ready file ${options.readyFile}: ${err instanceof Error ? err.message : String(err)}`);
			}
		}
		try {
			process.stdout.write(`READY:${listeningPort}\n`);
		} catch {
			// ignore EPIPE
		}
		agentService.markStartupComplete();
		const urls = resolveServerUrls(options.host, listeningPort);
		const connectionQuery = options.connectionToken ? `?tkn=${encodeURIComponent(options.connectionToken)}` : '';
		for (const url of urls.local) {
			log(`Listening on ${url}${connectionQuery}`);
		}
	}

	const address = wsServer.address;
	if (!address) {
		disposables.dispose();
		loggerService.dispose();
		throw new Error('WebSocketProtocolServer listening without a bound address');
	}
	reportReady(address);

	// In detached shared-server mode (--client-pids-dir), monitor registered VS Code window PIDs
	// and shut down cleanly if all client windows exit or crash. Otherwise, tie lifetime to stdin EOF.
	let orphanReaper: ReturnType<typeof setInterval> | undefined;
	if (options.clientPidsDir) {
		const pidsDir = options.clientPidsDir;
		orphanReaper = setInterval(() => {
			try {
				const entries = fs.readdirSync(pidsDir);
				let anyAlive = false;
				for (const name of entries) {
					const match = /^(\d+)(?:-[a-zA-Z0-9_-]+)?$/.exec(name);
					if (!match) {
						continue;
					}
					const pid = Number(match[1]);
					if (isPidAlive(pid)) {
						anyAlive = true;
					} else {
						try {
							fs.unlinkSync(path.join(pidsDir, name));
						} catch {
							// ignore race
						}
					}
				}
				if (!anyAlive) {
					log('All client VS Code windows have exited; shutting down shared Antigravity Agent Host.');
					void shutdown(0);
				}
			} catch {
				// ignore transient read errors
			}
		}, 15_000);
		orphanReaper.unref();
	} else {
		process.stdin.resume();
		process.stdin.on('end', () => { void shutdown(); });
	}
	process.on('SIGTERM', () => { void shutdown(); });
	process.on('SIGINT', () => { void shutdown(); });

	let shuttingDown = false;
	async function shutdown(exitCode = 0): Promise<void> {
		if (shuttingDown) {
			return;
		}
		shuttingDown = true;
		if (orphanReaper) {
			clearInterval(orphanReaper);
			orphanReaper = undefined;
		}
		log('Shutting down...');
		protocolHandler.dispose();
		wsServer.dispose();
		await shutdownAgentHostBeforeDispose(
			() => protocolHandler.whenIdle(),
			() => agentService.shutdown(),
			() => [runtimeServices.sessionDataService.whenIdle(), runtimeServices.customizationEnablementService.whenIdle()],
			options.shutdownTimeoutMs,
			logService,
		);
		disposables.dispose();
		loggerService.dispose();
		process.exit(exitCode);
	}
}

void main().catch((err) => {
	process.stderr.write(`[AntigravityAgentHost] Fatal startup error: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`);
	process.exit(1);
});

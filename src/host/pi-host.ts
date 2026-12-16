/**
 * Assembles a fully wired host: root channel, session catalogue, and session
 * lifecycle, all backed by pi.
 */

import { clampThinkingLevel } from "@earendil-works/pi-ai";
import type { ModelRuntime, SettingsManager } from "@earendil-works/pi-coding-agent";
import type { CreateSessionParams, ModelSelection, SessionState, URI } from "@microsoft/agent-host-protocol";
import { installRootChannel } from "../channels/root.ts";
import { sessionUri } from "../core/channels.ts";
import { AhpHost, type HostOptions } from "../core/host.ts";
import { ChangesetService } from "../pi/changeset-service.ts";
import { ClientToolEndpoint } from "../pi/client-tool-endpoint.ts";
import { ClientTools } from "../pi/client-tools.ts";
import { CompletionService, MENTION_TRIGGER } from "../pi/completions.ts";
import type { PiResources } from "../pi/customizations.ts";
import { deleteSessionFile } from "../pi/delete-session.ts";
import { InProcessPiBackend } from "../pi/in-process-backend.ts";
import type { MetadataStore } from "../pi/metadata-store.ts";
import { buildAgentInfo, modelSelectionId, THINKING_CONFIG_KEY } from "../pi/models.ts";
import { ParcelWatchPool } from "../pi/parcel-watch-pool.ts";
import { ResourceService } from "../pi/resource-service.ts";
import { ResourceWatchService } from "../pi/resource-watch.ts";
import { RpcPiBackend } from "../pi/rpc-backend.ts";
import { EMPTY_SANDBOX_CONFIG, type SandboxConfig, sandboxHostAddress, sandboxLaunch } from "../pi/sandbox-config.ts";
import { createPiServices, loadPiResources } from "../pi/services.ts";
import type { PiSessionCatalogue } from "../pi/session-catalogue.ts";
import { SessionConfigService } from "../pi/session-config.ts";
import { SessionHydrator } from "../pi/session-hydrator.ts";
import { type BackendFactory, type SessionFileDeletionResult, SessionRegistry } from "../pi/session-registry.ts";
import type { PiSessionStorage } from "../pi/session-storage.ts";
import { SLASH_TRIGGER } from "../pi/slash-commands.ts";
import { TerminalService } from "./terminal-service.ts";
import { WebhookNotifications } from "./webhook-notifications.ts";
import { WebhookRegistrationService } from "./webhook-registration.ts";

export interface PiHostOptions extends HostOptions {
	/** Working directory for sessions created without one. Defaults to `process.cwd()`. */
	readonly workingDirectory?: string;
	/** Injectable for tests; defaults to pi's real model runtime. */
	readonly modelRuntime?: Pick<ModelRuntime, "getAvailable" | "getProvider">;
	/** Injectable for tests; defaults to checked trash-then-unlink deletion. */
	readonly deleteFile?: (path: string) => SessionFileDeletionResult | Promise<SessionFileDeletionResult>;
	/** Injectable for tests; defaults to an in-process `AgentSession`. */
	readonly createBackend?: BackendFactory;
	/** Injectable for tests; defaults to what pi finds in the directory. */
	readonly loadResources?: (workingDirectory: string) => Promise<PiResources>;
	/** Explicit storage boundary; tests cannot accidentally fall back to user data. */
	readonly sessionStorage: PiSessionStorage;
	/** Explicit AHP sidecar, separate from Pi's session corpus. */
	readonly metadata: MetadataStore;
	/** Sandboxes and client tool rules; see sandbox-config.ts. Absent: none. */
	readonly sandboxes?: SandboxConfig;
}

export interface PiHost {
	readonly host: AhpHost;
	readonly sessions: SessionRegistry;
	readonly catalogue: PiSessionCatalogue;
	readonly changesets: ChangesetService;
	readonly watches: ResourceWatchService;
	/**
	 * Stops what the host started, every session's backend included. Call it
	 * once no client can reach the host, or one could start another backend.
	 */
	close(): Promise<void>;
}

/**
 * Builds the host and registers every supported channel. The model list is a
 * startup snapshot; dynamic refresh would require publishing
 * `root/agentsChanged` and is not implemented.
 */
export async function createPiHost(options: PiHostOptions): Promise<PiHost> {
	const workingDirectory = options.workingDirectory ?? process.cwd();
	const host = new AhpHost({
		...options,
		completionTriggerCharacters: options.completionTriggerCharacters ?? [MENTION_TRIGGER, SLASH_TRIGGER],
	});

	let modelRuntime: Pick<ModelRuntime, "getAvailable" | "getProvider">;
	let settingsManager: SettingsManager | undefined;
	if (options.modelRuntime) {
		modelRuntime = options.modelRuntime;
	} else {
		// Package extensions can register providers; the bare ModelRuntime cannot
		// see them until the standard service loader flushes those registrations.
		const services = await createPiServices(workingDirectory, (message) => options.log?.(`[pi] ${message}`));
		modelRuntime = services.modelRuntime;
		settingsManager = services.settingsManager;
	}
	// A user with no configured provider still gets a usable host — they just
	// see an agent with no models, which is the honest representation.
	const models = await modelRuntime.getAvailable().catch(() => []);
	// Name each provider as pi shows it.
	installRootChannel(host, [
		buildAgentInfo(models as never, (provider) => modelRuntime.getProvider(provider)?.name ?? provider),
	]);

	const configuredProvider = settingsManager?.getDefaultProvider();
	const configuredId = settingsManager?.getDefaultModel();
	const configured = models.find((model) => model.provider === configuredProvider && model.id === configuredId);
	const fallback = configured ?? models[0];
	const fallbackThinking = fallback
		? clampThinkingLevel(fallback, configured ? (settingsManager?.getDefaultThinkingLevel() ?? "medium") : "medium")
		: undefined;
	const fallbackSelection = (): ModelSelection | undefined =>
		fallback && fallbackThinking
			? { id: modelSelectionId(fallback), config: { [THINKING_CONFIG_KEY]: fallbackThinking } }
			: undefined;

	const catalogue = options.sessionStorage.catalogue;
	const parcelPool = new ParcelWatchPool();
	const watches = new ResourceWatchService(host, {
		parcelPool,
		...(options.log ? { log: options.log } : {}),
	});
	const terminals = new TerminalService(host, {
		defaultWorkingDirectory: workingDirectory,
		...(options.log ? { log: options.log } : {}),
	});

	const sandboxes = options.sandboxes ?? EMPTY_SANDBOX_CONFIG;
	// Only a sandboxed pi needs the endpoint; without sandboxes nothing listens.
	const endpoint =
		Object.keys(sandboxes.sandboxes ?? {}).length > 0
			? await ClientToolEndpoint.start({
					host: sandboxes.endpoint?.host ?? "0.0.0.0",
					port: sandboxes.endpoint?.port ?? 0,
					...(options.log ? { log: options.log } : {}),
				})
			: undefined;

	const inProcess: BackendFactory = (session) =>
		InProcessPiBackend.create({
			cwd: session.workingDirectory,
			sessionManager: session.sessionManager,
			clientTools: session.clientTools,
			log: (message) => options.log?.(`[pi ${session.sessionId}] ${message}`),
		});
	const sandboxed: BackendFactory = async (session) => {
		const name = session.placement?.sandbox ?? "";
		const sandbox = sandboxes.sandboxes?.[name];
		// A session saved as sandboxed never falls back to running here.
		if (!sandbox) throw new Error(`Sandbox ${name} is not configured in sandboxes.json`);
		const env = RpcPiBackend.contextEnvironment(session.sessionId, session.placement?.context ?? {});
		const withEndpoint = endpoint ? { PI_AHP_MCP_URL: "", PI_AHP_MCP_TOKEN: "" } : {};
		const { argv } = sandboxLaunch(sandbox, session.workingDirectory, { ...env, ...withEndpoint });
		const backend = new RpcPiBackend({
			argv,
			env,
			cwd: session.workingDirectory,
			sessionId: session.sessionId,
			sessionManager: session.sessionManager,
			clientTools: session.clientTools,
			...(endpoint
				? { endpoint: { server: endpoint, url: `http://${sandboxHostAddress(sandbox)}:${endpoint.port}/mcp` } }
				: {}),
			log: (message) => options.log?.(`[pi ${session.sessionId} in ${name}] ${message}`),
		});
		return backend;
	};
	const createBackend: BackendFactory =
		options.createBackend ?? ((session) => (session.placement?.sandbox ? sandboxed(session) : inProcess(session)));

	const sessionConfig = new SessionConfigService({ defaultWorkingDirectory: workingDirectory, sandboxes });
	const sessions = new SessionRegistry({
		host,
		metadata: options.metadata,
		defaultWorkingDirectory: workingDirectory,
		createBackend,
		createSessionManager: options.sessionStorage.createSessionManager,
		defaultSelection: fallbackSelection,
		applySessionConfig: (directory, config) => sessionConfig.applyAtCreation(directory, config),
		placementOf: (config) => sessionConfig.placementOf(config),
		createClientTools: (placement) =>
			new ClientTools(placement?.toolPolicy ? sandboxes.toolPolicies?.[placement.toolPolicy] : undefined),
		deleteFile: options.deleteFile ?? deleteSessionFile,
		findSessionFile: (id) => catalogue.findSessionFile(id),
		...(options.log ? { log: options.log } : {}),
	});
	const sessionHydrator = new SessionHydrator({
		host,
		catalogue,
		metadata: options.metadata,
		operations: sessions.operations,
		isLive: (session) => sessions.has(session),
		isDisposing: (session) => sessions.isDisposing(session),
		// Adopted without a backend; one starts on the first turn.
		adopt: (session) => void sessions.adopt(session),
		fallbackSelection,
		loadResources: options.loadResources ?? loadPiResources,
		...(options.log ? { log: options.log } : {}),
	});
	const changesets = new ChangesetService(host, {
		getSession: (sessionId) => sessions.get(sessionUri(sessionId)),
		getSessionByChat: (chat) => sessions.getByChat(chat),
		hydrateSession: async (sessionId) => {
			await sessionHydrator.hydrate(sessionUri(sessionId));
			return sessions.get(sessionUri(sessionId));
		},
		onSessionAvailable: (listener) => sessions.onSessionAvailable(listener),
		onSessionDeletionCommitted: (listener) => sessions.onSessionDeletionCommitted(listener),
		parcelPool,
		...(options.log ? { log: options.log } : {}),
	});
	const resources = new ResourceService({
		readVirtual: (params) => changesets.readResource(params),
	});
	const registrations = new WebhookRegistrationService(options.metadata);
	const webhooks = new WebhookNotifications(sessions, registrations, options.log);

	host.serve({
		webhooks: registrations,
		sessionMetadataRouter: sessions.routeMetadataAction,
		catalogue: {
			list: (limit, cursor) => catalogue.list(limit, cursor, () => sessions.catalogueOverrides()),
		},
		resources,
		resourceWatches: watches,
		terminals,
		sessionConfig,
		completions: new CompletionService({
			// Mentions resolve against the chat's own directory, which is the
			// session's working directory for the single chat this host serves.
			workingDirectoryFor: (chat) => sessions.getByChat(chat)?.workingDirectory,
			customizationsFor: (chat) => {
				const session = sessions.getByChat(chat);
				return session && (host.store.get(session.uri) as SessionState | undefined)?.customizations;
			},
			extensionCommandsFor: (chat) => sessions.getByChat(chat)?.driver?.extensionCommands(),
		}),
		turnPaging: {
			async fetchTurns(params) {
				await sessions.fetchTurns(params.channel, params.cursor);
				return {};
			},
		},
		sessions: {
			create(params: CreateSessionParams, clientId: string): void | Promise<void> {
				// The registry's narrower structural type makes the unsupported optional
				// field explicit: progressToken is ignored.
				return sessions.create(params, clientId);
			},
			async dispose(channel: URI): Promise<void> {
				const sessionId = sessions.get(channel)?.sessionId;
				if (sessionId) await changesets.suspendSession(sessionId);
				try {
					await sessions.dispose(channel);
				} catch (error) {
					if (sessionId) changesets.resumeSession(sessionId);
					throw error;
				}
			},
		},
		// Both session/chat and their advertised changesets survive host restarts.
		hydrator: {
			async hydrate(channel) {
				return (await changesets.hydrate(channel)) || sessionHydrator.hydrate(channel);
			},
		},
	});

	return {
		host,
		sessions,
		catalogue,
		changesets,
		watches,
		async close() {
			terminals.shutdown();
			webhooks.dispose();
			await Promise.all([changesets.dispose(), watches.dispose(), sessions.close()]);
			await endpoint?.close();
		},
	};
}

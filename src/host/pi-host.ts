/**
 * Assembles a fully wired host: root channel, session catalogue, and session
 * lifecycle, all backed by pi.
 */

import { clampThinkingLevel } from "@earendil-works/pi-ai";
import type { ModelRuntime, SettingsManager } from "@earendil-works/pi-coding-agent";
import type { CreateSessionParams, Message, ModelSelection, SessionState, URI } from "@microsoft/agent-host-protocol";
import { installRootChannel } from "../channels/root.ts";
import { sessionUri } from "../core/channels.ts";
import { AhpHost, type HostOptions } from "../core/host.ts";
import { ChangesetService } from "../pi/changeset-service.ts";
import { CompletionService, MENTION_TRIGGER } from "../pi/completions.ts";
import type { PiResources } from "../pi/customizations.ts";
import { deleteSessionFile } from "../pi/delete-session.ts";
import { InProcessPiBackend } from "../pi/in-process-backend.ts";
import type { MetadataStore } from "../pi/metadata-store.ts";
import { buildAgentInfo, modelSelectionId, THINKING_CONFIG_KEY } from "../pi/models.ts";
import { ParcelWatchPool } from "../pi/parcel-watch-pool.ts";
import { ResourceService } from "../pi/resource-service.ts";
import { ResourceWatchService } from "../pi/resource-watch.ts";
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
}

export interface PiHost {
	readonly host: AhpHost;
	readonly sessions: SessionRegistry;
	readonly catalogue: PiSessionCatalogue;
	readonly changesets: ChangesetService;
	readonly watches: ResourceWatchService;
	/**
	 * Loads each session and starts `message` as a new turn in it, unless one
	 * is already running. Resolves with the sessions it started a turn in.
	 */
	startTurns(sessionIds: readonly string[], message: Message): Promise<string[]>;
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

	const createBackend: BackendFactory =
		options.createBackend ??
		((session) =>
			InProcessPiBackend.create({
				cwd: session.workingDirectory,
				sessionManager: session.sessionManager,
				log: (message) => options.log?.(`[pi ${session.sessionId}] ${message}`),
			}));

	const sessionConfig = new SessionConfigService({ defaultWorkingDirectory: workingDirectory });
	const sessions = new SessionRegistry({
		host,
		metadata: options.metadata,
		defaultWorkingDirectory: workingDirectory,
		createBackend,
		createSessionManager: options.sessionStorage.createSessionManager,
		defaultSelection: fallbackSelection,
		applySessionConfig: (directory, config) => sessionConfig.applyAtCreation(directory, config),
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
			create(params: CreateSessionParams): void | Promise<void> {
				// The registry's narrower structural type makes the unsupported optional
				// fields explicit: config, activeClient, and progressToken are ignored.
				return sessions.create(params);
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
		async startTurns(sessionIds, message) {
			const started: string[] = [];
			for (const id of sessionIds) {
				try {
					if (!(await sessionHydrator.hydrate(sessionUri(id)))) continue;
					if (await sessions.startHostTurn(id, message)) started.push(id);
				} catch (error) {
					options.log?.(`could not start a turn in ${id}: ${String(error)}`);
				}
			}
			return started;
		},
		async close() {
			terminals.shutdown();
			webhooks.dispose();
			await Promise.all([changesets.dispose(), watches.dispose(), sessions.close()]);
		},
	};
}

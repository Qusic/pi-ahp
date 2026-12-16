/**
 * Live sessions: creation, disposal, adoption from disk, and routing client
 * actions to whatever can carry them out.
 *
 * This is the pi-facing half of the session channel. The protocol-shaped half —
 * building a `SessionState`, deriving a `SessionSummary` — lives in
 * `channels/session.ts` and knows nothing about pi. The dependency runs one
 * way: an adapter depends on the shapes it produces, never the reverse.
 *
 * The session URI's uuid **is** pi's session id. `SessionManager.create()`
 * accepts an explicit id, so the two identity spaces are the same one and no
 * persistent mapping table is needed.
 *
 * @see https://microsoft.github.io/agent-host-protocol/specification/session-channel
 */

import { isDeepStrictEqual } from "node:util";
import type { SessionManager } from "@earendil-works/pi-coding-agent";
import {
	ActionType,
	type ChatState,
	type Message,
	MessageKind,
	type ModelSelection,
	PendingMessageKind,
	ResponsePartKind,
	type SessionActiveClient,
	type SessionState,
	SessionStatus,
	type SessionSummary,
	type StateAction,
	TurnState,
	type URI,
} from "@microsoft/agent-host-protocol";
import { installDefaultChat, syncChatSummary } from "../channels/chat.ts";
import { clientExecutionActions } from "../channels/client-executions.ts";
import { notifySessionAdded, notifySessionRemoved, notifySessionSummaryChanged } from "../channels/root.ts";
import { aggregateSessionChats, initialSessionState, sessionSummaryOf } from "../channels/session.ts";
import { chatUri, ROOT_CHANNEL, sessionIdFromUri } from "../core/channels.ts";
import type { AhpHost, ChatTruncationRouter, SessionMetadataActionRouter } from "../core/host.ts";
import { fileUriToPath } from "../core/uri.ts";
import { ProtocolError } from "../protocol/errors.ts";
import { ChatDriver, type PiBackend } from "./chat-driver.ts";
import { ClientTools } from "./client-tools.ts";
import { customizationsOf } from "./customizations.ts";
import { messageRejectionReason } from "./message-input.ts";
import type { MetadataStore } from "./metadata-store.ts";
import { PI_PROVIDER } from "./provider.ts";
import type { LiveSessionCatalogueEntry } from "./session-catalogue.ts";
import { dispatchOlderTurns, loadTruncationTarget, truncationAnchor } from "./session-history.ts";
import { SessionOperations } from "./session-operations.ts";
import type { SessionManagerFactory } from "./session-storage.ts";
import { fallbackSessionTitle, firstUserText, NEW_SESSION_TITLE } from "./session-title.ts";

/** Everything the host tracks for a live session. */
export interface LiveSession {
	readonly uri: URI;
	/** pi's session id — identical to the uuid in `uri`. */
	readonly sessionId: string;
	readonly workingDirectory: string;
	readonly sessionManager: SessionManager;
	readonly createdAt: string;
	/** The session's single chat channel. */
	readonly chatChannel: URI;
	/** Present once a backend is attached; absent while the session is storage-only. */
	driver?: ChatDriver;
	/** In-flight backend attach, so concurrent actions wait on one attempt. */
	attaching?: Promise<void>;
	/**
	 * Turn id → the pi session entry that turn ends on.
	 *
	 * Truncation needs it: the protocol names a turn, pi navigates to an entry.
	 * Filled from the rebuild when a session is loaded from disk, and from the
	 * leaf pointer as live turns complete.
	 */
	readonly turnAnchors: Map<string, string>;
	/** Tools the session's active clients provide, and the calls waiting on them. */
	readonly clientTools: ClientTools;
	/** Where the session runs and what it may use; absent runs in-process with every tool. */
	readonly placement?: SessionPlacement;
}

/** Chosen at creation and saved with the session; see sandbox-config.ts. */
export interface SessionPlacement {
	/** A sandbox from sandboxes.json; absent runs pi in this process. */
	readonly sandbox?: string;
	/** A rule set from sandboxes.json for the session's client tools. */
	readonly toolPolicy?: string;
	/** Values the creating client attached, passed into a sandbox as `PI_AHP_CTX_*`. */
	readonly context?: Readonly<Record<string, string>>;
}

/** A saved placement without its absent fields, which the metadata schema reads back as undefined. */
function savedPlacement(
	saved: {
		sandbox?: string | undefined;
		toolPolicy?: string | undefined;
		context?: Record<string, string> | undefined;
	} | null,
): SessionPlacement | undefined {
	if (!saved) return undefined;
	return {
		...(saved.sandbox ? { sandbox: saved.sandbox } : {}),
		...(saved.toolPolicy ? { toolPolicy: saved.toolPolicy } : {}),
		...(saved.context ? { context: saved.context } : {}),
	};
}

/** Creates the agent backend for a session. Absent in storage-only mode. */
export type BackendFactory = (session: LiveSession) => Promise<PiBackend> | PiBackend;

function unsupportedClientActionReason(action: StateAction): string | undefined {
	switch (action.type) {
		case ActionType.SessionWorkingDirectorySet:
		case ActionType.SessionWorkingDirectoryRemoved:
		case ActionType.SessionWorkingDirectoryReplaced:
		case ActionType.ChatWorkingDirectorySet:
		case ActionType.ChatWorkingDirectoryRemoved:
			return "This agent does not support changing working directories";
		case ActionType.SessionCustomizationToggled:
			return "This host cannot toggle customizations";
		case ActionType.SessionMcpServerStartRequested:
		case ActionType.SessionMcpServerStopRequested:
		case ActionType.SessionMcpServerBackgroundRequested:
			return "This host does not support MCP servers";
		case ActionType.SessionConfigChanged:
			return "This session has no mutable configuration";
		case ActionType.ChatConfigChanged:
			return "This chat has no mutable configuration";
		case ActionType.ChatToolCallConfirmed:
		case ActionType.ChatToolCallResultConfirmed:
			return "This host does not ask for tool confirmation";
		case ActionType.ChatInputAnswerChanged:
		case ActionType.ChatInputCompleted:
			return "This host does not support interactive input requests";
		case ActionType.ChatTurnResume:
			return "This host cannot resume an errored turn";
		default:
			return undefined;
	}
}

/** Why an active-client entry cannot be accepted from `clientId`, if it cannot. */
function activeClientRejectionReason(
	client: SessionActiveClient | undefined,
	clientId: string | undefined,
): string | undefined {
	if (typeof client?.clientId !== "string" || !Array.isArray(client.tools)) {
		return "An active client requires a clientId and a tools array";
	}
	if (client.clientId !== clientId) return "A client can only set its own active-client entry";
	// Client customizations are kept in state but not loaded into pi, whose own
	// resources are what it runs. VS Code sends them with every entry, so
	// refusing them would refuse its tools and its sessions too.
	return client.tools.every((tool) => typeof tool?.name === "string" && tool.name.length > 0)
		? undefined
		: "Every client tool requires a name";
}

interface SessionMetadataFlag {
	readonly key: "archive" | "read";
	readonly value: boolean;
}

/** A read or archive change to a session or its one chat, which share the session's flags. */
function metadataFlag(action: StateAction): SessionMetadataFlag | undefined {
	switch (action.type) {
		case ActionType.SessionIsArchivedChanged:
		case ActionType.ChatIsArchivedChanged:
			return { key: "archive", value: action.isArchived };
		case ActionType.SessionIsReadChanged:
		case ActionType.ChatIsReadChanged:
			return { key: "read", value: action.isRead };
		default:
			return undefined;
	}
}

function metadataFlagAction({ key, value }: SessionMetadataFlag, on: "session" | "chat"): StateAction {
	const chat = on === "chat";
	return key === "read"
		? { type: chat ? ActionType.ChatIsReadChanged : ActionType.SessionIsReadChanged, isRead: value }
		: { type: chat ? ActionType.ChatIsArchivedChanged : ActionType.SessionIsArchivedChanged, isArchived: value };
}

export interface CreateSessionRequest {
	readonly channel: URI;
	/**
	 * A set in the protocol, but this host does not declare
	 * `multipleWorkingDirectories`, which is what forbids a client from sending
	 * more than one. Anything past the first is ignored rather than refused —
	 * the session still runs, in the directory the client asked for first.
	 */
	readonly workingDirectories?: readonly URI[];
	readonly provider?: string;
	/** Answers to the schema `resolveSessionConfig` returned. */
	readonly config?: Readonly<Record<string, unknown>>;
	/** The creating client claiming the active-client role, as with `session/activeClientSet`. */
	readonly activeClient?: SessionActiveClient;
}

export interface SessionFileDeletionResult {
	readonly ok: boolean;
	readonly error?: string;
}

export interface SessionRegistryOptions {
	readonly host: AhpHost;
	/** Used for sessions created without one of their own. */
	readonly defaultWorkingDirectory?: string;
	readonly createBackend?: BackendFactory;
	/** Explicit storage boundary; composition chooses durable or in-memory sessions. */
	readonly createSessionManager: SessionManagerFactory;
	readonly metadata: MetadataStore;
	/** Seeds a new chat's draft so a client has a model selected from the start. */
	readonly defaultSelection?: () => ModelSelection | undefined;
	/** Applies creation-time config before the session exists; throwing refuses the creation. */
	readonly applySessionConfig?: (workingDirectory: string, config: CreateSessionRequest["config"]) => void;
	/** Where a new session runs, from its config; validated before the session exists. */
	readonly placementOf?: (config: CreateSessionRequest["config"]) => SessionPlacement | undefined;
	/** The client tools of a session with this placement, its rule set applied. */
	readonly createClientTools?: (placement: SessionPlacement | undefined) => ClientTools;
	/** A failed result or rejection prevents protocol removal. */
	readonly deleteFile?: (path: string) => SessionFileDeletionResult | Promise<SessionFileDeletionResult>;
	/** Locates the file behind a session this host never ran. */
	readonly findSessionFile?: (sessionId: string) => Promise<string | undefined>;
	/**
	 * How long an active client that disconnected keeps its place, and its
	 * running tool calls, while it reconnects. VS Code's agent host uses 30 s.
	 */
	readonly activeClientGraceMs?: number;
	readonly log?: (message: string) => void;
}

export type SessionAvailableListener = (session: LiveSession) => void;
export type SessionDeletionCommittedListener = (sessionId: string) => void | Promise<void>;

/** An effective complete/error outcome for a newly finished turn. */
export interface SessionTurnResult {
	readonly session: URI;
	readonly outcome: "complete" | "error";
	readonly message: Message;
}

export type SessionTurnResultListener = (result: SessionTurnResult) => void;

export class SessionRegistry {
	readonly #options: SessionRegistryOptions;
	readonly #host: AhpHost;
	readonly #operations = new SessionOperations();
	readonly #sessions = new Map<URI, LiveSession>();
	readonly #byChat = new Map<URI, LiveSession>();
	/** Last root-catalog value used as a diff baseline; never authoritative state. */
	readonly #summaryBaselines = new Map<URI, SessionSummary>();
	/** Coalesces duplicate disposal requests and blocks new work during deletion. */
	readonly #disposals = new Map<string, Promise<void>>();
	/** Prevents projection-generated session actions from recursively republishing. */
	readonly #projectingSessions = new Set<URI>();
	readonly #sessionAvailableListeners = new Set<SessionAvailableListener>();
	readonly #sessionDeletionCommittedListeners = new Set<SessionDeletionCommittedListener>();
	readonly #turnResultListeners = new Set<SessionTurnResultListener>();
	/** Session channel and client id of disconnected active clients, against when their grace ends. */
	readonly #graceTimers = new Map<string, ReturnType<typeof setTimeout>>();

	constructor(options: SessionRegistryOptions) {
		this.#options = options;
		this.#host = options.host;

		// Client actions are routed to whichever channel owns them; the host
		// core stays agnostic of chats and backends.
		this.#host.onActionCommitted((channel, action) => {
			this.#keepFlagsInStep(channel, action);
			const owner = this.#byChat.get(channel);
			if (owner) {
				this.#syncClientExecutions(owner);
				if (action.type === ActionType.ChatTurnStarted) {
					this.#applyFallbackTitle(owner);
				}
				const changed = this.#syncChatProjection(owner);
				if (
					changed &&
					(action.type === ActionType.ChatTurnComplete ||
						action.type === ActionType.ChatTurnCancelled ||
						action.type === ActionType.ChatError)
				) {
					this.#markSessionUnreadAfterTurn(owner);
					if (action.type !== ActionType.ChatTurnCancelled) this.#notifyTurnResult(owner, action);
				}
				return;
			}
			const session = this.#sessions.get(channel);
			if (session && !this.#projectingSessions.has(channel)) {
				this.#publishSummary(session);
			}
		});

		this.#host.onClientAction((channel, action) => {
			void this.#routeClientAction(channel, action).catch((error) => {
				this.#options.log?.(`side effect failed for ${channel}: ${String(error)}`);
			});
		});

		this.#host.serve({ chatTruncationRouter: this.routeTruncationAction });
		this.#host.addClientActionValidator((channel, action, clientId) =>
			this.#validateClientAction(channel, action, clientId),
		);
		// A client tool call waits on the client that owns it, so leaving the
		// session, by unsubscribing or disconnecting, ends that client's calls.
		this.#host.onSubscriberCountChanged((channel) => this.#releaseDepartedClients(channel));
		this.#host.addClientActionEffect((channel, action) => {
			const flag = metadataFlag(action);
			if (!flag) return;
			const id = sessionIdFromUri(channel) ?? this.#byChat.get(channel)?.sessionId;
			if (id) this.#options.metadata.sessions.set(id, flag.key, flag.value);
		});
	}

	// ── Lookup ──────────────────────────────────────────────────────────────

	get(uri: URI): LiveSession | undefined {
		return this.#sessions.get(uri);
	}

	getByChat(chatChannel: URI): LiveSession | undefined {
		return this.#byChat.get(chatChannel);
	}

	has(uri: URI): boolean {
		return this.#sessions.has(uri);
	}

	isDisposing(uri: URI): boolean {
		const id = sessionIdFromUri(uri);
		return id !== undefined && this.#disposals.has(id);
	}

	/** Shared with hydration so old disk materialization cannot outlive deletion or ID reuse. */
	get operations(): SessionOperations {
		return this.#operations;
	}

	/** Holds the client action until pi reaches the selected branch. */
	readonly routeTruncationAction: ChatTruncationRouter = (channel, action, apply) => {
		if (action.type !== ActionType.ChatTruncated) return false;
		const session = this.#byChat.get(channel);
		if (!session) return false;
		return this.#operations.run(session.sessionId, () => this.#truncateBeforeCommit(session, action.turnId, apply));
	};

	/** Session read/archive can be persisted without hydrating cold history. */
	readonly routeMetadataAction: SessionMetadataActionRouter = (channel, action, apply) => {
		const flag = metadataFlag(action);
		if (!flag) return false;
		const id = sessionIdFromUri(channel);
		if (!id) return false;
		// Refusing new work on a loaded target must not wait for its deletion to settle.
		if (this.#sessions.has(channel) && this.#disposals.has(id)) {
			apply("session");
			return;
		}
		return this.#operations.run<void>(id, () => {
			if (this.#sessions.has(channel)) {
				apply("session");
				return;
			}
			return this.#updateColdMetadata(channel, id, flag, apply);
		});
	};

	async #updateColdMetadata(
		channel: URI,
		id: string,
		flag: SessionMetadataFlag,
		apply: (kind: "session") => boolean,
	): Promise<void> {
		const file = await this.#options.findSessionFile?.(id);
		// Creation or adoption may have won before this queued operation began its lookup.
		if (this.#sessions.has(channel)) {
			apply("session");
			return;
		}
		if (!file) return;
		if (this.isDisposing(channel) || typeof flag.value !== "boolean") {
			apply("session"); // Let the ordinary validators echo their refusal.
			return;
		}
		const previous = this.#options.metadata.sessions.get(id, flag.key);
		if (previous === flag.value) {
			apply("session");
			return;
		}
		const other = this.#options.metadata.sessions.get(id, flag.key === "read" ? "archive" : "read");
		if (apply("session")) {
			const isRead = flag.key === "read" ? flag.value : other;
			const isArchived = flag.key === "archive" ? flag.value : other;
			try {
				notifySessionSummaryChanged(this.#host, channel, {
					status:
						SessionStatus.Idle | (isRead ? SessionStatus.IsRead : 0) | (isArchived ? SessionStatus.IsArchived : 0),
				});
			} catch (error) {
				// Publication failure cannot turn an already-accepted action into a rejection.
				this.#options.log?.(`session summary publication failed for ${channel}: ${String(error)}`);
			}
		}
	}

	/** Observes sessions after their registry and protocol channels exist. */
	onSessionAvailable(listener: SessionAvailableListener): () => void {
		this.#sessionAvailableListeners.add(listener);
		for (const session of this.#sessions.values()) this.#notifySessionAvailable(listener, session);
		return () => this.#sessionAvailableListeners.delete(listener);
	}

	/** Runs after durable deletion commits, before protocol channels disappear. */
	onSessionDeletionCommitted(listener: SessionDeletionCommittedListener): () => void {
		this.#sessionDeletionCommittedListeners.add(listener);
		return () => this.#sessionDeletionCommittedListeners.delete(listener);
	}

	/** Observes effective complete/error outcomes, not stale or cancelled actions. */
	onTurnResult(listener: SessionTurnResultListener): () => void {
		this.#turnResultListeners.add(listener);
		return () => this.#turnResultListeners.delete(listener);
	}

	/** Live summaries that override or supplement pi's on-disk catalogue. */
	catalogueOverrides(): LiveSessionCatalogueEntry[] {
		return [...this.#sessions.values()].map((session) => {
			const file = session.sessionManager.getSessionFile();
			return {
				summary: this.#summaryOf(session),
				...(file ? { file } : {}),
			};
		});
	}

	// ── Lifecycle ───────────────────────────────────────────────────────────

	/**
	 * Handles `createSession`.
	 *
	 * Returns as soon as the channel exists; readiness arrives later as a
	 * `session/ready` action on that channel.
	 */
	create(request: CreateSessionRequest, clientId?: string): void | Promise<void> {
		const uri = request.channel;
		const sessionId = sessionIdFromUri(uri);
		if (!sessionId) {
			throw ProtocolError.invalidParams(`Not a session URI: ${uri}`);
		}
		if (request.activeClient) {
			const invalid = activeClientRejectionReason(request.activeClient, clientId);
			if (invalid) throw ProtocolError.invalidParams(invalid);
		}
		if (this.#disposals.has(sessionId) || this.#byChat.has(chatUri(sessionId)) || this.#host.store.has(uri)) {
			throw ProtocolError.sessionAlreadyExists(uri);
		}
		if (request.provider !== undefined && request.provider !== PI_PROVIDER) {
			throw ProtocolError.providerNotFound(request.provider);
		}
		return this.#operations.run<void>(sessionId, () => this.#createOnce(request, sessionId));
	}

	#createOnce(request: CreateSessionRequest, sessionId: string): void {
		const uri = request.channel;
		if (this.#disposals.has(sessionId) || this.#byChat.has(chatUri(sessionId)) || this.#host.store.has(uri)) {
			throw ProtocolError.sessionAlreadyExists(uri);
		}
		const requested = request.workingDirectories?.[0];
		const workingDirectory = requested
			? fileUriToPath(requested)
			: (this.#options.defaultWorkingDirectory ?? process.cwd());
		const placement = this.#options.placementOf?.(request.config);
		this.#options.applySessionConfig?.(workingDirectory, request.config);
		if (placement) this.#options.metadata.sessions.set(sessionId, "placement", placement);

		const title = NEW_SESSION_TITLE;
		const createdAt = new Date().toISOString();
		// pi withholds the session file until an assistant message exists; the
		// manager still owns the target directory and in-memory entry tree now.
		const sessionManager = this.#options.createSessionManager(workingDirectory, sessionId);
		this.#host.store.create(uri, {
			...initialSessionState(PI_PROVIDER, title, workingDirectory),
			...(request.activeClient ? { activeClients: [request.activeClient] } : {}),
		});
		const chatChannel = installDefaultChat(this.#host, uri, sessionId, title, this.#options.defaultSelection?.());

		const session: LiveSession = {
			uri,
			sessionId,
			workingDirectory,
			sessionManager,
			chatChannel,
			createdAt,
			turnAnchors: new Map(),
			clientTools: this.#clientTools(placement),
			...(placement ? { placement } : {}),
		};
		if (request.activeClient) session.clientTools.setClients([request.activeClient]);
		this.#track(session);
		this.#notifySessionAvailableToAll(session);

		const summary = this.#summaryOf(session);
		notifySessionAdded(this.#host, summary);
		this.#summaryBaselines.set(uri, summary);
		this.#bumpActiveSessions();

		// Readiness is genuinely asynchronous once a backend is involved: the
		// client already holds the channel and sees `lifecycle: 'creating'` until
		// the agent is up.
		void this.#attachBackend(session);
	}

	/**
	 * Registers a session loaded from disk.
	 *
	 * Deliberately without a backend: a client browsing its history would
	 * otherwise start an agent for every session it looks at. The agent is
	 * attached on the first action that needs one.
	 */
	adopt(
		session: Omit<LiveSession, "driver" | "attaching" | "turnAnchors" | "clientTools"> & {
			turnAnchors?: Map<string, string>;
		},
	): LiveSession {
		const existing = this.#sessions.get(session.uri);
		if (existing) {
			return existing;
		}
		const placement = savedPlacement(this.#options.metadata.sessions.get(session.sessionId, "placement"));
		const adopted: LiveSession = {
			...session,
			turnAnchors: session.turnAnchors ?? new Map(),
			clientTools: this.#clientTools(placement),
			...(placement ? { placement } : {}),
		};
		this.#track(adopted);
		this.#notifySessionAvailableToAll(adopted);
		this.#summaryBaselines.set(adopted.uri, this.#summaryOf(adopted));
		this.#bumpActiveSessions();
		return adopted;
	}

	#clientTools(placement: SessionPlacement | undefined): ClientTools {
		return this.#options.createClientTools?.(placement) ?? new ClientTools();
	}

	/**
	 * Handles `disposeSession`.
	 *
	 * Works for any session in the catalogue, not just ones this host has
	 * running. Most sessions a client can see were written by pi and have never
	 * been live here, so refusing to dispose them would make the delete
	 * affordance fail on almost everything the list shows.
	 *
	 * AHP requires backend teardown and catalogue removal but does not prescribe
	 * how a host stores sessions. This catalogue is the set of pi session files,
	 * so stable removal also requires deleting the backing file via the same
	 * trash-then-unlink path pi's own `/resume` delete uses.
	 */
	dispose(uri: URI): Promise<void> {
		const id = sessionIdFromUri(uri);
		if (!id) {
			return Promise.reject(ProtocolError.sessionNotFound(uri));
		}
		const pending = this.#disposals.get(id);
		if (pending) {
			return pending;
		}

		// Defer the work so the gate is installed before backend shutdown can emit
		// events or any other message can observe the transition.
		const operation = Promise.resolve().then(() => this.#operations.run(id, () => this.#disposeOnce(uri, id)));
		this.#disposals.set(id, operation);
		const clear = (): void => {
			if (this.#disposals.get(id) === operation) {
				this.#disposals.delete(id);
			}
		};
		void operation.then(clear, clear);
		return operation;
	}

	/** Closes every running backend, as the host shuts down. */
	async close(): Promise<void> {
		await Promise.all([...this.#sessions.values()].map((session) => session.driver?.dispose()));
	}

	async #disposeOnce(uri: URI, sessionId: string): Promise<void> {
		const session = this.#sessions.get(uri);
		let file: string | undefined;

		try {
			if (session) {
				for (const [key, timer] of this.#graceTimers) {
					if (!key.startsWith(`${session.uri}\0`)) continue;
					clearTimeout(timer);
					this.#graceTimers.delete(key);
				}
				session.clientTools.failAll("The session was disposed.");
				const driver = session.driver;
				if (driver) {
					await driver.quiesce();
					// Extensions may still write to the session as they shut down, so
					// they go before its file. Should deleting the file fail, the
					// session stays without a backend until its next action.
					await driver.dispose();
					delete session.driver;
				}
				file = session.sessionManager.getSessionFile();

				// Storage-only or failed-start backends have no driver to close a turn.
				const chat = this.#host.store.get(session.chatChannel) as ChatState | undefined;
				if (chat?.activeTurn) {
					const started = Date.parse(chat.activeTurn.startedAt);
					this.#host.dispatchServerAction(session.chatChannel, {
						type: ActionType.ChatTurnCancelled,
						turnId: chat.activeTurn.id,
						duration: Number.isFinite(started) ? Math.max(0, Date.now() - started) : 0,
					});
				}
			} else {
				file = await this.#options.findSessionFile?.(sessionId);
				if (!file && !this.#host.store.has(uri)) {
					throw ProtocolError.sessionNotFound(uri);
				}
			}

			if (file) {
				const deleteFile = this.#options.deleteFile;
				if (!deleteFile) {
					throw new Error("durable session deletion is not configured");
				}
				const result = await deleteFile(file);
				if (!result.ok) {
					throw new Error(result.error ?? "the durable session file remains");
				}
			}
		} catch (error) {
			if (error instanceof ProtocolError) {
				throw error;
			}
			const message = error instanceof Error ? error.message : String(error);
			throw new Error(`Could not dispose session ${uri}: ${message}`);
		}

		// Pi removal cannot be rolled back. Report sidecar cleanup failure, then finish disposal.
		try {
			this.#options.metadata.sessions.deleteId(sessionId);
		} catch (error) {
			this.#options.log?.(`metadata cleanup failed for ${uri}: ${String(error)}`);
		}

		// Durable deletion is now committed. Protocol children disappear before
		// the parent so their subscribers can observe final cleanup actions.
		for (const listener of this.#sessionDeletionCommittedListeners) {
			try {
				await listener(sessionId);
			} catch (error) {
				this.#options.log?.(`protocol child cleanup failed for ${uri}: ${String(error)}`);
			}
		}

		// Re-read the live entry defensively so cleanup cannot leave registry and
		// protocol state disagreeing.
		const current = this.#sessions.get(uri);
		if (current) {
			await current.driver?.dispose();
			this.#sessions.delete(uri);
			this.#byChat.delete(current.chatChannel);
			// Disposing a session cascades to every chat in its catalog.
			this.#host.deleteChannel(current.chatChannel);
		} else {
			this.#host.deleteChannel(chatUri(sessionId));
		}
		this.#host.deleteChannel(uri);
		this.#summaryBaselines.delete(uri);
		notifySessionRemoved(this.#host, uri);
		this.#bumpActiveSessions();
	}

	// ── Backend attachment ──────────────────────────────────────────────────

	async #attachBackend(session: LiveSession): Promise<void> {
		// Concurrent actions during startup must wait on one attempt, not race
		// to build a second agent over the same session file.
		if (session.attaching) {
			return session.attaching;
		}
		session.attaching = this.#startBackend(session).finally(() => {
			delete session.attaching;
		});
		return session.attaching;
	}

	async #startBackend(session: LiveSession): Promise<void> {
		if (!this.#options.createBackend) {
			// Storage-only mode: the session owns identity and history but has no
			// agent, so it is ready as soon as it exists.
			this.#host.dispatchServerAction(session.uri, { type: ActionType.SessionReady });
			return;
		}
		try {
			const backend = await this.#options.createBackend(session);
			// Disposal may win while an asynchronous backend is starting. Never
			// attach a late backend to a session that no longer exists.
			if (!this.#isTracked(session)) {
				await backend.dispose?.();
				return;
			}
			const driver = new ChatDriver({
				host: this.#host,
				chatChannel: session.chatChannel,
				backend,
				workingDirectory: session.workingDirectory,
				clientTools: session.clientTools,
				onSessionNameChanged: (name) => {
					if (this.#isTracked(session)) this.#publishTitle(session, name ?? this.#unnamedTitle(session));
				},
				// A completed turn's last entry is wherever the leaf now points.
				recordTurnAnchor: (turnId) => {
					const leaf = session.sessionManager.getLeafEntry();
					// Navigating to a user entry branches before it, so it cannot
					// represent "keep this cancelled user-only turn" safely.
					if (!leaf || (leaf.type === "message" && leaf.message.role === "user")) {
						return;
					}
					session.turnAnchors.set(turnId, leaf.id);
				},
				...(this.#options.log ? { log: this.#options.log } : {}),
			});
			await driver.start();
			if (!this.#isTracked(session)) {
				await driver.dispose();
				return;
			}
			session.driver = driver;
			// What the agent loaded, its extensions' own resources included, replaces
			// the list a session showed before it started.
			const resources = backend.resources?.();
			if (resources) {
				this.#host.dispatchServerAction(session.uri, {
					type: ActionType.SessionCustomizationsChanged,
					customizations: customizationsOf(resources),
				});
			}
			this.#host.dispatchServerAction(session.uri, { type: ActionType.SessionReady });
			// What pi runs on can differ from the selection seeded before it started.
			driver.publishSelection();
		} catch (error) {
			if (!this.#isTracked(session)) return;
			const message = error instanceof Error ? error.message : String(error);
			this.#host.dispatchServerAction(session.uri, {
				type: ActionType.SessionCreationFailed,
				error: { errorType: "backendStartFailed", message },
			});

			// A turn may already be active: the client's `chat/turnStarted` was
			// reduced before the agent was asked for. Nothing will ever emit
			// `agent_settled` now, so close it here or the chat sits in progress
			// forever with no reply and no error.
			const chat = this.#host.store.get(session.chatChannel) as ChatState | undefined;
			if (chat?.activeTurn) {
				this.#host.dispatchServerAction(session.chatChannel, {
					type: ActionType.ChatError,
					turnId: chat.activeTurn.id,
					duration: 0,
					part: {
						kind: ResponsePartKind.Error,
						error: { errorType: "backendStartFailed", message },
					},
				});
			}
		}
	}

	// ── Client actions ──────────────────────────────────────────────────────

	#validateClientAction(channel: URI, action: StateAction, clientId?: string): string | undefined {
		const session = this.#sessions.get(channel) ?? this.#byChat.get(channel);
		if (this.isDisposing(channel) || (session && this.#disposals.has(session.sessionId))) {
			return "This session is being disposed";
		}

		const unsupported = unsupportedClientActionReason(action);
		if (unsupported) {
			return unsupported;
		}

		const chat = this.#host.store.get(channel) as ChatState | undefined;
		switch (action.type) {
			case ActionType.SessionActiveClientSet:
				return activeClientRejectionReason(action.activeClient, clientId);
			case ActionType.SessionActiveClientRemoved:
				return action.clientId === clientId ? undefined : "A client can only remove itself";
			case ActionType.ChatToolCallComplete:
			case ActionType.ChatToolCallContentChanged: {
				const owner = session?.clientTools.ownerOf(action.toolCallId);
				if (!owner) return "No client tool call is waiting with that id";
				if (owner !== clientId) return "Only the client that owns this tool call can report on it";
				if (action.type === ActionType.ChatToolCallComplete && typeof action.result?.success !== "boolean") {
					return "A tool call result requires success";
				}
				return undefined;
			}
			case ActionType.SessionTitleChanged:
				return typeof action.title === "string" ? undefined : "A session title must be a string";
			case ActionType.SessionIsArchivedChanged:
				if (typeof action.isArchived !== "boolean") return "The archive flag must be a boolean";
				return sessionIdFromUri(channel) ? undefined : "This session is unavailable";
			case ActionType.SessionIsReadChanged:
				if (typeof action.isRead !== "boolean") return "The read flag must be a boolean";
				return sessionIdFromUri(channel) ? undefined : "This session is unavailable";
			case ActionType.ChatIsArchivedChanged:
				return typeof action.isArchived === "boolean" ? undefined : "The archive flag must be a boolean";
			case ActionType.ChatIsReadChanged:
				return typeof action.isRead === "boolean" ? undefined : "The read flag must be a boolean";
			case ActionType.ChatTurnStarted: {
				if (typeof action.turnId !== "string" || typeof action.startedAt !== "string") {
					return "A turn requires string turnId and startedAt fields";
				}
				const invalid = messageRejectionReason(action.message);
				if (invalid) return invalid;
				if (action.queuedMessageId !== undefined) {
					return "Only the host can start a queued message";
				}
				return chat?.activeTurn ? "A turn is already active" : undefined;
			}
			case ActionType.ChatTurnCancelled:
				if (typeof action.turnId !== "string" || typeof action.duration !== "number") {
					return "Turn cancellation requires a turnId and duration";
				}
				return chat?.activeTurn?.id === action.turnId ? undefined : "No matching active turn to cancel";
			case ActionType.ChatPendingMessageSet: {
				if (
					typeof action.id !== "string" ||
					(action.kind !== PendingMessageKind.Steering && action.kind !== PendingMessageKind.Queued)
				) {
					return "A pending message requires an id and supported kind";
				}
				const invalid = messageRejectionReason(action.message);
				if (invalid) return invalid;
				if (!session?.driver?.holdsSteering(action.id)) return undefined;
				// Repeating what pi already has changes nothing; anything else would.
				const held = chat?.queuedMessages?.find((message) => message.id === action.id);
				return action.kind === PendingMessageKind.Steering && isDeepStrictEqual(action.message, held?.message)
					? undefined
					: "A steering message cannot be changed once pi has it";
			}
			case ActionType.ChatPendingMessageRemoved:
				if (typeof action.id !== "string") return "A pending message removal requires an id";
				if (action.kind !== PendingMessageKind.Steering && action.kind !== PendingMessageKind.Queued) {
					return "Unsupported pending message kind";
				}
				if (session?.driver?.holdsSteering(action.id)) return "A steering message cannot be withdrawn once pi has it";
				return chat?.queuedMessages?.some(
					(message) => message.id === action.id && (message.kind ?? PendingMessageKind.Queued) === action.kind,
				)
					? undefined
					: "No matching pending message to remove";
			case ActionType.ChatQueuedMessagesReordered:
				return Array.isArray(action.order) && action.order.every((id) => typeof id === "string")
					? undefined
					: "Queued message order must be an array of ids";
			case ActionType.ChatDraftChanged: {
				if (action.draft === undefined) return undefined;
				const invalid = messageRejectionReason(action.draft);
				if (invalid) return invalid;
				return action.draft.origin.kind === MessageKind.User ? undefined : "A client can only draft a user message";
			}
			case ActionType.ChatTruncated: {
				if (action.turnId !== undefined && (typeof action.turnId !== "string" || action.turnId.length === 0)) {
					return "A truncation turnId must be a non-empty string";
				}
				if (chat?.activeTurn) return "Cannot truncate while a turn is active";
				const session = this.#byChat.get(channel);
				if (!session) return undefined;
				if (!session.driver && !this.#options.createBackend) return "Cannot truncate without an agent backend";
				if (session.placement?.sandbox || (session.driver && !session.driver.canTruncate)) {
					return "This session's agent cannot move back to an earlier turn";
				}
				if (
					action.turnId !== undefined &&
					!chat?.turns.some((turn) => turn.id === action.turnId) &&
					!chat?.turnsNextCursor
				) {
					return `Cannot truncate: turn ${action.turnId} is not in the chat's loaded history`;
				}
				return truncationAnchor(session, action.turnId)
					? undefined
					: `Cannot truncate: no session entry matches turn ${action.turnId ?? "(all)"}`;
			}
			default:
				return undefined;
		}
	}

	/**
	 * Routes a client action to whatever owns it.
	 *
	 * Chat actions go to the chat's driver, starting the agent first if this
	 * session has only ever been read from disk. Session actions are handled
	 * here — they carry no turn and need no agent.
	 */
	async #routeClientAction(channel: URI, action: StateAction): Promise<void> {
		const owningSession = this.#sessions.get(channel);
		if (owningSession) {
			this.#handleSessionAction(owningSession, action);
			return;
		}

		const session = this.#byChat.get(channel);
		if (!session) return;
		// Truncation already navigated pi before its client action was committed.
		if (action.type === ActionType.ChatTruncated) return;
		// A client reporting on its own tool: the call in pi is waiting for this.
		if (action.type === ActionType.ChatToolCallComplete) {
			session.clientTools.complete(action.toolCallId, action.result);
			return;
		}
		if (action.type === ActionType.ChatToolCallContentChanged) return;
		if (!session.driver) {
			await this.#attachBackend(session);
		}
		// An action accepted before disposal may have been waiting for lazy
		// backend startup. A deleted session has nothing left for it to change.
		const disposal = this.#disposals.get(session.sessionId);
		if (disposal) {
			try {
				await disposal;
				return;
			} catch {
				// The session survived, but deleting it closed any backend it had:
				// unless one has started since, the action never reaches pi.
			}
		}
		if (!this.#isTracked(session)) {
			return;
		}
		if (action.type === ActionType.ChatTurnStarted) {
			const chat = this.#host.store.get(channel) as ChatState | undefined;
			if (chat?.activeTurn?.id !== action.turnId) {
				return;
			}
		}
		session.driver?.handleClientAction(channel, action);
	}

	/**
	 * Drops active clients that no longer subscribe to their session.
	 *
	 * A client that unsubscribed is removed at once. One whose connection dropped
	 * keeps its place and its running tool calls for a grace period, as VS Code's
	 * agent host does, so a client that reconnects with the same id and
	 * resubscribes carries on. When the grace runs out it is removed, and its
	 * waiting calls fail.
	 */
	#releaseDepartedClients(channel: URI): void {
		const session = this.#sessions.get(channel);
		const state = session ? (this.#host.store.get(channel) as SessionState | undefined) : undefined;
		if (!session || !state?.activeClients.length) return;
		const subscribed = new Set(this.#host.subscribedClients(channel));
		const grace = this.#options.activeClientGraceMs ?? 30_000;
		for (const client of state.activeClients) {
			const key = `${channel}\0${client.clientId}`;
			if (subscribed.has(client.clientId)) {
				clearTimeout(this.#graceTimers.get(key));
				this.#graceTimers.delete(key);
				continue;
			}
			if (grace > 0 && !this.#host.isClientConnected(client.clientId)) {
				if (this.#graceTimers.has(key)) continue;
				const timer = setTimeout(() => {
					this.#graceTimers.delete(key);
					if (!this.#host.subscribedClients(channel).includes(client.clientId)) {
						this.#removeActiveClient(session, channel, client.clientId);
					}
				}, grace);
				timer.unref?.();
				this.#graceTimers.set(key, timer);
				continue;
			}
			this.#removeActiveClient(session, channel, client.clientId);
		}
	}

	#removeActiveClient(session: LiveSession, channel: URI, clientId: string): void {
		const state = this.#host.store.get(channel) as SessionState | undefined;
		if (!state?.activeClients.some((client) => client.clientId === clientId)) return;
		this.#host.dispatchServerAction(channel, { type: ActionType.SessionActiveClientRemoved, clientId });
		session.clientTools.setClients((this.#host.store.get(channel) as SessionState | undefined)?.activeClients ?? []);
	}

	#handleSessionAction(session: LiveSession, action: StateAction): void {
		if (action.type === ActionType.SessionActiveClientSet || action.type === ActionType.SessionActiveClientRemoved) {
			const state = this.#host.store.get(session.uri) as SessionState | undefined;
			session.clientTools.setClients(state?.activeClients ?? []);
			return;
		}
		if (action.type !== ActionType.SessionTitleChanged) {
			return;
		}

		// The reducer has already updated the in-memory title. Persisting it is
		// what makes the rename survive a restart: pi stores session names as
		// `session_info` entries, and this is the same call its own `/resume`
		// rename makes — so a session renamed here reads the same in pi's CLI.
		const rename = session.driver?.renameSession(action.title);
		if (rename) {
			// The backend owns the session file while it runs; a second writer would fork it.
			rename.catch((error: unknown) =>
				this.#options.log?.(`could not persist title for ${session.uri}: ${String(error)}`),
			);
		} else {
			try {
				session.sessionManager.appendSessionInfo(action.title);
			} catch (error) {
				this.#options.log?.(`could not persist title for ${session.uri}: ${String(error)}`);
			}
		}

		// The chat mirrors the session's title. Updating its modification time
		// lets the ordinary chat-to-session projection update the root catalogue.
		this.#renameChat(session, action.title);
	}

	#applyFallbackTitle(session: LiveSession): void {
		const state = this.#host.store.get(session.uri) as SessionState | undefined;
		if (state?.title !== NEW_SESSION_TITLE || session.sessionManager.getSessionName()) {
			return;
		}
		this.#publishTitle(session, this.#unnamedTitle(session));
	}

	#unnamedTitle(session: LiveSession): string {
		// The first prompt may have reached AHP but not yet been recorded by pi.
		const chat = this.#host.store.get(session.chatChannel) as ChatState | undefined;
		const text = firstUserText(session.sessionManager.getEntries()) ?? chat?.activeTurn?.message.text;
		return fallbackSessionTitle(text) ?? NEW_SESSION_TITLE;
	}

	#publishTitle(session: LiveSession, title: string): void {
		// Neither an unnamed-session fallback nor a name already recorded by pi
		// needs another session_info entry.
		const state = this.#host.store.get(session.uri) as SessionState | undefined;
		if (!state) return;
		if (state.title !== title) {
			this.#host.dispatchServerAction(session.uri, { type: ActionType.SessionTitleChanged, title });
		}
		this.#renameChat(session, title, false);
	}

	#renameChat(session: LiveSession, title: string, touch = true): void {
		const chat = this.#host.store.get(session.chatChannel) as ChatState | undefined;
		if (!chat || chat.title === title) {
			return;
		}
		// There is no chat title action in AHP 0.9. Replace the authoritative
		// chat state, then run the same projection used after ordinary actions.
		this.#host.store.create(
			session.chatChannel,
			{ ...chat, title, ...(touch ? { modifiedAt: new Date().toISOString() } : {}) },
			"chat",
		);
		this.#syncChatProjection(session);
	}

	// ── History ─────────────────────────────────────────────────────────────

	/** Serves `fetchTurns`; the page is dispatched before this resolves. */
	async fetchTurns(channel: URI, cursor: string | undefined): Promise<void> {
		const session = this.#byChat.get(channel);
		if (!session) {
			throw ProtocolError.notFound(channel);
		}
		dispatchOlderTurns(this.#host, channel, session, cursor);
	}

	async #truncateBeforeCommit(session: LiveSession, turnId: string | undefined, apply: () => void): Promise<void> {
		const channel = session.chatChannel;
		const chat = this.#host.store.get(channel) as ChatState | undefined;
		if (!this.#isTracked(session) || this.#disposals.has(session.sessionId) || !chat) {
			throw new Error("This session is unavailable");
		}
		if (chat.activeTurn) throw new Error("Cannot truncate while a turn is active");
		const anchor = truncationAnchor(session, turnId);
		if (!anchor || !session.sessionManager.getBranch().some((entry) => entry.id === anchor)) {
			throw new Error(`No current session entry matches turn ${turnId ?? "(all)"}`);
		}
		if (turnId !== undefined) loadTruncationTarget(this.#host, channel, session, turnId);
		if (!session.driver) await this.#attachBackend(session);
		if (!session.driver) throw new Error("The agent backend is unavailable");
		if ((this.#host.store.get(channel) as ChatState | undefined)?.activeTurn) {
			throw new Error("Cannot truncate while a turn is active");
		}
		if (!(await session.driver.truncate(anchor))) throw new Error("The agent refused truncation");
		// Commit before releasing the per-session gate: a queued deletion must not
		// remove the chat between pi's navigation and the protocol action.
		apply();
	}

	// ── Internals ───────────────────────────────────────────────────────────

	#summaryOf(session: LiveSession): SessionSummary {
		const state = this.#host.store.get(session.uri) as SessionState | undefined;
		if (!state) {
			throw new Error(`Session state is missing: ${session.uri}`);
		}
		return sessionSummaryOf(session.uri, session.createdAt, state, {
			...state._meta,
			piSessionId: session.sessionId,
		});
	}

	/** Publishes only changed root-catalog fields. */
	#publishSummary(session: LiveSession): void {
		const current = this.#summaryOf(session);
		const previous = this.#summaryBaselines.get(session.uri);
		const changes: Partial<SessionSummary> = {};
		if (!previous || current.title !== previous.title) changes.title = current.title;
		if (!previous || current.status !== previous.status) changes.status = current.status;
		if (!previous || current.modifiedAt !== previous.modifiedAt) changes.modifiedAt = current.modifiedAt;
		if (current.chats && JSON.stringify(current.chats) !== JSON.stringify(previous?.chats))
			changes.chats = current.chats;
		if (current.defaultChat && current.defaultChat !== previous?.defaultChat) changes.defaultChat = current.defaultChat;
		this.#summaryBaselines.set(session.uri, current);
		if (Object.keys(changes).length > 0) {
			notifySessionSummaryChanged(this.#host, session.uri, changes);
		}
	}

	/**
	 * Projects a reduced chat summary onto its parent session and root catalog.
	 *
	 * The SDK's chat-catalog reducer updates `SessionState.chats[]`, not the
	 * session's activity bits. Root summaries derive live status from the catalog.
	 */
	#syncChatProjection(session: LiveSession): boolean {
		this.#projectingSessions.add(session.uri);
		let changed = false;
		try {
			changed = syncChatSummary(this.#host, session.uri, session.chatChannel);
			if (!changed) return false;

			const state = this.#host.store.get(session.uri) as SessionState | undefined;
			if (!state) return false;
			const aggregate = aggregateSessionChats(state);
			if (state.activity !== aggregate.activity) {
				this.#host.dispatchServerAction(session.uri, {
					type: ActionType.SessionActivityChanged,
					activity: aggregate.activity,
				});
			}
		} finally {
			this.#projectingSessions.delete(session.uri);
		}
		if (!this.#isTracked(session)) return false;
		this.#publishSummary(session);
		return true;
	}

	/** Lists the chat's running client tool calls in the session's `inputNeeded`, for clients that look there. */
	#syncClientExecutions(session: LiveSession): void {
		const actions = clientExecutionActions(
			this.#host.store.get(session.uri) as SessionState | undefined,
			session.chatChannel,
			this.#host.store.get(session.chatChannel) as ChatState | undefined,
		);
		for (const action of actions) this.#host.dispatchServerAction(session.uri, action);
	}

	#notifyTurnResult(
		session: LiveSession,
		action: Extract<StateAction, { type: ActionType.ChatTurnComplete | ActionType.ChatError }>,
	): void {
		const turn = (this.#host.store.get(session.chatChannel) as ChatState | undefined)?.turns.at(-1);
		const expected = action.type === ActionType.ChatError ? TurnState.Error : TurnState.Complete;
		if (turn?.id !== action.turnId || turn.state !== expected) return;
		const result: SessionTurnResult = {
			session: session.uri,
			outcome: action.type === ActionType.ChatError ? "error" : "complete",
			message: turn.message,
		};
		for (const listener of this.#turnResultListeners) {
			try {
				listener(result);
			} catch (error) {
				this.#options.log?.(`turn result listener failed for ${session.uri}: ${String(error)}`);
			}
		}
	}

	/**
	 * pi has one chat per session, so a read or archive change to either is
	 * carried over to the other; whatever started it persisted the flag.
	 */
	#keepFlagsInStep(channel: URI, action: StateAction): void {
		const flag = metadataFlag(action);
		if (!flag) return;
		const owner = this.#byChat.get(channel);
		const session = owner ?? this.#sessions.get(channel);
		if (!session) return;
		const other = owner ? session.uri : session.chatChannel;
		const state = this.#host.store.get(other) as { readonly status: SessionStatus } | undefined;
		const bit = flag.key === "read" ? SessionStatus.IsRead : SessionStatus.IsArchived;
		if (!state || Boolean(state.status & bit) === flag.value) return;
		this.#host.dispatchServerAction(other, metadataFlagAction(flag, owner ? "session" : "chat"));
	}

	#markSessionUnreadAfterTurn(session: LiveSession): void {
		const reportFailure = (error: unknown): void => {
			this.#options.log?.(`could not persist unread state for ${session.uri}: ${String(error)}`);
		};
		try {
			const update = this.#operations.run(session.sessionId, () => {
				if (!this.#isTracked(session) || this.#disposals.has(session.sessionId)) return;
				const state = this.#host.store.get(session.uri) as SessionState | undefined;
				if (!state || !(state.status & SessionStatus.IsRead) || state.status & SessionStatus.IsArchived) return;
				this.#options.metadata.sessions.set(session.sessionId, "read", false);
				this.#host.dispatchServerAction(session.uri, { type: ActionType.SessionIsReadChanged, isRead: false });
			});
			if (update instanceof Promise) void update.catch(reportFailure);
		} catch (error) {
			reportFailure(error);
		}
	}

	#track(session: LiveSession): void {
		this.#sessions.set(session.uri, session);
		this.#byChat.set(session.chatChannel, session);
	}

	/** Whether `session` is still the one tracked under its URI, neither removed nor replaced. */
	#isTracked(session: LiveSession): boolean {
		return this.#sessions.get(session.uri) === session;
	}

	#notifySessionAvailableToAll(session: LiveSession): void {
		for (const listener of this.#sessionAvailableListeners) this.#notifySessionAvailable(listener, session);
	}

	#notifySessionAvailable(listener: SessionAvailableListener, session: LiveSession): void {
		try {
			listener(session);
		} catch (error) {
			this.#options.log?.(`session availability listener failed for ${session.uri}: ${String(error)}`);
		}
	}

	#bumpActiveSessions(): void {
		this.#host.dispatchServerAction(ROOT_CHANNEL, {
			type: ActionType.RootActiveSessionsChanged,
			activeSessions: this.#sessions.size,
		});
	}
}

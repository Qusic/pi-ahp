/**
 * The in-process pi backend.
 *
 * Embeds `AgentSession` directly rather than spawning `pi --mode rpc`, reusing
 * pi's SDK services and configuration. A subprocess would add process lifecycle
 * and stdio backpressure without isolating provider credentials or user
 * resources. The narrow {@link PiBackend} seam keeps those concerns out of the
 * mapper and chat driver.
 *
 * @see ../pi/chat-driver.ts for how a backend is driven
 */

import { isAbsolute } from "node:path";
import type { ImageContent } from "@earendil-works/pi-ai";
import {
	type AgentSession,
	type AgentSessionEvent,
	createAgentSessionFromServices,
	type ExtensionFactory,
	type SessionManager,
} from "@earendil-works/pi-coding-agent";
import type { ModelSelection } from "@microsoft/agent-host-protocol";
import type { PiBackend } from "./chat-driver.ts";
import type { ClientTools } from "./client-tools.ts";
import type { PiResources } from "./customizations.ts";
import { prepareImagesForPi } from "./image-input.ts";
import { findModelBySelectionId, modelSelectionId, THINKING_CONFIG_KEY } from "./models.ts";
import { createPiServices } from "./services.ts";
import type { ExtensionCommand } from "./slash-commands.ts";

export interface InProcessBackendOptions {
	readonly cwd: string;
	/** Reuses the session manager the host already allocated, so ids line up. */
	readonly sessionManager: SessionManager;
	/** Where pi's diagnostics and extension errors go. */
	readonly log?: (message: string) => void;
	/** Registers the tools the session's active clients provide. */
	readonly clientTools?: ClientTools;
}

/**
 * Wraps an `AgentSession` in the narrow surface the driver needs.
 *
 * `AgentSession.prompt()` spans the full run. The driver tracks that promise
 * without blocking action routing, while session events stream protocol state
 * and `abort()` remains available for cancellation.
 */
export class InProcessPiBackend implements PiBackend {
	readonly #session: AgentSession;
	readonly #log: ((message: string) => void) | undefined;
	readonly #selectionListeners = new Set<() => void>();

	private constructor(session: AgentSession, log: ((message: string) => void) | undefined) {
		this.#session = session;
		this.#log = log;
	}

	static async create(options: InProcessBackendOptions): Promise<InProcessPiBackend> {
		// pi loads its extensions while it builds the session, before there is a backend to report to.
		let backend: InProcessPiBackend | undefined;
		const report = (): void => {
			if (backend) backend.#reportSelection();
		};
		const services = await createPiServices(options.cwd, options.log, [
			{ name: "pi-ahp", factory: selectionReporter(report), hidden: true },
			...(options.clientTools ? [{ name: "client-tools", factory: options.clientTools.extension, hidden: true }] : []),
		]);
		const { session } = await createAgentSessionFromServices({ services, sessionManager: options.sessionManager });
		backend = new InProcessPiBackend(session, options.log);
		return backend;
	}

	/**
	 * Binds pi's extensions, which fires their `session_start`.
	 *
	 * Without a UI context, as in pi's print mode: this host does not bridge
	 * extension dialogs to clients. Without command actions too: AHP has no
	 * counterpart to their new, fork and switch-session operations.
	 */
	async start(): Promise<void> {
		await this.#session.bindExtensions({
			onError: (error) => this.#log?.(`error: ${error.extensionPath} in ${error.event}: ${error.error}`),
		});
	}

	get session(): AgentSession {
		return this.#session;
	}

	subscribe(listener: (event: AgentSessionEvent) => void): () => void {
		return this.#session.subscribe(listener);
	}

	async prompt(text: string, images?: ImageContent[], signal?: AbortSignal): Promise<void> {
		if (signal?.aborted) {
			return;
		}
		const prepared = await prepareImagesForPi(images, this.#session.settingsManager.getImageAutoResize());
		if (signal?.aborted) {
			return;
		}
		await this.#session.prompt(text, prepared ? { images: prepared } : undefined);
	}

	async compact(instructions: string | undefined): Promise<void> {
		await this.#session.compact(instructions);
	}

	async steer(text: string, images?: ImageContent[], signal?: AbortSignal): Promise<"queued" | "handled"> {
		signal?.throwIfAborted();
		const prepared = await prepareImagesForPi(images, this.#session.settingsManager.getImageAutoResize());
		signal?.throwIfAborted();
		return this.#session.steer(text, prepared);
	}

	clearQueue(): void {
		this.#session.clearQueue();
	}

	async abort(): Promise<void> {
		await this.#session.abort();
	}

	/**
	 * Applies a per-message model selection.
	 *
	 * The reasoning effort rides in `config` under the key the model's own
	 * `configSchema` advertises, so a client that rendered that schema sends
	 * back exactly what it was offered.
	 */
	async selectModel(selection: ModelSelection): Promise<void> {
		const available = await this.#session.modelRuntime.getAvailable();
		const current = this.#session.model;
		const model = findModelBySelectionId(available, selection.id);
		if (!model) {
			// A stale pick from a client whose model list predates a credential
			// change. Running on the current model beats failing the turn.
			return;
		}
		if (!current || current.id !== model.id || current.provider !== model.provider) {
			await this.#session.setModel(model as never);
		}

		const level = selection.config?.[THINKING_CONFIG_KEY];
		if (typeof level === "string" && this.#session.getAvailableThinkingLevels().includes(level as never)) {
			this.#session.setThinkingLevel(level as never);
		}
	}

	/**
	 * Moves the leaf back to `entryId`, dropping everything after it. A user
	 * or custom message goes too, as when it is picked in pi's `/tree`.
	 *
	 * pi's sessions are append-only trees: nothing is deleted, the leaf simply
	 * moves and later appends form a new branch. `buildSessionContext` follows
	 * leaf→root, so the abandoned path stops being context — which is exactly
	 * what the protocol means by truncation. `navigateTree` also resyncs the
	 * agent's in-memory messages, so no reload is needed.
	 */
	async truncate(entryId: string): Promise<boolean> {
		const result = await this.#session.navigateTree(entryId);
		return !result.cancelled;
	}

	/** What a new message would run on right now. */
	currentSelection(): ModelSelection | undefined {
		const model = this.#session.model;
		if (!model) {
			return undefined;
		}
		return { id: modelSelectionId(model), config: { [THINKING_CONFIG_KEY]: this.#session.thinkingLevel } };
	}

	onSelectionChanged(listener: () => void): () => void {
		this.#selectionListeners.add(listener);
		return () => this.#selectionListeners.delete(listener);
	}

	#reportSelection(): void {
		for (const listener of this.#selectionListeners) listener();
	}

	resources(): PiResources {
		const loader = this.#session.resourceLoader;
		return { skills: loader.getSkills().skills, prompts: loader.getPrompts().prompts };
	}

	extensionCommands(): ExtensionCommand[] {
		return this.#session.extensionRunner.getRegisteredCommands().map((command) => ({
			name: command.invocationName,
			...(command.description ? { description: command.description } : {}),
			// pi's built-in extensions have no file; their path reads like `builtin:mcp`.
			...(isAbsolute(command.sourceInfo.path) ? { path: command.sourceInfo.path } : {}),
		}));
	}

	/**
	 * pi's own teardown, in the order `AgentSessionRuntime.dispose()` runs it.
	 * That runtime replaces one session at a time; this host serves many at
	 * once, so it does not use one.
	 */
	async dispose(): Promise<void> {
		await this.#session.abort();
		await this.#session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		this.#session.dispose();
		await this.#session.modelRuntime.settleCredentialWrites();
	}
}

/**
 * The host's own extension, which passes on each switch of model or reasoning
 * effort. pi tells its extensions of every one, whoever makes it, but tells
 * its session's listeners only of a change in reasoning effort.
 *
 * The backend drives pi through its session, whose events cover the rest. An
 * extension is for taking part in pi's agent loop, such as offering tools, or
 * for hearing what only extensions hear, as here. Were pi's session to report
 * a switch of model too, this would give way to it.
 */
function selectionReporter(report: () => void): ExtensionFactory {
	return (pi) => {
		pi.on("model_select", report);
		pi.on("thinking_level_select", report);
	};
}

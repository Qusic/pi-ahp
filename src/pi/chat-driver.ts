/**
 * Drives one chat channel against a pi agent session.
 *
 * The host owns the turn: a client's `chat/turnStarted` is reduced into
 * authoritative state first, then handed to the backend. Everything the agent
 * emits comes back through {@link TurnMapper} and is dispatched as
 * host-originated actions, so every subscribed client sees the same stream in
 * the same order.
 *
 * Queued messages deliberately never reach pi. The protocol's own state *is*
 * the queue — `ChatState.queuedMessages`, with ids the client chose — and the
 * host starts the messages one at a time, each by dispatching a
 * `chat/turnStarted` carrying `queuedMessageId`, which the reducer applies
 * atomically (create the turn, drop the queue entry). Pushing the queue down to
 * pi as well would duplicate the state and, because pi consumes follow-ups
 * *inside* the same agent run, would silently merge two user messages into one
 * turn.
 *
 * Steering is the one kind pi does see, because only pi can inject it into the
 * run in flight. pi owns that delivery and this host mirrors it: each message
 * pi injects becomes its own turn for the matching entry, and whatever pi still
 * holds when the run ends comes back as pending input.
 *
 * @see https://microsoft.github.io/agent-host-protocol/specification/chat-channel
 */

import { isDeepStrictEqual } from "node:util";
import type { ImageContent } from "@earendil-works/pi-ai";
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import {
	ActionType,
	type ChatState,
	type Message,
	MessageKind,
	type ModelSelection,
	type PendingMessage,
	PendingMessageKind,
	type StateAction,
	type URI,
} from "@microsoft/agent-host-protocol";
import type { AhpHost } from "../core/host.ts";
import { type CompactCommand, parseCompact } from "./compact-command.ts";
import type { PiResources } from "./customizations.ts";
import { TurnMapper } from "./event-mapper.ts";
import { messageInputForPi } from "./message-input.ts";
import type { TurnResult } from "./pi-output.ts";
import { ShellTerminals } from "./shell-terminals.ts";
import type { ExtensionCommand } from "./slash-commands.ts";

/**
 * The slice of a pi agent session this host needs.
 *
 * Narrow on purpose: the in-process `AgentSession` adapter and a possible
 * subprocess driver can satisfy it without the mapper or driver changing.
 */
export interface PiBackend {
	subscribe(listener: (event: AgentSessionEvent) => void): () => void;
	/** Starts what runs beside the agent, such as pi's extensions, once the driver listens. */
	start?(): Promise<void>;
	/** Resolves after the whole run (including retries); the signal protects preflight after cancellation. */
	prompt(text: string, images?: ImageContent[], signal?: AbortSignal): Promise<void>;
	/** Compacts the conversation as pi's `/compact` does, following the user's instructions for the summary. */
	compact?(instructions: string | undefined): Promise<void>;
	/**
	 * Gives pi a steering message for the run in flight, failing once the signal
	 * has ended. Resolves `"handled"` when an extension took the message instead
	 * of pi queueing it.
	 */
	steer(text: string, images?: ImageContent[], signal?: AbortSignal): Promise<"queued" | "handled">;
	/** Drops the input pi has queued but not delivered yet. */
	clearQueue?(): void;
	/** Stops work that has already entered the backend. */
	abort(): Promise<void>;
	/** Stops the agent and what runs beside it. */
	dispose?(): Promise<void>;
	/**
	 * Applies a per-message model choice before the turn runs.
	 *
	 * The protocol carries model selection on the message
	 * ({@link Message.model}), not in session config, so a client may switch
	 * model or reasoning effort on any turn.
	 */
	selectModel?(selection: ModelSelection): Promise<void>;
	/** The model and reasoning effort a new message would use by default. */
	currentSelection?(): ModelSelection | undefined;
	/** Calls `listener` on each switch of model or reasoning effort, whoever makes it. */
	onSelectionChanged?(listener: () => void): () => void;
	/** The skills and prompt templates the agent loaded, its extensions' included once started. */
	resources?(): PiResources;
	/** The commands pi's extensions registered, once started. */
	extensionCommands?(): ExtensionCommand[];
	/**
	 * Moves the conversation back to an earlier point.
	 *
	 * Returns `false` when the agent declined, as when an extension cancels the
	 * navigation. The caller must refuse the AHP action rather than publish a
	 * different history.
	 */
	truncate?(entryId: string): Promise<boolean>;
}

/** What {@link ChatDriver.handleClientAction} acts on. */
const DRIVEN_ACTIONS: ReadonlySet<ActionType> = new Set([
	ActionType.ChatTurnStarted,
	ActionType.ChatTurnCancelled,
	ActionType.ChatPendingMessageSet,
]);

export interface ChatDriverOptions {
	readonly host: AhpHost;
	readonly sessionId: string;
	readonly chatChannel: URI;
	readonly backend: PiBackend;
	readonly workingDirectory?: string;
	/** Reports a name already recorded by pi, even when no turn is active. */
	readonly onSessionNameChanged?: (name: string | undefined) => void;
	/** Called with a turn id once that turn has finished, to anchor truncation. */
	readonly recordTurnAnchor?: (turnId: string) => void;
	readonly log?: (message: string) => void;
}

interface PromptResult {
	readonly error?: string;
}

interface ActiveRun {
	readonly mapper: TurnMapper;
	/** Set when the turn's message is a `/compact`, which runs instead of a prompt. */
	readonly compact: CompactCommand | undefined;
	/** Ends with the run, stopping preflight and steering still on their way to pi. */
	readonly abort: AbortController;
	/** A prompt settled while quiescing: the turn takes it only if the abort fails. */
	result?: PromptResult;
}

export class ChatDriver {
	readonly #host: AhpHost;
	readonly #sessionId: string;
	readonly #chatChannel: URI;
	readonly #shellTerminals: ShellTerminals;
	readonly #backend: PiBackend;
	/** Used to render tool paths relative to the workspace in activity strings. */
	readonly #workingDirectory: string | undefined;
	readonly #recordTurnAnchor: ((turnId: string) => void) | undefined;
	readonly #log: ((message: string) => void) | undefined;
	readonly #unsubscribe: () => void;

	#run: ActiveRun | undefined;
	/** Preflight/run work belonging to the current run, if it has not settled. */
	#turnOperation: Promise<void> | undefined;
	/** A client cancellation must settle before another turn starts on the backend. */
	#cancellation: Promise<void> | undefined;
	/** Prevents an older chained cancellation from releasing a newer one's barrier. */
	#cancellationGeneration = 0;
	/** Turn ids whose user `message_end` pi emitted and will persist. */
	readonly #persistedInputTurns = new Set<string>();
	/** Backend mutations already accepted by this driver but not yet settled. */
	readonly #inFlight = new Set<Promise<unknown>>();
	/** Stops new mutations while the session is being removed. */
	#quiesced = false;
	/** Holds preflight until the abort succeeds, or fails and resumes it. */
	#quiescence: { readonly wait: Promise<void>; readonly release: () => void } | undefined;
	/** Steering ids handed to pi this run and still in its queue, in pi's delivery order. */
	#handedOff: string[] = [];
	/** Steering ids pi took from its queue to inject next, oldest first. */
	#taken: string[] = [];
	/** Last steering-queue length pi reported, to detect a delivery. */
	#steeringQueueLength = 0;
	/** Set while a message's selection is applied, which pi reports step by step. */
	#applyingSelection = false;

	constructor(options: ChatDriverOptions) {
		this.#host = options.host;
		this.#sessionId = options.sessionId;
		this.#chatChannel = options.chatChannel;
		this.#shellTerminals = new ShellTerminals(options.host, options.sessionId, options.chatChannel);
		this.#backend = options.backend;
		this.#workingDirectory = options.workingDirectory;
		this.#recordTurnAnchor = options.recordTurnAnchor;
		this.#log = options.log;
		const stopEvents = options.backend.subscribe((event) => {
			if (event.type === "session_info_changed") {
				options.onSessionNameChanged?.(event.name);
				return;
			}
			this.#onAgentEvent(event);
		});
		const stopSelection = options.backend.onSelectionChanged?.(() => {
			if (!this.#applyingSelection) this.publishSelection();
		});
		this.#unsubscribe = () => {
			stopEvents();
			stopSelection?.();
		};
	}

	get chatChannel(): URI {
		return this.#chatChannel;
	}

	/**
	 * Starts the backend; the constructor already subscribed, so nothing it
	 * emits is missed. A backend that fails to start is closed again.
	 */
	async start(): Promise<void> {
		try {
			await this.#backend.start?.();
		} catch (error) {
			await this.dispose();
			throw error;
		}
	}

	/** Whether a turn is currently mapping agent output. */
	get busy(): boolean {
		return this.#run !== undefined;
	}

	get #chat(): ChatState | undefined {
		return this.#host.store.get(this.#chatChannel) as ChatState | undefined;
	}

	/** Whether pi already has this steering message, which can therefore no longer change. */
	holdsSteering(id: string): boolean {
		return this.#handedOff.includes(id) || this.#taken.includes(id);
	}

	/** Stops new work, aborts the active run, and waits for accepted mutations to settle. */
	async quiesce(): Promise<void> {
		this.#quiesced = true;
		const gate = Promise.withResolvers<void>();
		this.#quiescence = { wait: gate.promise, release: gate.resolve };
		const run = this.#run;
		try {
			await this.#backend.abort();
			// Abort preflight only after backend abort succeeds, so a failed
			// quiescence can still resume the turn it tried to stop.
			run?.abort.abort();
			this.#releaseQuiescence();
			await this.#drainInFlight();
			this.#finishTurn({ outcome: "cancelled" });
		} catch (error) {
			this.#resume();
			throw error;
		}
	}

	/** Reopens the driver after quiescing it failed. */
	#resume(): void {
		this.#quiesced = false;
		this.#releaseQuiescence();
		const run = this.#run;
		if (run?.result) this.#settlePrompt(run, run.result);
		else this.#startNextPendingMessage();
	}

	#releaseQuiescence(): void {
		this.#quiescence?.release();
		this.#quiescence = undefined;
	}

	/** Unsubscribes and closes the backend. Best-effort: a failure to close is logged, not thrown. */
	async dispose(): Promise<void> {
		this.#unsubscribe();
		this.#shellTerminals.close();
		try {
			await this.#backend.dispose?.();
		} catch (error) {
			this.#log?.(`backend disposal failed: ${String(error)}`);
		}
	}

	/** Asks the agent to move its conversation back to `entryId`. */
	truncate(entryId: string): Promise<boolean> {
		return this.#track(this.#backend.truncate?.(entryId) ?? Promise.resolve(false));
	}

	// ── Client actions ──────────────────────────────────────────────────────

	/** Whether a driver acts on this client action; it ignores any other. */
	static actsOn(action: StateAction): boolean {
		return DRIVEN_ACTIONS.has(action.type);
	}

	/** Reacts to a client action already applied to state; see {@link ChatDriver.actsOn}. */
	handleClientAction(channel: URI, action: StateAction): void {
		if (channel !== this.#chatChannel) {
			return;
		}
		switch (action.type) {
			case ActionType.ChatTurnStarted:
				this.#startTurn(action.turnId, action.message);
				return;
			case ActionType.ChatTurnCancelled:
				this.#cancelTurn(action.turnId);
				return;
			case ActionType.ChatPendingMessageSet:
				// Steering goes to the model run pi is working on, once. Anything else
				// waits in protocol state and starts at once if the chat is idle,
				// including steering while a cancellation settles or a compaction runs,
				// and a /compact, which runs on its own.
				if (
					action.kind === PendingMessageKind.Steering &&
					this.#run &&
					!this.#run.compact &&
					!this.#cancellation &&
					!parseCompact(action.message.text)
				) {
					if (!this.holdsSteering(action.id)) this.#handOff(this.#run, action.id, action.message);
				} else {
					this.#startNextPendingMessage();
				}
				return;
		}
	}

	// ── Turn lifecycle ──────────────────────────────────────────────────────

	#handOff(run: ActiveRun, id: string, message: Message): void {
		this.#handedOff.push(id);
		const input = messageInputForPi(message);
		const delivery = this.#backend.steer(input.text, input.images, run.abort.signal).then(
			(disposition) => {
				if (disposition === "handled" && this.#release(id)) {
					this.#host.dispatchServerAction(this.#chatChannel, {
						type: ActionType.ChatPendingMessageRemoved,
						kind: PendingMessageKind.Steering,
						id,
					});
				}
			},
			(error: unknown) => {
				// pi refuses some input as steering, such as extension commands, but
				// takes it as a prompt: it stays pending and runs after this turn.
				if (this.#release(id)) this.#log?.(`pi would not take steering, so it waits: ${String(error)}`);
			},
		);
		void this.#track(delivery);
	}

	/** Stops tracking a handed-off id; `false` once the run has already ended. */
	#release(id: string): boolean {
		const index = this.#handedOff.indexOf(id);
		if (index < 0) return false;
		this.#handedOff.splice(index, 1);
		return true;
	}

	#beginRun(turnId: string, message: Message): ActiveRun {
		this.#persistedInputTurns.clear();
		const run: ActiveRun = {
			mapper: new TurnMapper(turnId, Date.now(), {
				sessionId: this.#sessionId,
				...(this.#workingDirectory ? { workingDirectory: this.#workingDirectory } : {}),
				takeSteering: () => this.#takeInjectedSteering(),
			}),
			compact: parseCompact(message.text),
			abort: new AbortController(),
		};
		this.#run = run;
		return run;
	}

	#startTurn(turnId: string, message: Message): void {
		this.#runPrompt(this.#beginRun(turnId, message), message, "prompt");
	}

	#runPrompt(run: ActiveRun, message: Message, label: "prompt" | "queued prompt"): void {
		const operation = (async () => {
			try {
				const cancellation = this.#cancellation;
				if (cancellation) await cancellation;
				if (this.#quiescence) await this.#quiescence.wait;
				if (this.#run !== run || this.#quiesced || run.abort.signal.aborted) return;
				// The client's choice has to land before the prompt, or the turn runs on
				// whatever the previous one used. Selection may itself append to the
				// session, so quiescence waits for this whole operation rather than only
				// guarding the eventual prompt call.
				if (message.model && this.#backend.selectModel) {
					this.#applyingSelection = true;
					try {
						await this.#backend.selectModel(message.model);
					} catch (error) {
						this.#log?.(`selectModel failed: ${String(error)}`);
					} finally {
						this.#applyingSelection = false;
					}
					// Clients start the next message from the draft, so it follows this choice.
					this.publishSelection();
				}
				if (this.#quiescence) await this.#quiescence.wait;
				if (this.#run !== run || this.#quiesced || run.abort.signal.aborted) return;
				const input = messageInputForPi(message);
				if (run.compact) {
					if (!this.#backend.compact) throw new Error("This backend does not support manual compaction");
					if (input.text !== message.text || input.images?.length)
						throw new Error("/compact only accepts text instructions");
					await this.#backend.compact(run.compact.instructions);
					// The compaction entry is now the leaf, so this turn can be truncated to.
					this.#recordTurnAnchor?.(run.mapper.turnId);
				} else {
					// Pi can emit agent_settled before prompt() rejects; the Promise decides the final action.
					await this.#backend.prompt(input.text, input.images, run.abort.signal);
				}
			} catch (error) {
				if (this.#run !== run) return;
				this.#log?.(`${label} failed: ${String(error)}`);
				this.#settlePrompt(run, { error: error instanceof Error ? error.message : String(error) });
				return;
			}
			this.#settlePrompt(run, {});
		})();
		const tracked = this.#track(operation);
		this.#turnOperation = tracked;
		const forget = (): void => {
			if (this.#turnOperation === tracked) this.#turnOperation = undefined;
		};
		void tracked.then(forget, forget);
	}

	#settlePrompt(run: ActiveRun, result: PromptResult): void {
		if (this.#run !== run) return;
		if (this.#quiesced) {
			run.result = result;
			return;
		}
		this.#finishTurn(result.error === undefined ? undefined : { outcome: "error", message: result.error });
	}

	#onAgentEvent(event: AgentSessionEvent): void {
		if (event.type === "queue_update") {
			this.#onSteeringQueue(event.steering);
			return;
		}

		const mapper = this.#run?.mapper;
		if (!mapper) {
			// Events outside a turn (a stray settle after cancellation, or
			// activity pi started on its own) have no turn to attach to.
			return;
		}

		// A command's terminal exits before its call completes, so a client sees
		// a finished command rather than one that carries on in the background.
		this.#shellTerminals.handle(event);
		for (const action of mapper.handle(event)) {
			this.#host.dispatchServerAction(this.#chatChannel, action);
			// A steering message splits one Pi run into multiple AHP turns. Its
			// predecessor's entry is still the leaf before Pi stores the new user.
			if (
				action.type === ActionType.ChatTurnComplete ||
				action.type === ActionType.ChatTurnCancelled ||
				action.type === ActionType.ChatError
			) {
				this.#recordAnchorIfPersisted(action.turnId);
				this.#persistedInputTurns.delete(action.turnId);
			}
		}
		if (event.type === "message_end" && (event as { message?: { role?: string } }).message?.role === "user") {
			// AgentSession appends this message immediately after notifying its
			// listeners, before another client action can be handled.
			this.#persistedInputTurns.add(mapper.turnId);
		}
	}

	/**
	 * Notes which handed-off messages pi took to inject.
	 *
	 * pi takes a message off its queue right before the `message_start` that
	 * injects it, so the queue shrinking says how many of ours come next.
	 */
	#onSteeringQueue(steering: readonly string[]): void {
		const taken = this.#steeringQueueLength - steering.length;
		this.#steeringQueueLength = steering.length;
		if (taken > 0) this.#taken.push(...this.#handedOff.splice(0, taken));
	}

	/** The pending entry for the message pi is injecting, when it is steering this host handed over. */
	#takeInjectedSteering(): PendingMessage | undefined {
		const id = this.#taken.shift();
		return id === undefined ? undefined : this.#chat?.queuedMessages?.find((message) => message.id === id);
	}

	/**
	 * Takes back the steering pi has not injected when a run ends. The entries
	 * stay pending as steering; VS Code takes one that turns into queued input
	 * as withdrawn.
	 */
	#takeBackSteering(): void {
		if (this.#handedOff.length === 0 && this.#taken.length === 0) return;
		this.#handedOff = [];
		this.#taken = [];
		this.#steeringQueueLength = 0;
		this.#backend.clearQueue?.();
	}

	#finishTurn(result?: TurnResult): void {
		const run = this.#run;
		if (!run) return;
		this.#shellTerminals.close();
		const actions = run.mapper.finish(result);
		for (const action of actions) {
			this.#host.dispatchServerAction(this.#chatChannel, action);
		}
		this.#recordAnchorIfPersisted(run.mapper.turnId);
		this.#persistedInputTurns.clear();
		this.#run = undefined;
		run.abort.abort();
		this.#takeBackSteering();
		// Like pi itself, only a run that completed moves on to the next input.
		if (actions.some((action) => action.type === ActionType.ChatTurnComplete)) this.#startNextPendingMessage();
	}

	/**
	 * Starts the next pending message as a turn: steering first, as it missed the
	 * run it was meant for, then the queue.
	 *
	 * The `queuedMessageId` is what makes this atomic: the reducer creates the
	 * active turn and removes that entry from `queuedMessages` in one step, so
	 * no client can observe a state where the message is both queued and
	 * running.
	 */
	#startNextPendingMessage(): void {
		if (this.#quiesced || this.#cancellation || this.#run) {
			return;
		}
		const pending = this.#chat?.queuedMessages ?? [];
		const next =
			pending.find((message) => message.kind === PendingMessageKind.Steering) ??
			pending.find((message) => (message.kind ?? PendingMessageKind.Queued) === PendingMessageKind.Queued);
		if (!next) return;

		const turnId = `turn-${next.id}`;
		const run = this.#beginRun(turnId, next.message);
		this.#host.dispatchServerAction(this.#chatChannel, {
			type: ActionType.ChatTurnStarted,
			turnId,
			startedAt: new Date().toISOString(),
			message: next.message,
			queuedMessageId: next.id,
		});

		this.#runPrompt(run, next.message, "queued prompt");
	}

	#cancelTurn(turnId: string): void {
		const run = this.#run;
		if (run && run.mapper.turnId !== turnId) return;
		const turnOperation = this.#turnOperation;
		const inputPersisted = this.#persistedInputTurns.has(turnId);
		this.#persistedInputTurns.clear();

		run?.abort.abort();
		this.#run = undefined;
		this.#takeBackSteering();

		if (this.#chat?.activity !== undefined) {
			this.#host.dispatchServerAction(this.#chatChannel, { type: ActionType.ChatActivityChanged });
		}

		const generation = ++this.#cancellationGeneration;
		const cancellation = this.#settleCancellation(this.#cancellation, turnOperation).finally(() => {
			if (inputPersisted) {
				this.#recordTurnAnchor?.(turnId);
			}
			if (generation === this.#cancellationGeneration) {
				this.#cancellation = undefined;
			}
		});
		this.#cancellation = cancellation;
		void this.#track(cancellation);
	}

	async #settleCancellation(
		previous: Promise<void> | undefined,
		turnOperation: Promise<void> | undefined,
	): Promise<void> {
		await previous;
		await Promise.all([
			this.#backend.abort().catch((error: unknown) => {
				this.#log?.(`abort failed: ${String(error)}`);
			}),
			turnOperation?.catch((error: unknown) => {
				this.#log?.(`cancelled turn cleanup failed: ${String(error)}`);
			}),
		]);
	}

	#recordAnchorIfPersisted(turnId: string): void {
		if (this.#persistedInputTurns.has(turnId)) {
			this.#recordTurnAnchor?.(turnId);
		}
	}

	#track<T>(operation: Promise<T>): Promise<T> {
		let tracked: Promise<T>;
		tracked = operation.finally(() => {
			this.#inFlight.delete(tracked);
		});
		this.#inFlight.add(tracked);
		return tracked;
	}

	async #drainInFlight(): Promise<void> {
		while (this.#inFlight.size > 0) {
			await Promise.allSettled([...this.#inFlight]);
		}
	}

	/** The commands pi's extensions registered, or none before the agent starts. */
	extensionCommands(): ExtensionCommand[] {
		return this.#backend.extensionCommands?.() ?? [];
	}

	/**
	 * Puts the model a new message would use into the chat's draft.
	 *
	 * There is no protocol field for "the default model", but clients initialise
	 * their input from {@link ChatState.draft}, so its selection is how a host
	 * says which model and reasoning effort are in effect. Only the selection is
	 * the host's; the rest of the draft is left as it is.
	 *
	 * It runs when pi starts, once a message's selection is applied, and whenever
	 * pi switches on its own, as an extension can. In between, a client may keep
	 * its pick for the next message there.
	 */
	publishSelection(): void {
		const selection = this.#backend.currentSelection?.();
		if (!selection) {
			return;
		}
		const draft = this.#chat?.draft;
		if (isDeepStrictEqual(draft?.model, selection)) {
			return;
		}
		this.#host.dispatchServerAction(this.#chatChannel, {
			type: ActionType.ChatDraftChanged,
			draft: { text: "", origin: { kind: MessageKind.User }, ...draft, model: selection },
		});
	}
}

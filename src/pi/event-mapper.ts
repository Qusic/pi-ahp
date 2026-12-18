/**
 * Translates pi's agent event stream into chat-channel actions.
 *
 * This load-bearing mapper needs no socket or model: feed it recorded
 * `AgentSessionEvent[]` and call `finish()` when the owning prompt settles.
 * It produces the `StateAction[]` a client would have seen.
 *
 * Three structural mismatches it has to bridge:
 *
 * 1. **Turn granularity.** pi nests three levels — an agent *run*
 *    (`agent_start`…`agent_end`), a pi *turn* (one assistant message), and
 *    content blocks. AHP has two — a turn (one user message through to
 *    completion) and its `responseParts`. Ordinarily one AHP turn spans from
 *    `prompt()` until its Promise settles, with several agent runs (auto-retry,
 *    post-compaction retry) and assistant messages; steering can split it into
 *    several AHP turns. Closing on `agent_end` would be premature: later
 *    actions would be silently dropped by the reducer.
 *
 * 2. **Part identity.** pi's `contentIndex` restarts at 0 for every assistant
 *    message and the stream carries no message id, so `contentIndex` alone
 *    collides across messages within a turn. Parts are keyed by
 *    `<turnId>:<message ordinal>:<contentIndex>` instead.
 *
 * 3. **Part creation.** `chat/delta` *appends* to a part that must already
 *    exist; targeting an unknown `partId` is a silent no-op. Parts are therefore
 *    created lazily, on the first content that lands in them.
 *
 * @see https://microsoft.github.io/agent-host-protocol/specification/chat-channel
 */

import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import {
	ActionType,
	type PendingMessage,
	ResponsePartKind,
	type StateAction,
	ToolCallConfirmationReason,
	type ToolCallContributor,
} from "@microsoft/agent-host-protocol";
import {
	COMPACTING_ACTIVITY,
	describeToolCall,
	RESPONDING_ACTIVITY,
	THINKING_ACTIVITY,
	toolCallDescription,
} from "./activity.ts";
import {
	agentRunFailure,
	compactionNotification,
	type PiUsage,
	reasoningSeparator,
	type TurnResult,
	toolCallResult,
	toolResultContent,
	turnResultOf,
	usageOf,
} from "./pi-output.ts";
import { userMessageFromPiContent } from "./user-message.ts";

/** Reasoning under way, which AHP times from its first text until an answer or tool call begins. */
interface ReasoningRun {
	readonly partId: string;
	readonly startedAt: number;
	text: string;
}

/** Minimal shape of pi's streaming deltas; pi types these per provider. */
interface AssistantDelta {
	readonly type: string;
	readonly contentIndex?: number;
	readonly delta?: string;
	/** Final text of a block, carried on `text_end` / `thinking_end`. */
	readonly content?: string;
	readonly toolCall?: { id?: string; name?: string; arguments?: unknown };
	readonly partial?: { content?: unknown[] };
	readonly error?: { errorMessage?: string; stopReason?: string };
}

interface PiMessageEnd {
	readonly message?: {
		readonly role?: string;
		readonly usage?: PiUsage;
		readonly provider?: string;
		readonly model?: string;
		readonly stopReason?: string;
		readonly errorMessage?: string;
	};
}

export interface TurnMapperOptions {
	/** Renders tool paths relative to it, so activity reads as `Reading src/x.ts`. */
	readonly workingDirectory?: string;
	/** The pending entry an injected user message delivers, if any; its turn then starts from that entry. */
	readonly takeSteering?: () => PendingMessage | undefined;
	/** The client that runs a tool, when an active client provides it, and the tool's own name. */
	readonly clientCall?: (
		toolName: string,
	) =>
		| { readonly contributor: ToolCallContributor; readonly toolName: string; readonly displayName: string }
		| undefined;
	/** Whether the owning client already reported a call's result. */
	readonly completedByClient?: (toolCallId: string) => boolean;
}

/** One assistant message as it streams. Its content indices start again at 0. */
interface MessageInFlight {
	/** Part ids of its text and reasoning blocks, keyed by contentIndex. */
	readonly parts: Map<number, string>;
	/** contentIndex → toolCallId, for correlating streaming deltas. */
	readonly toolCalls: Map<number, string>;
	/** Its streaming error, not an earlier attempt's. */
	errorMessage: string | undefined;
}

/** One AHP turn: the prompt's own, or one an injected message starts. */
interface TurnInFlight {
	readonly id: string;
	readonly startedAt: number;
	/** Which assistant message we are on, 0-based, across the whole turn. */
	messageOrdinal: number;
	message: MessageInFlight;
	/** Reasoning still running; it can span blocks and messages. */
	reasoning: ReasoningRun | undefined;
	/** Tool calls that reached `ready` and have not completed, against how each should be described once it ends. */
	readonly liveToolCalls: Map<string, string>;
	/** Calls an active client runs: the client reports their progress and result, not pi. */
	readonly clientToolCalls: Set<string>;
	readonly awaitingExecution: Map<string, Extract<StateAction, { type: ActionType.ChatToolCallReady }>>;
	/** Provisional, overridden if the owning prompt rejects or is cancelled. */
	result: TurnResult;
}

function messageInFlight(): MessageInFlight {
	return { parts: new Map(), toolCalls: new Map(), errorMessage: undefined };
}

function turnInFlight(id: string, startedAt: number): TurnInFlight {
	return {
		id,
		startedAt,
		messageOrdinal: -1,
		message: messageInFlight(),
		reasoning: undefined,
		liveToolCalls: new Map(),
		clientToolCalls: new Set(),
		awaitingExecution: new Map(),
		result: { outcome: "complete" },
	};
}

/**
 * Maps one `prompt()` into AHP turns: usually one, more when pi injects
 * steering.
 *
 * A mapper is created when the prompt starts and discarded once it settles;
 * all per-prompt identity, such as the turn and message in flight, lives here
 * rather than on the host.
 */
export class TurnMapper {
	/** Id of the turn this mapper was created for, used to derive successors. */
	readonly #rootTurnId: string;
	#injectedCount = 0;
	/** The turn being mapped. A message injected mid-run starts another. */
	#turn: TurnInFlight;
	/** Nothing has streamed yet, so a user message is the run's own prompt. */
	#awaitingPrompt = true;
	#finished = false;

	readonly #options: TurnMapperOptions;
	/** Last activity emitted, so unchanged descriptions are not re-sent. */
	#activity: string | undefined;

	constructor(turnId: string, startedAt: number = Date.now(), options: TurnMapperOptions = {}) {
		this.#rootTurnId = turnId;
		this.#turn = turnInFlight(turnId, startedAt);
		this.#options = options;
	}

	get turnId(): string {
		return this.#turn.id;
	}

	/** Translates one pi event into zero or more chat actions. */
	handle(event: AgentSessionEvent): StateAction[] {
		if (this.#finished) {
			return [];
		}
		switch (event.type) {
			case "message_start":
				return this.#onMessageStart(event as { message?: { role?: string } });
			case "message_update":
				return this.#onDelta((event as { assistantMessageEvent: AssistantDelta }).assistantMessageEvent);
			case "message_end":
				return this.#onMessageEnd(event as PiMessageEnd);
			case "tool_execution_start":
				return [
					// A codemode script's call to a client tool never streams as part of
					// a message, so it enters the turn here.
					...this.#onNestedToolStart(
						event as { toolCallId: string; toolName: string; args?: unknown; parentToolCallId?: string },
					),
					// The tool is about to run: say which one, and with what.
					...this.#setActivity(
						describeToolCall(
							(event as { toolName: string }).toolName,
							(event as { args?: unknown }).args,
							this.#options.workingDirectory,
						),
					),
				];
			case "tool_execution_update":
				return this.#onToolUpdate(event as { toolCallId: string; partialResult?: unknown });
			case "tool_execution_end":
				return [
					...this.#onToolEnd(event as { toolCallId: string; result?: unknown; isError?: boolean }),
					// Back to the model. Kept out of `#onToolEnd`, which bails
					// early for a call it never saw start — activity is display
					// state and should not depend on that bookkeeping.
					...this.#setActivity(THINKING_ACTIVITY),
				];
			case "agent_start":
				// A run beginning, or resuming after a retry.
				return this.#setActivity(THINKING_ACTIVITY);
			case "compaction_start":
				return this.#setActivity(COMPACTING_ACTIVITY);
			case "compaction_end": {
				const cleared = this.#setActivity(undefined);
				if (event.result === undefined || event.aborted) return cleared;
				return [...cleared, { type: ActionType.ChatResponsePart, turnId: this.turnId, part: compactionNotification() }];
			}
			default:
				// Pi can still fail after agent_settled; the driver closes the turn
				// only when prompt() resolves or rejects. Other run boundaries and
				// retry notifications do not end an AHP turn either.
				return [];
		}
	}

	// ── Assistant messages ──────────────────────────────────────────────────

	#onMessageStart(event: { message?: { role?: string; content?: unknown } }): StateAction[] {
		if (event.message?.role === "user") {
			return this.#onInjectedMessage(event.message);
		}
		if (event.message?.role !== "assistant") {
			return [];
		}
		this.#awaitingPrompt = false;
		this.#turn.messageOrdinal += 1;
		this.#turn.message = messageInFlight();
		return [];
	}

	/**
	 * Emits an activity change, skipping no-ops.
	 *
	 * A turn fires many events that map to the same description — every delta
	 * of one response is still "Responding" — and re-sending it would burn a
	 * `serverSeq` per token.
	 */
	#setActivity(activity: string | undefined): StateAction[] {
		if (this.#activity === activity) {
			return [];
		}
		this.#activity = activity;
		return [{ type: ActionType.ChatActivityChanged, ...(activity ? { activity } : {}) }];
	}

	#onMessageEnd(event: PiMessageEnd): StateAction[] {
		if (event.message?.role !== "assistant") {
			return [];
		}

		// An error without a message of its own takes the one this attempt
		// streamed; without a final stopReason, the stream's result stands.
		const result = turnResultOf({
			...event.message,
			errorMessage: event.message.errorMessage ?? this.#turn.message.errorMessage,
		});
		if (result) this.#turn.result = result;

		const usage = usageOf(event.message);
		return usage ? [{ type: ActionType.ChatUsage, turnId: this.turnId, usage }] : [];
	}

	/**
	 * Handles a user message pi injects part-way through a run.
	 *
	 * pi delivers a steering message as an ordinary user message inside the
	 * running turn, and **stores it in the session file as an ordinary user
	 * message too** — with nothing to mark it as steering. So when that
	 * conversation is later rebuilt from disk it necessarily becomes its own
	 * turn, because a user message is what starts one.
	 *
	 * The live path therefore has to do the same, or the same conversation
	 * renders one way while it is running and another way after a reload. The
	 * turn in flight is closed and a fresh one opened around the injected
	 * message, which also matches how pi's own TUI shows it.
	 *
	 * The first user message of a run is the prompt itself, which the client
	 * already opened the turn with, so only later ones split. Steering this host
	 * handed to pi starts its turn from the client's own message, which carries
	 * more than pi keeps, and with `queuedMessageId` to retire its pending entry.
	 */
	#onInjectedMessage(message: { content?: unknown }): StateAction[] {
		if (this.#awaitingPrompt) {
			this.#awaitingPrompt = false;
			return [];
		}

		const steering = this.#options.takeSteering?.();
		const completed = this.#endTurn();

		this.#injectedCount += 1;
		this.#turn = turnInFlight(`${this.#rootTurnId}#${this.#injectedCount}`, Date.now());

		return [
			...completed,
			{
				type: ActionType.ChatTurnStarted,
				turnId: this.#turn.id,
				startedAt: new Date(this.#turn.startedAt).toISOString(),
				message: steering?.message ?? userMessageFromPiContent(message.content),
				...(steering ? { queuedMessageId: steering.id } : {}),
			},
		];
	}

	/**
	 * Ends the current AHP turn, and with it any reasoning still running. Its time
	 * goes out first, as AHP requires, unless the turn was cancelled: that
	 * interrupts the run, and AHP leaves those untimed.
	 */
	#endTurn(): StateAction[] {
		const timing = this.#endReasoning();
		return [...(this.#turn.result.outcome === "cancelled" ? [] : timing), this.#terminalAction()];
	}

	#terminalAction(): StateAction {
		const duration = Math.max(0, Date.now() - this.#turn.startedAt);
		switch (this.#turn.result.outcome) {
			case "cancelled":
				return { type: ActionType.ChatTurnCancelled, turnId: this.turnId, duration };
			case "error":
				return {
					type: ActionType.ChatError,
					turnId: this.turnId,
					duration,
					part: agentRunFailure(this.#turn.result.message),
				};
			default:
				return { type: ActionType.ChatTurnComplete, turnId: this.turnId, duration };
		}
	}

	// ── Streaming content ───────────────────────────────────────────────────

	#onDelta(delta: AssistantDelta): StateAction[] {
		switch (delta.type) {
			case "text_delta":
				return this.#appendText(delta, ResponsePartKind.Markdown);
			case "thinking_delta":
				return this.#appendText(delta, ResponsePartKind.Reasoning);
			case "text_end":
				return this.#closeBlock(delta, ResponsePartKind.Markdown);
			case "thinking_end":
				return this.#closeBlock(delta, ResponsePartKind.Reasoning);
			case "toolcall_start":
				return this.#onToolCallStart(delta);
			case "toolcall_delta":
				return this.#onToolCallDelta(delta);
			case "toolcall_end":
				return this.#onToolCallReady(delta);
			case "error":
				// A streaming error is provisional until the assistant message ends;
				// even then Pi may recover before prompt() settles.
				this.#turn.message.errorMessage = delta.error?.errorMessage;
				this.#turn.result =
					delta.error?.stopReason === "aborted"
						? { outcome: "cancelled" }
						: { outcome: "error", message: this.#turn.message.errorMessage };
				return [];
			default:
				// `*_start` / `start` / `done` need no action of their own: parts
				// are created lazily by the first delta.
				return [];
		}
	}

	/**
	 * Handles the end of a text or reasoning block.
	 *
	 * Normally a no-op, because the deltas already built the part. But a
	 * provider that does not stream a block incrementally emits only
	 * `*_end` with the finished `content` — observed with reasoning blocks on
	 * some models. Without this the content would be silently dropped, which is
	 * the same failure mode as targeting an unknown `partId`.
	 */
	#closeBlock(delta: AssistantDelta, kind: ResponsePartKind.Markdown | ResponsePartKind.Reasoning): StateAction[] {
		const contentIndex = delta.contentIndex ?? 0;
		if (this.#turn.message.parts.has(contentIndex)) {
			return [];
		}
		return this.#appendText({ ...delta, delta: delta.content ?? "" }, kind);
	}

	#partId(contentIndex: number): string {
		return `${this.#turn.id}:${this.#turn.messageOrdinal}:${contentIndex}`;
	}

	/**
	 * Appends streamed text to its part.
	 *
	 * A new part's first chunk rides along on `chat/responsePart` rather than
	 * being followed by a separate `chat/delta`, which halves the actions for
	 * short responses without changing the reduced state.
	 */
	#appendText(delta: AssistantDelta, kind: ResponsePartKind.Markdown | ResponsePartKind.Reasoning): StateAction[] {
		const contentIndex = delta.contentIndex ?? 0;
		const text = delta.delta ?? "";
		if (text.length === 0) {
			return [];
		}

		return kind === ResponsePartKind.Markdown
			? [...this.#setActivity(RESPONDING_ACTIVITY), ...this.#appendMarkdown(contentIndex, text)]
			: [...this.#setActivity(THINKING_ACTIVITY), ...this.#appendReasoning(contentIndex, text)];
	}

	#appendMarkdown(contentIndex: number, text: string): StateAction[] {
		const partId = this.#turn.message.parts.get(contentIndex);
		if (partId) {
			return [{ type: ActionType.ChatDelta, turnId: this.turnId, partId, content: text }];
		}
		const id = this.#partId(contentIndex);
		this.#turn.message.parts.set(contentIndex, id);
		return [
			...this.#endReasoning(),
			{
				type: ActionType.ChatResponsePart,
				turnId: this.turnId,
				part: { kind: ResponsePartKind.Markdown, id, content: text },
			},
		];
	}

	/** Continues the reasoning run, even from a new block or message, or starts one. */
	#appendReasoning(contentIndex: number, text: string): StateAction[] {
		const run = this.#turn.reasoning;
		if (!run) {
			const id = this.#partId(contentIndex);
			const startedAt = Date.now();
			this.#turn.message.parts.set(contentIndex, id);
			this.#turn.reasoning = { partId: id, startedAt, text };
			return [
				{
					type: ActionType.ChatResponsePart,
					turnId: this.turnId,
					part: { kind: ResponsePartKind.Reasoning, id, content: text, startedAt: new Date(startedAt).toISOString() },
				},
			];
		}
		let content = text;
		if (!this.#turn.message.parts.has(contentIndex)) {
			this.#turn.message.parts.set(contentIndex, run.partId);
			content = reasoningSeparator(run.text) + text;
		}
		run.text += content;
		return [{ type: ActionType.ChatReasoning, turnId: this.turnId, partId: run.partId, content }];
	}

	/** Ends the reasoning run with how long it took: it lasts until an answer or tool call begins, or the turn ends. */
	#endReasoning(): StateAction[] {
		const run = this.#turn.reasoning;
		if (!run) return [];
		this.#turn.reasoning = undefined;
		const duration = Math.max(0, Date.now() - run.startedAt);
		return [{ type: ActionType.ChatReasoning, turnId: this.turnId, partId: run.partId, content: "", duration }];
	}

	// ── Tool calls ──────────────────────────────────────────────────────────

	#onToolCallStart(delta: AssistantDelta): StateAction[] {
		const contentIndex = delta.contentIndex ?? 0;
		const block = delta.partial?.content?.[contentIndex] as { id?: string; name?: string } | undefined;
		const toolCallId = block?.id;
		if (!toolCallId) {
			// Without an id there is nothing to correlate later; wait for the
			// next delta, which carries the resolved block.
			return [];
		}
		this.#turn.message.toolCalls.set(contentIndex, toolCallId);
		const piName = block.name ?? "tool";
		const client = this.#options.clientCall?.(piName);
		if (client) this.#turn.clientToolCalls.add(toolCallId);
		return [
			...this.#endReasoning(),
			{
				type: ActionType.ChatToolCallStart,
				turnId: this.turnId,
				toolCallId,
				toolName: client?.toolName ?? piName,
				displayName: client?.displayName ?? piName,
				...(client ? { contributor: client.contributor } : {}),
			},
		];
	}

	#onToolCallDelta(delta: AssistantDelta): StateAction[] {
		const contentIndex = delta.contentIndex ?? 0;
		let toolCallId = this.#turn.message.toolCalls.get(contentIndex);
		if (!toolCallId) {
			// The id may only have materialised after `toolcall_start`; recover
			// from the partial message rather than dropping the call.
			const started = this.#onToolCallStart(delta);
			toolCallId = this.#turn.message.toolCalls.get(contentIndex);
			if (!toolCallId) {
				return [];
			}
			return [
				...started,
				{
					type: ActionType.ChatToolCallDelta,
					turnId: this.turnId,
					toolCallId,
					content: delta.delta ?? "",
				},
			];
		}
		return [{ type: ActionType.ChatToolCallDelta, turnId: this.turnId, toolCallId, content: delta.delta ?? "" }];
	}

	/**
	 * Parameters are complete.
	 *
	 * `confirmed: 'setting'` sends the call straight to `running`, skipping
	 * `pending-confirmation`. That is a first-class path in the protocol, and it
	 * is the honest one here: pi has no permission system, so there is nothing
	 * for a client to approve. Because the call never enters
	 * `pending-confirmation`, a conforming client renders no approve/deny UI —
	 * cancelling the whole turn stays available and maps to `abort()`.
	 */
	#onToolCallReady(delta: AssistantDelta): StateAction[] {
		const contentIndex = delta.contentIndex ?? 0;
		const toolCallId = delta.toolCall?.id ?? this.#turn.message.toolCalls.get(contentIndex);
		if (!toolCallId) {
			return [];
		}
		this.#turn.message.toolCalls.set(contentIndex, toolCallId);
		const described = toolCallDescription(
			delta.toolCall?.name ?? "tool",
			delta.toolCall?.arguments,
			this.#options.workingDirectory,
		);
		const { invocationMessage, finished } = described;
		// The client running a client tool reads its arguments from `toolInput`, as JSON.
		const toolInput = this.#turn.clientToolCalls.has(toolCallId)
			? JSON.stringify(delta.toolCall?.arguments ?? {})
			: described.toolInput;
		this.#turn.liveToolCalls.set(toolCallId, finished);
		const ready = {
			type: ActionType.ChatToolCallReady,
			turnId: this.turnId,
			toolCallId,
			invocationMessage,
			...(toolInput !== undefined ? { toolInput } : {}),
			confirmed: ToolCallConfirmationReason.Setting,
		} as const;
		// A model can keep streaming other calls before pi validates and runs
		// this one. Sending Ready here would let the client execute too early.
		if (!this.#turn.clientToolCalls.has(toolCallId)) return [ready];
		this.#turn.awaitingExecution.set(toolCallId, ready);
		return [];
	}

	/**
	 * A client tool call a codemode script made through `ctx.executeTool()`. pi
	 * reports it only as tool execution events carrying `parentToolCallId`, and
	 * keeps it out of the transcript. It enters the turn as a client call the
	 * way a streamed one does, and is released to its client on the first
	 * update, once pi runs it. Other nested calls stay inside the script's call.
	 */
	#onNestedToolStart(event: {
		toolCallId: string;
		toolName: string;
		args?: unknown;
		parentToolCallId?: string;
	}): StateAction[] {
		if (!event.parentToolCallId) return [];
		const client = this.#options.clientCall?.(event.toolName);
		if (!client) return [];
		const { toolCallId } = event;
		this.#turn.clientToolCalls.add(toolCallId);
		const { invocationMessage, finished } = toolCallDescription(
			event.toolName,
			event.args,
			this.#options.workingDirectory,
		);
		this.#turn.liveToolCalls.set(toolCallId, finished);
		this.#turn.awaitingExecution.set(toolCallId, {
			type: ActionType.ChatToolCallReady,
			turnId: this.turnId,
			toolCallId,
			invocationMessage,
			toolInput: JSON.stringify(event.args ?? {}),
			confirmed: ToolCallConfirmationReason.Setting,
		});
		return [
			{
				type: ActionType.ChatToolCallStart,
				turnId: this.turnId,
				toolCallId,
				toolName: client.toolName,
				displayName: client.displayName,
				contributor: client.contributor,
			},
		];
	}

	#onToolUpdate(event: { toolCallId: string; partialResult?: unknown }): StateAction[] {
		if (!this.#turn.liveToolCalls.has(event.toolCallId)) return [];
		if (this.#turn.clientToolCalls.has(event.toolCallId)) {
			const ready = this.#turn.awaitingExecution.get(event.toolCallId);
			this.#turn.awaitingExecution.delete(event.toolCallId);
			return ready ? [ready] : [];
		}
		const content = toolResultContent(event.partialResult);
		return content
			? [
					{
						type: ActionType.ChatToolCallContentChanged,
						turnId: this.turnId,
						toolCallId: event.toolCallId,
						content,
					},
				]
			: [];
	}

	#onToolEnd(event: { toolCallId: string; result?: unknown; isError?: boolean }): StateAction[] {
		const finished = this.#turn.liveToolCalls.get(event.toolCallId);
		if (finished === undefined) {
			return [];
		}
		this.#turn.liveToolCalls.delete(event.toolCallId);
		// A client tool's result is reported by its client, once. The host reports
		// it only when the call ended without one, such as when the client left.
		if (this.#turn.clientToolCalls.delete(event.toolCallId) && this.#options.completedByClient?.(event.toolCallId)) {
			return [];
		}
		const result = toolCallResult(finished, event.result, event.isError === true);
		const complete = {
			type: ActionType.ChatToolCallComplete,
			turnId: this.turnId,
			toolCallId: event.toolCallId,
			result,
		} as const;
		const skipped = this.#turn.awaitingExecution.get(event.toolCallId);
		if (!skipped) return [complete];
		// Pi rejected the call before execute. AHP cannot complete a streaming
		// call directly. Advance it without authorizing client execution.
		this.#turn.awaitingExecution.delete(event.toolCallId);
		const { confirmed: _, ...unconfirmed } = skipped;
		return [unconfirmed, complete];
	}

	// ── Turn termination ────────────────────────────────────────────────────

	/** Finalizes the last AHP turn when the owning prompt() settles. */
	finish(result?: TurnResult): StateAction[] {
		if (this.#finished) return [];
		this.#finished = true;
		if (result) this.#turn.result = result;
		// Nothing is happening once the turn is over; a stale description would
		// leave the client showing "Reading …" against an idle chat.
		return [...this.#setActivity(undefined), ...this.#endTurn()];
	}
}

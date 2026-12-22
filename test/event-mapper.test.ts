/**
 * The event mapper, exercised as a pure function.
 *
 * These tests feed minimal synthetic pi event sequences through the mapper and
 * reduce the result with the protocol's own `chatReducer`, so they assert the
 * resulting client state without a socket, model, or real clock. Recorded streams
 * are covered separately by `mapper-fixtures.test.ts`.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { StopReason } from "@earendil-works/pi-ai";
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import {
	ActionType,
	type ChatState,
	chatReducer,
	MessageAttachmentKind,
	ResponsePartKind,
	SessionStatus,
	type StateAction,
	ToolCallStatus,
	TurnState,
} from "@microsoft/agent-host-protocol";
import { initialChatState } from "../src/channels/chat.ts";
import { toolTerminalUri } from "../src/core/channels.ts";
import { TurnMapper } from "../src/pi/event-mapper.ts";
import { COMPACTION_NOTICE, type PiUsage } from "../src/pi/pi-output.ts";
import { userTurnStarted } from "./support/actions.ts";
import { must, turnError } from "./support/assertions.ts";
import { ONE_PIXEL_PNG } from "./support/images.ts";
import { assertValid } from "./support/schema.ts";

const CHAT_URI = "ahp-chat:/c1";
const TURN = "turn-1";
const SESSION = "session-1";

/**
 * pi's event types are fully specified (a real `AssistantMessage` carries
 * provider, model, usage, …). These fixtures deliberately supply only the
 * fields the mapper reads, which is also the point: the mapper must not depend
 * on anything else.
 */
function event(value: object): AgentSessionEvent {
	return value as unknown as AgentSessionEvent;
}

/** Shorthands for the pi events the mapper cares about. */
const pi = {
	agentStart: () => event({ type: "agent_start" }),
	agentEnd: (willRetry = false) => event({ type: "agent_end", messages: [], willRetry }),
	settled: () => event({ type: "agent_settled" }),
	assistantStart: () => event({ type: "message_start", message: { role: "assistant", content: [] } }),
	assistantEnd: (usage?: PiUsage, stopReason: StopReason = "stop") =>
		event({
			type: "message_end",
			message: {
				role: "assistant",
				content: [],
				stopReason,
				provider: "test",
				model: "test-model",
				...(usage ? { usage } : {}),
			},
		}),
	text: (contentIndex: number, delta: string) =>
		event({
			type: "message_update",
			message: { role: "assistant" },
			assistantMessageEvent: { type: "text_delta", contentIndex, delta },
		}),
	thinking: (contentIndex: number, delta: string) =>
		event({
			type: "message_update",
			message: { role: "assistant" },
			assistantMessageEvent: { type: "thinking_delta", contentIndex, delta },
		}),
	textEnd: (contentIndex: number, content: string) =>
		event({
			type: "message_update",
			message: { role: "assistant" },
			assistantMessageEvent: { type: "text_end", contentIndex, content },
		}),
	thinkingEnd: (contentIndex: number, content: string) =>
		event({
			type: "message_update",
			message: { role: "assistant" },
			assistantMessageEvent: { type: "thinking_end", contentIndex, content },
		}),
	toolStart: (contentIndex: number, id: string, name: string) =>
		event({
			type: "message_update",
			message: { role: "assistant" },
			assistantMessageEvent: {
				type: "toolcall_start",
				contentIndex,
				partial: {
					content: Array.from({ length: contentIndex + 1 }, (_, i) =>
						i === contentIndex ? { type: "toolCall", id, name } : {},
					),
				},
			},
		}),
	toolDelta: (contentIndex: number, delta: string) =>
		event({
			type: "message_update",
			message: { role: "assistant" },
			assistantMessageEvent: { type: "toolcall_delta", contentIndex, delta },
		}),
	toolEnd: (contentIndex: number, id: string, name: string, args: unknown) =>
		event({
			type: "message_update",
			message: { role: "assistant" },
			assistantMessageEvent: {
				type: "toolcall_end",
				contentIndex,
				toolCall: { id, name, arguments: args },
			},
		}),
	execStart: (toolCallId: string, toolName: string, args: unknown) =>
		event({ type: "tool_execution_start", toolCallId, toolName, args }),
	execUpdate: (toolCallId: string, toolName: string, text: string) =>
		event({
			type: "tool_execution_update",
			toolCallId,
			toolName,
			partialResult: { content: [{ type: "text", text }] },
		}),
	execEnd: (toolCallId: string, toolName: string, text: string, isError = false) =>
		event({
			type: "tool_execution_end",
			toolCallId,
			toolName,
			result: { content: [{ type: "text", text }] },
			isError,
		}),
	streamError: (message: string, aborted = false) =>
		event({
			type: "message_update",
			message: { role: "assistant" },
			assistantMessageEvent: {
				type: "error",
				reason: aborted ? "aborted" : "error",
				error: { errorMessage: message, stopReason: aborted ? "aborted" : "error" },
			},
		}),
};

/** The chat state a client reaches by applying `actions` in order. */
function reduce(actions: readonly StateAction[]): ChatState {
	let state = initialChatState(CHAT_URI, "Test chat");
	for (const action of actions) {
		state = chatReducer(state, action as never);
	}
	return state;
}

/** Runs a turn end-to-end and returns both the actions and the reduced state. */
function runTurn(events: AgentSessionEvent[], text = "Hello"): { actions: StateAction[]; state: ChatState } {
	const mapper = new TurnMapper(TURN, 0, { sessionId: SESSION });
	const actions: StateAction[] = [userTurnStarted(TURN, text, "1970-01-01T00:00:00.000Z")];
	for (const event of events) {
		actions.push(...mapper.handle(event));
	}
	if (events.some((event) => event.type === "agent_settled")) actions.push(...mapper.finish());
	return { actions, state: reduce(actions) };
}

describe("event mapper — turn boundary", () => {
	it("spans several agent runs in a single turn", () => {
		// An auto-retry produces a second agent_start/agent_end pair. Closing
		// the turn on the first agent_end would make every later action a
		// silent no-op in the reducer.
		const { state } = runTurn([
			pi.agentStart(),
			pi.assistantStart(),
			pi.text(0, "first attempt"),
			pi.agentEnd(true),
			pi.agentStart(),
			pi.assistantStart(),
			pi.text(0, "second attempt"),
			pi.assistantEnd(),
			pi.agentEnd(false),
			pi.settled(),
		]);

		assert.equal(state.activeTurn, undefined);
		assert.equal(state.turns.length, 1);
		assert.equal(state.turns[0]?.state, TurnState.Complete);
		// Both attempts survive as separate parts — the protocol has no action
		// that removes one, so the retry cannot rewrite history.
		const markdown = must(state.turns[0]).responseParts.filter((p) => p.kind === ResponsePartKind.Markdown);
		assert.deepEqual(
			markdown.map((p) => (p as { content: string }).content),
			["first attempt", "second attempt"],
		);
	});

	it("finishes successfully when a failed attempt is retried", () => {
		const { actions, state } = runTurn([
			pi.agentStart(),
			pi.assistantStart(),
			pi.streamError("temporary failure"),
			event({
				type: "message_end",
				message: { role: "assistant", stopReason: "error", errorMessage: "temporary failure" },
			}),
			pi.agentEnd(true),
			event({ type: "auto_retry_start", attempt: 1 }),
			pi.agentStart(),
			pi.assistantStart(),
			pi.text(0, "recovered"),
			pi.assistantEnd(),
			event({ type: "auto_retry_end", success: true }),
			pi.agentEnd(),
			pi.settled(),
		]);

		assert.equal(state.turns[0]?.state, TurnState.Complete);
		assert.equal(actions.filter((action) => action.type === ActionType.ChatTurnComplete).length, 1);
		assert.equal(
			actions.some((action) => action.type === ActionType.ChatError),
			false,
		);
	});

	it("shows compaction within a recovering turn without splitting it", () => {
		const { actions, state } = runTurn([
			pi.agentStart(),
			pi.assistantStart(),
			event({ type: "message_end", message: { role: "assistant", stopReason: "error", errorMessage: "overflow" } }),
			pi.agentEnd(true),
			pi.settled(),
			event({
				type: "compaction_end",
				reason: "overflow",
				aborted: false,
				willRetry: true,
				result: { summary: "model-only context", firstKeptEntryId: "a1", tokensBefore: 100 },
			}),
			pi.agentStart(),
			pi.assistantStart(),
			pi.text(0, "recovered"),
			pi.assistantEnd(),
			pi.agentEnd(),
			pi.settled(),
		]);

		assert.equal(state.turns.length, 1);
		assert.equal(state.turns[0]?.state, TurnState.Complete);
		assert.deepEqual(
			state.turns[0]?.responseParts.map((part) => part.kind),
			[ResponsePartKind.SystemNotification, ResponsePartKind.Markdown],
		);
		assert.deepEqual(
			state.turns[0]?.responseParts.filter((part) => part.kind === ResponsePartKind.SystemNotification),
			[{ kind: ResponsePartKind.SystemNotification, content: COMPACTION_NOTICE }],
		);
		assert.equal(actions.filter((action) => action.type === ActionType.ChatError).length, 0);
	});

	it("does not announce a failed or aborted compaction", () => {
		for (const compaction of [
			{ reason: "overflow", result: undefined, aborted: false, willRetry: false, errorMessage: "failed" },
			{ reason: "manual", result: undefined, aborted: true, willRetry: false },
		]) {
			const { actions } = runTurn([event({ type: "compaction_end", ...compaction }), pi.settled()]);
			assert.deepEqual(
				actions.filter((action) => action.type === ActionType.ChatResponsePart),
				[],
			);
		}
	});

	it("reports the final failure when retry attempts are exhausted", () => {
		const { state } = runTurn([
			pi.agentStart(),
			pi.assistantStart(),
			event({ type: "message_end", message: { role: "assistant", stopReason: "error", errorMessage: "first" } }),
			pi.agentEnd(true),
			pi.agentStart(),
			pi.assistantStart(),
			pi.streamError("last"),
			event({ type: "message_end", message: { role: "assistant", stopReason: "error" } }),
			pi.agentEnd(),
			pi.settled(),
		]);

		assert.equal(state.turns[0]?.state, TurnState.Error);
		assert.equal(turnError(state.turns[0])?.message, "last");
	});

	it("waits for prompt() to settle before closing the turn", () => {
		const mapper = new TurnMapper(TURN, 0, { sessionId: SESSION });
		const beforeSettle = [pi.agentStart(), pi.assistantStart(), pi.text(0, "hi"), pi.agentEnd()].flatMap((event) =>
			mapper.handle(event),
		);

		assert.equal(
			beforeSettle.some((action) => action.type === ActionType.ChatTurnComplete),
			false,
		);
		assert.deepEqual(mapper.handle(pi.settled()), []);
		assert.ok(mapper.finish().some((action) => action.type === ActionType.ChatTurnComplete));
	});

	it("reports an aborted run as cancelled, not complete", () => {
		const { state } = runTurn([
			pi.agentStart(),
			pi.assistantStart(),
			pi.text(0, "partial"),
			pi.streamError("aborted by user", true),
			pi.settled(),
		]);

		assert.equal(state.turns[0]?.state, TurnState.Cancelled);
	});

	it("reports a failed run as an error and marks the chat", () => {
		const { actions, state } = runTurn([
			pi.agentStart(),
			pi.assistantStart(),
			pi.streamError("overloaded_error"),
			pi.settled(),
		]);

		const errorAction = must(
			actions.find((action) => action.type === ActionType.ChatError),
			"chat/error action",
		);
		assert.deepEqual(errorAction.part, {
			kind: ResponsePartKind.Error,
			error: { errorType: "agentRunFailed", message: "overloaded_error" },
		});
		assertValid("actions", "StateAction", errorAction);
		assert.equal(state.turns[0]?.state, TurnState.Error);
		assert.equal(turnError(state.turns[0])?.message, "overloaded_error");
		assert.ok(state.status & SessionStatus.Error);
	});

	it("ignores events after the turn has closed", () => {
		const mapper = new TurnMapper(TURN, 0, { sessionId: SESSION });
		mapper.handle(pi.settled());
		mapper.finish();

		assert.deepEqual(mapper.handle(pi.text(0, "late")), []);
		assert.deepEqual(mapper.finish(), []);
	});
});

describe("event mapper — part identity", () => {
	it("keeps contentIndex collisions across messages apart", () => {
		// pi restarts contentIndex at 0 for every assistant message. Using it
		// directly as a partId would append the second message's text to the
		// first message's paragraph.
		const { state } = runTurn([
			pi.agentStart(),
			pi.assistantStart(),
			pi.text(0, "first message"),
			pi.assistantEnd(),
			pi.assistantStart(),
			pi.text(0, "second message"),
			pi.assistantEnd(),
			pi.settled(),
		]);

		const markdown = must(state.turns[0]).responseParts.filter((p) => p.kind === ResponsePartKind.Markdown);
		assert.equal(markdown.length, 2);
		assert.deepEqual(
			markdown.map((p) => (p as { content: string }).content),
			["first message", "second message"],
		);
	});

	it("appends consecutive deltas into one part", () => {
		const { state } = runTurn([
			pi.agentStart(),
			pi.assistantStart(),
			pi.text(0, "Hello"),
			pi.text(0, ", "),
			pi.text(0, "world"),
			pi.settled(),
		]);

		const [part] = must(state.turns[0]).responseParts;
		assert.equal((part as { content: string }).content, "Hello, world");
	});

	it("creates parts in arrival order so interleaving survives", () => {
		const { state } = runTurn([
			pi.agentStart(),
			pi.assistantStart(),
			pi.text(0, "before"),
			pi.toolStart(1, "tc-1", "bash"),
			pi.toolEnd(1, "tc-1", "bash", { command: "ls" }),
			pi.text(2, "after"),
			pi.settled(),
		]);

		assert.deepEqual(
			must(state.turns[0]).responseParts.map((part) => part.kind),
			[ResponsePartKind.Markdown, ResponsePartKind.ToolCall, ResponsePartKind.Markdown],
		);
	});

	it("recovers a block a provider never streamed", () => {
		// Observed live: some models emit `thinking_start` / `thinking_end`
		// with no `thinking_delta` in between. Creating parts only from deltas
		// would drop the content silently, exactly like targeting an unknown
		// partId does.
		const { state } = runTurn([
			pi.agentStart(),
			pi.assistantStart(),
			pi.thinkingEnd(0, "reasoned without streaming"),
			pi.textEnd(1, "answered without streaming"),
			pi.settled(),
		]);

		const parts = must(state.turns[0]).responseParts;
		assert.equal(parts[0]?.kind, ResponsePartKind.Reasoning);
		assert.equal((parts[0] as { content: string }).content, "reasoned without streaming");
		assert.equal(parts[1]?.kind, ResponsePartKind.Markdown);
		assert.equal((parts[1] as { content: string }).content, "answered without streaming");
	});

	it("does not duplicate a block that was streamed", () => {
		const { state } = runTurn([
			pi.agentStart(),
			pi.assistantStart(),
			pi.text(0, "Hello"),
			pi.text(0, " world"),
			pi.textEnd(0, "Hello world"),
			pi.settled(),
		]);

		const parts = must(state.turns[0]).responseParts;
		assert.equal(parts.length, 1);
		assert.equal((parts[0] as { content: string }).content, "Hello world");
	});

	it("emits no part for an empty delta", () => {
		const { state } = runTurn([pi.agentStart(), pi.assistantStart(), pi.text(0, ""), pi.settled()]);

		assert.deepEqual(must(state.turns[0]).responseParts, []);
	});
});

describe("event mapper — reasoning runs", () => {
	/** Runs a turn from time zero; a number in `steps` lets that many milliseconds pass. */
	function runTimed(
		clock: { setTime(milliseconds: number): void; tick(milliseconds: number): void },
		steps: readonly (AgentSessionEvent | number)[],
		end: "complete" | "cancelled" | "error" = "complete",
	): ChatState {
		clock.setTime(0);
		const mapper = new TurnMapper(TURN, 0, { sessionId: SESSION });
		const actions: StateAction[] = [userTurnStarted(TURN, "Hello", "1970-01-01T00:00:00.000Z")];
		for (const step of steps) {
			if (typeof step === "number") clock.tick(step);
			else actions.push(...mapper.handle(step));
		}
		actions.push(...mapper.finish(end === "error" ? { outcome: end, message: "boom" } : { outcome: end }));
		return reduce(actions);
	}

	it("times each reasoning run until an answer or tool call begins", (t) => {
		t.mock.timers.enable({ apis: ["Date"] });
		const state = runTimed(t.mock.timers, [
			pi.agentStart(),
			pi.assistantStart(),
			pi.thinking(0, "Plan"),
			1_000,
			pi.thinking(0, " more"),
			500,
			pi.text(1, "Answer"),
			2_000,
			pi.thinking(2, "Check"),
			250,
			pi.toolStart(3, "call-1", "read"),
			pi.toolEnd(3, "call-1", "read", { path: "notes.txt" }),
			pi.assistantEnd(undefined, "toolUse"),
			event({ type: "tool_execution_start", toolCallId: "call-1", toolName: "read", args: { path: "notes.txt" } }),
			4_000,
			pi.execEnd("call-1", "read", "notes"),
		]);

		assert.deepEqual(
			must(state.turns[0]).responseParts.map((part) => (part.kind === ResponsePartKind.ToolCall ? part.kind : part)),
			[
				{
					kind: ResponsePartKind.Reasoning,
					id: `${TURN}:0:0`,
					content: "Plan more",
					startedAt: "1970-01-01T00:00:00.000Z",
					duration: 1_500,
				},
				{ kind: ResponsePartKind.Markdown, id: `${TURN}:0:1`, content: "Answer" },
				{
					kind: ResponsePartKind.Reasoning,
					id: `${TURN}:0:2`,
					content: "Check",
					startedAt: "1970-01-01T00:00:03.500Z",
					duration: 250,
				},
				ResponsePartKind.ToolCall,
			],
		);
	});

	it("keeps consecutive reasoning in one run, across blocks and a retried attempt", (t) => {
		t.mock.timers.enable({ apis: ["Date"] });
		const state = runTimed(t.mock.timers, [
			pi.agentStart(),
			pi.assistantStart(),
			// pi ends each part of an OpenAI reasoning summary with a blank line.
			pi.thinking(0, "First\n\n"),
			pi.thinking(1, "Second"),
			pi.streamError("temporary failure"),
			event({
				type: "message_end",
				message: { role: "assistant", stopReason: "error", errorMessage: "temporary failure" },
			}),
			pi.agentEnd(true),
			event({ type: "auto_retry_start", attempt: 1 }),
			pi.agentStart(),
			pi.assistantStart(),
			pi.thinking(0, "Third"),
			1_000,
			pi.text(1, "Answer"),
			pi.assistantEnd(),
			event({ type: "auto_retry_end", success: true }),
			pi.agentEnd(),
			pi.settled(),
		]);

		assert.deepEqual(must(state.turns[0]).responseParts, [
			{
				kind: ResponsePartKind.Reasoning,
				id: `${TURN}:0:0`,
				content: "First\n\nSecond\n\nThird",
				startedAt: "1970-01-01T00:00:00.000Z",
				duration: 1_000,
			},
			{ kind: ResponsePartKind.Markdown, id: `${TURN}:1:1`, content: "Answer" },
		]);
	});

	it("times the run a turn ends in before the turn ends, unless the turn is cancelled", (t) => {
		t.mock.timers.enable({ apis: ["Date"] });
		const thinking = [pi.agentStart(), pi.assistantStart(), pi.thinking(0, "Plan"), 700];
		const steered = runTimed(t.mock.timers, [
			...thinking,
			event({ type: "message_start", message: { role: "user", content: "Change of plan." } }),
		]);
		const ended = (["complete", "error", "cancelled"] as const).map((end) => runTimed(t.mock.timers, thinking, end));

		assert.deepEqual(
			[steered, ...ended].map((state) => {
				const part = must(state.turns[0]).responseParts[0];
				return part?.kind === ResponsePartKind.Reasoning ? part.duration : part;
			}),
			[700, 700, 700, undefined],
		);
	});
});

describe("event mapper — tool calls", () => {
	it("drives a tool call from streaming to completed without confirmation", () => {
		const { state } = runTurn([
			pi.agentStart(),
			pi.assistantStart(),
			pi.toolStart(0, "tc-1", "bash"),
			pi.toolDelta(0, '{"command":'),
			pi.toolDelta(0, '"ls"}'),
			pi.toolEnd(0, "tc-1", "bash", { command: "ls" }),
			pi.assistantEnd(undefined, "toolUse"),
			pi.execEnd("tc-1", "bash", "file-a\nfile-b"),
			pi.settled(),
		]);

		const part = must(state.turns[0]).responseParts.find((p) => p.kind === ResponsePartKind.ToolCall);
		assert.ok(part);
		const toolCall = (part as { toolCall: { status: string; toolName: string } }).toolCall;
		assert.equal(toolCall.status, ToolCallStatus.Completed);
		assert.equal(toolCall.toolName, "bash");
	});

	it("publishes partial output while a tool is still running", () => {
		const { state } = runTurn([
			pi.agentStart(),
			pi.assistantStart(),
			pi.toolStart(0, "tc-1", "long_task"),
			pi.toolEnd(0, "tc-1", "long_task", {}),
			pi.execUpdate("tc-1", "long_task", "partial output"),
		]);

		const part = must(state.activeTurn).responseParts.find((candidate) => candidate.kind === ResponsePartKind.ToolCall);
		const call = (must(part) as { toolCall: { status: string; content?: unknown } }).toolCall;
		assert.equal(call.status, ToolCallStatus.Running);
		assert.deepEqual(call.content, [{ type: "text", text: "partial output" }]);
	});

	it("never enters pending-confirmation", () => {
		// pi has no permission system, so there is nothing for a client to
		// approve. Auto-confirming is the protocol's `confirmed` path, and it
		// means no conforming client renders approve/deny UI for these calls.
		const { actions } = runTurn([
			pi.agentStart(),
			pi.assistantStart(),
			pi.toolStart(0, "tc-1", "bash"),
			pi.toolEnd(0, "tc-1", "bash", { command: "ls" }),
			pi.execEnd("tc-1", "bash", "ok"),
			pi.settled(),
		]);

		const ready = actions.find((action) => action.type === ActionType.ChatToolCallReady);
		assert.ok(ready);
		assert.equal((ready as { confirmed?: string }).confirmed, "setting");
	});

	it("marks a failed tool call as unsuccessful", () => {
		const { state } = runTurn([
			pi.agentStart(),
			pi.assistantStart(),
			pi.toolStart(0, "tc-1", "bash"),
			pi.toolEnd(0, "tc-1", "bash", { command: "false" }),
			pi.execEnd("tc-1", "bash", "boom", true),
			pi.settled(),
		]);

		const part = must(state.turns[0]).responseParts.find((p) => p.kind === ResponsePartKind.ToolCall);
		const toolCall = (part as { toolCall: { status: string; success?: boolean } }).toolCall;
		assert.equal(toolCall.status, ToolCallStatus.Completed);
		assert.equal(toolCall.success, false);
	});

	it("force-cancels a tool call still running when the turn ends", () => {
		// The reducer does this for us; asserting it here pins the behaviour
		// our mapper relies on when an abort lands mid-tool.
		const { state } = runTurn([
			pi.agentStart(),
			pi.assistantStart(),
			pi.toolStart(0, "tc-1", "bash"),
			pi.toolEnd(0, "tc-1", "bash", { command: "sleep 100" }),
			pi.settled(),
		]);

		const part = must(state.turns[0]).responseParts.find((p) => p.kind === ResponsePartKind.ToolCall);
		assert.equal((part as { toolCall: { status: string } }).toolCall.status, ToolCallStatus.Cancelled);
	});

	it("shows an image a tool returned", () => {
		const { actions, state } = runTurn([
			pi.agentStart(),
			pi.assistantStart(),
			pi.toolStart(0, "tc-1", "read"),
			pi.toolEnd(0, "tc-1", "read", { path: "pixel.png" }),
			pi.assistantEnd(undefined, "toolUse"),
			event({
				type: "tool_execution_end",
				toolCallId: "tc-1",
				toolName: "read",
				result: {
					content: [
						{ type: "text", text: "Read image file [image/png]" },
						{ type: "image", data: ONE_PIXEL_PNG, mimeType: "image/png" },
					],
				},
				isError: false,
			}),
			pi.settled(),
		]);

		const part = must(state.turns[0]).responseParts.find((p) => p.kind === ResponsePartKind.ToolCall);
		assert.deepEqual((part as { toolCall: { content?: unknown } }).toolCall.content, [
			{ type: "text", text: "Read image file [image/png]" },
			{ type: "embeddedResource", data: ONE_PIXEL_PNG, contentType: "image/png" },
		]);
		assertValid("actions", "StateAction", must(actions.find((a) => a.type === ActionType.ChatToolCallComplete)));
	});

	it("points a shell call to its live terminal, and reports the terminal's outcome when it ends", () => {
		for (const toolName of ["bash", "powershell"]) {
			const { actions } = runTurn([
				pi.agentStart(),
				pi.assistantStart(),
				pi.toolStart(0, "call_a|fc_b", toolName),
				pi.toolEnd(0, "call_a|fc_b", toolName, { command: "ls" }),
				pi.assistantEnd(undefined, "toolUse"),
				pi.execStart("call_a|fc_b", toolName, { command: "ls" }),
				pi.execUpdate("call_a|fc_b", toolName, "file-a"),
				pi.execEnd("call_a|fc_b", toolName, "file-a"),
				pi.settled(),
			]);

			const terminal = {
				type: "terminal",
				resource: toolTerminalUri("session-1", "call_a|fc_b"),
				title: toolName,
				isPty: false,
			};
			const content = actions.filter(
				(a) => a.type === ActionType.ChatToolCallContentChanged || a.type === ActionType.ChatToolCallComplete,
			);
			assert.deepEqual(
				content,
				[
					{
						type: ActionType.ChatToolCallContentChanged,
						turnId: TURN,
						toolCallId: "call_a|fc_b",
						content: [terminal],
					},
					{
						type: ActionType.ChatToolCallComplete,
						turnId: TURN,
						toolCallId: "call_a|fc_b",
						result: {
							success: true,
							pastTenseMessage: "Ran ls",
							content: [
								{ type: "text", text: "file-a" },
								{ ...terminal, result: { exitCode: 0, preview: "file-a" } },
							],
						},
					},
				],
				toolName,
			);
			for (const action of content) assertValid("actions", "StateAction", action);
		}
	});

	it("ignores tool events for a call it never saw", () => {
		const mapper = new TurnMapper(TURN, 0, { sessionId: SESSION });
		const actions = mapper.handle(pi.execEnd("unknown", "bash", "x"));

		// No tool-call action: there is nothing to complete. The activity
		// change still goes out — it is display state, not bookkeeping.
		assert.equal(
			actions.some((action) => action.type === ActionType.ChatToolCallComplete),
			false,
		);
	});
});

describe("event mapper — usage and schema", () => {
	it("counts cached input as input and names the model as the model list does", () => {
		const { state } = runTurn([
			pi.agentStart(),
			pi.assistantStart(),
			event({
				type: "message_end",
				message: {
					role: "assistant",
					content: [],
					stopReason: "stop",
					provider: "test",
					model: "test-model",
					responseModel: "test-model-2026-01-01",
					usage: { input: 3, output: 20, cacheRead: 2000, cacheWrite: 100 },
				},
			}),
			pi.settled(),
		]);

		assert.deepEqual(state.turns[0]?.usage, {
			inputTokens: 2103,
			outputTokens: 20,
			cacheReadTokens: 2000,
			model: "test/test-model",
		});
	});

	it("keeps the last counted usage when a reply is aborted, fails or reports no tokens", () => {
		for (const [stopReason, usage] of [
			["aborted", { input: 50, output: 5, cacheRead: 0, cacheWrite: 0 }],
			["error", { input: 50, output: 5, cacheRead: 0, cacheWrite: 0 }],
			["stop", { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }],
		] as const) {
			const { state } = runTurn([
				pi.agentStart(),
				pi.assistantStart(),
				pi.assistantEnd({ input: 3, output: 20, cacheRead: 2000, cacheWrite: 100 }, "toolUse"),
				pi.assistantStart(),
				pi.assistantEnd(usage, stopReason),
				pi.settled(),
			]);

			assert.deepEqual(
				state.turns[0]?.usage,
				{ inputTokens: 2103, outputTokens: 20, cacheReadTokens: 2000, model: "test/test-model" },
				stopReason,
			);
		}
	});

	it("emits only schema-conforming actions", () => {
		const { actions } = runTurn([
			pi.agentStart(),
			pi.assistantStart(),
			pi.thinking(0, "hmm"),
			pi.text(1, "answer"),
			pi.toolStart(2, "tc-1", "read"),
			pi.toolDelta(2, '{"path":"a"}'),
			pi.toolEnd(2, "tc-1", "read", { path: "a" }),
			pi.assistantEnd({ input: 1, output: 2, cacheRead: 0, cacheWrite: 0 }, "toolUse"),
			pi.execEnd("tc-1", "read", "contents"),
			pi.settled(),
		]);

		for (const action of actions) {
			assertValid("actions", "StateAction", action, `bad action: ${action.type}`);
		}
	});
});

describe("event mapper — outcome from stopReason", () => {
	it("treats an aborted assistant message as a cancelled turn", () => {
		// Aborting before anything streams produces no `error` delta at all:
		// the only signal is the finished message's stopReason. Observed live in
		// the `abort` fixture.
		const { state } = runTurn([
			pi.agentStart(),
			pi.assistantStart(),
			event({
				type: "message_end",
				message: { role: "assistant", stopReason: "aborted", errorMessage: "Request aborted" },
			}),
			pi.settled(),
		]);

		assert.equal(state.turns[0]?.state, TurnState.Cancelled);
	});

	it("treats a failed assistant message as an error turn", () => {
		const { state } = runTurn([
			pi.agentStart(),
			pi.assistantStart(),
			event({
				type: "message_end",
				message: { role: "assistant", stopReason: "error", errorMessage: "upstream exploded" },
			}),
			pi.settled(),
		]);

		assert.equal(state.turns[0]?.state, TurnState.Error);
		assert.equal(turnError(state.turns[0])?.message, "upstream exploded");
	});
});

describe("event mapper — injected messages", () => {
	it("gives an injected user message its own turn", () => {
		// pi stores a steering message as an ordinary user message with nothing
		// marking it as steering, so a rebuild from disk necessarily makes it a
		// turn. The live path has to match or the same conversation renders
		// differently before and after a reload.
		const injectedContent = [
			{ type: "text", text: "Stop counting." },
			{ type: "image", data: ONE_PIXEL_PNG, mimeType: "image/png" },
		];
		const { state } = runTurn([
			pi.agentStart(),
			pi.assistantStart(),
			pi.text(0, "1\n2\n3"),
			pi.assistantEnd(),
			event({ type: "message_start", message: { role: "user", content: injectedContent } }),
			event({ type: "message_end", message: { role: "user", content: injectedContent } }),
			pi.assistantStart(),
			pi.text(0, "STOPPED"),
			pi.assistantEnd(),
			pi.settled(),
		]);

		assert.equal(state.turns.length, 2);
		assert.equal(state.turns[0]?.message.text, "Hello");
		assert.equal(state.turns[1]?.message.text, "Stop counting.");
		assert.deepEqual(state.turns[1]?.message.attachments, [
			{
				type: MessageAttachmentKind.EmbeddedResource,
				label: "Image 1",
				displayKind: "image",
				data: ONE_PIXEL_PNG,
				contentType: "image/png",
			},
		]);
		assert.equal((must(state.turns[1]).responseParts[0] as { content: string }).content, "STOPPED");
	});

	it("closes the previous turn with its own result before injected user input", () => {
		const { state } = runTurn([
			pi.agentStart(),
			pi.assistantStart(),
			event({ type: "message_end", message: { role: "assistant", stopReason: "error", errorMessage: "old" } }),
			event({ type: "message_start", message: { role: "user", content: "try another way" } }),
			pi.assistantStart(),
			pi.assistantEnd(),
			pi.settled(),
		]);

		assert.deepEqual(
			state.turns.map((turn) => turn.state),
			[TurnState.Error, TurnState.Complete],
		);
		assert.equal(turnError(state.turns[0])?.message, "old");
		assert.equal(state.turns[1]?.message.text, "try another way");
	});

	it("gives each of several messages injected together its own turn", () => {
		// pi's `steeringMode: "all"` injects every pending message before the next model call.
		const { state } = runTurn([
			pi.agentStart(),
			pi.assistantStart(),
			pi.text(0, "working"),
			pi.assistantEnd(),
			event({ type: "message_start", message: { role: "user", content: "first" } }),
			event({ type: "message_end", message: { role: "user", content: "first" } }),
			event({ type: "message_start", message: { role: "user", content: "second" } }),
			event({ type: "message_end", message: { role: "user", content: "second" } }),
			pi.assistantStart(),
			pi.text(0, "both"),
			pi.assistantEnd(),
			pi.settled(),
		]);

		assert.deepEqual(
			state.turns.map((turn) => turn.message.text),
			["Hello", "first", "second"],
		);
	});

	it("does not split on the run's own opening prompt", () => {
		// The first user message is the prompt the client already opened the
		// turn with; splitting there would produce an empty leading turn.
		const { state } = runTurn([
			pi.agentStart(),
			event({ type: "message_start", message: { role: "user", content: "Hello" } }),
			event({ type: "message_end", message: { role: "user", content: "Hello" } }),
			pi.assistantStart(),
			pi.text(0, "hi"),
			pi.settled(),
		]);

		assert.equal(state.turns.length, 1);
	});

	it("keeps part ids unique across a split", () => {
		const { actions } = runTurn([
			pi.agentStart(),
			pi.assistantStart(),
			pi.text(0, "before"),
			event({ type: "message_start", message: { role: "user", content: "switch" } }),
			pi.assistantStart(),
			pi.text(0, "after"),
			pi.settled(),
		]);

		const ids = actions
			.filter((action) => action.type === ActionType.ChatResponsePart)
			.map((action) => ("id" in action.part ? action.part.id : undefined));
		assert.equal(new Set(ids).size, ids.length, "part ids collided across the split");
	});
});

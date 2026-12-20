/**
 * Activity descriptions.
 *
 * `SessionState.activity` / `ChatState.activity` are what a client shows next
 * to its spinner. Without them a long turn is an opaque wait even though pi's
 * event stream knows exactly which file is being read.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { ActionType, type ChatState, chatReducer, type StateAction } from "@microsoft/agent-host-protocol";
import { initialChatState } from "../src/channels/chat.ts";
import {
	COMPACTING_ACTIVITY,
	describeToolCall,
	RESPONDING_ACTIVITY,
	THINKING_ACTIVITY,
	toolCallDescription,
} from "../src/pi/activity.ts";
import { TurnMapper } from "../src/pi/event-mapper.ts";
import { userTurnStarted } from "./support/actions.ts";
import { assertValid } from "./support/schema.ts";

const event = (value: object): AgentSessionEvent => value as unknown as AgentSessionEvent;

describe("activity descriptions", () => {
	it("shows a path under the workspace relative to it, any other as given", (t) => {
		t.mock.property(process, "platform", "linux");
		// An absolute path is mostly noise the user already knows.
		assert.equal(describeToolCall("read", { path: "/ws/src/main.ts" }, "/ws"), "Reading src/main.ts");
		assert.equal(describeToolCall("edit", { path: "/elsewhere/b.ts" }, "/ws"), "Editing /elsewhere/b.ts");
		assert.equal(describeToolCall("ls", { path: "/ws" }, "/ws"), "Listing /ws");
	});

	it("follows the host's path rules", (t) => {
		t.mock.property(process, "platform", "win32");
		assert.equal(describeToolCall("edit", { path: "C:/Users/me/ws/a.ts" }, "c:\\Users\\me\\ws"), "Editing a.ts");
	});

	it("shows the command a shell call runs", () => {
		assert.equal(describeToolCall("bash", { command: "npm test" }), "Running npm test");
		assert.equal(describeToolCall("powershell", { command: "Get-ChildItem" }), "Running Get-ChildItem");
	});

	it("shortens the middle, keeping both informative ends", () => {
		const long = describeToolCall("bash", { command: `git log ${"x".repeat(200)} --oneline` });
		assert.ok(long.length < 80);
		assert.match(long, /^Running git log/);
		assert.match(long, /--oneline$/);
	});

	it("falls back to the tool's own name", () => {
		// Extension and custom tools still say something useful.
		assert.equal(describeToolCall("my_custom_tool", {}), "Running my_custom_tool");
	});

	it("copes with missing arguments", () => {
		assert.equal(describeToolCall("read", undefined), "Reading a file");
		assert.equal(describeToolCall("bash", {}), "Running a command");
	});
});

function run(events: AgentSessionEvent[]): { actions: StateAction[]; state: ChatState } {
	const mapper = new TurnMapper("t", 0, { sessionId: "s", workingDirectory: "/ws" });
	const actions: StateAction[] = [userTurnStarted("t", "go", "1970-01-01T00:00:00.000Z")];
	for (const e of events) {
		actions.push(...mapper.handle(e));
	}
	if (events.some((event) => event.type === "agent_settled")) actions.push(...mapper.finish());
	let state = initialChatState("ahp-chat:/a", "chat");
	for (const action of actions) {
		state = chatReducer(state, action as never);
	}
	return { actions, state };
}

const activities = (actions: StateAction[]): (string | undefined)[] =>
	actions
		.filter((action) => action.type === ActionType.ChatActivityChanged)
		.map((action) => (action as { activity?: string }).activity);

describe("activity over a turn", () => {
	it("tracks thinking, tools, and responding in order", () => {
		const { actions } = run([
			event({ type: "agent_start" }),
			event({ type: "message_start", message: { role: "assistant" } }),
			event({ type: "tool_execution_start", toolCallId: "tc1", toolName: "read", args: { path: "/ws/a.ts" } }),
			event({ type: "tool_execution_end", toolCallId: "tc1", toolName: "read", result: {}, isError: false }),
			event({
				type: "message_update",
				message: { role: "assistant" },
				assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "done" },
			}),
			event({ type: "agent_settled" }),
		]);

		assert.deepEqual(activities(actions), [
			THINKING_ACTIVITY,
			"Reading a.ts",
			THINKING_ACTIVITY,
			RESPONDING_ACTIVITY,
			undefined,
		]);
	});

	it("keeps saying thinking while the model reasons, and responding once it answers", () => {
		const delta = (type: string, contentIndex: number, text: string) =>
			event({
				type: "message_update",
				message: { role: "assistant" },
				assistantMessageEvent: { type, contentIndex, delta: text },
			});
		const reasoning = [
			event({ type: "agent_start" }),
			event({ type: "message_start", message: { role: "assistant" } }),
			delta("thinking_delta", 0, "hmm"),
		];
		const answered = [...reasoning, delta("text_delta", 1, "done")];

		assert.deepEqual(
			[run(reasoning).state.activity, run(answered).state.activity],
			[THINKING_ACTIVITY, RESPONDING_ACTIVITY],
		);
	});

	it("says compacting until the compaction ends, however it ends", () => {
		for (const { name, outcome } of [
			{
				name: "completed",
				outcome: { aborted: false, result: { summary: "s", firstKeptEntryId: "a1", tokensBefore: 100 } },
			},
			{ name: "aborted", outcome: { aborted: true, result: undefined } },
		]) {
			const { actions } = run([
				event({ type: "compaction_start", reason: "threshold" }),
				event({ type: "compaction_end", reason: "threshold", willRetry: false, ...outcome }),
			]);

			assert.deepEqual(activities(actions), [COMPACTING_ACTIVITY, undefined], name);
		}
	});

	it("clears the description when the turn ends", () => {
		// A stale one would leave the client showing "Reading …" against an
		// idle chat.
		const { state } = run([
			event({ type: "agent_start" }),
			event({ type: "tool_execution_start", toolCallId: "tc1", toolName: "bash", args: { command: "ls" } }),
			event({ type: "agent_settled" }),
		]);

		assert.equal(state.activity, undefined);
	});

	it("clears it on a cancelled turn too", () => {
		const mapper = new TurnMapper("t", 0, { sessionId: "s" });
		mapper.handle(event({ type: "agent_start" }));
		const closing = mapper.finish({ outcome: "cancelled" });

		assert.deepEqual(activities(closing), [undefined]);
	});

	it("does not re-send an unchanged description", () => {
		// Every delta of one response is still "Responding"; re-sending would
		// burn a serverSeq per token.
		const { actions } = run([
			event({ type: "agent_start" }),
			event({ type: "message_start", message: { role: "assistant" } }),
			...["a", "b", "c", "d"].map((delta) =>
				event({
					type: "message_update",
					message: { role: "assistant" },
					assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta },
				}),
			),
			event({ type: "agent_settled" }),
		]);

		assert.deepEqual(activities(actions), [THINKING_ACTIVITY, RESPONDING_ACTIVITY, undefined]);
	});

	it("emits schema-conforming actions", () => {
		const { actions } = run([
			event({ type: "agent_start" }),
			event({ type: "tool_execution_start", toolCallId: "tc1", toolName: "grep", args: { pattern: "TODO" } }),
			event({ type: "agent_settled" }),
		]);

		for (const action of actions.filter((a) => a.type === ActionType.ChatActivityChanged)) {
			assertValid("actions", "StateAction", action);
		}
	});

	describe("the input a tool call shows", () => {
		const inputOf = (toolName: string, args: unknown) => toolCallDescription(toolName, args).toolInput;

		it("shows the one argument a call is about", () => {
			assert.equal(inputOf("bash", { command: "ls -la", timeout: 5 }), "ls -la");
			assert.equal(inputOf("powershell", { command: "Get-ChildItem", timeout: 5 }), "Get-ChildItem");
			assert.equal(inputOf("read", { path: "a.ts", offset: 1, limit: 50 }), "a.ts");
		});

		it("keeps a search's scope, and drops the defaults models restate", () => {
			// Every one of these is what a capture actually contained: the model
			// fills in the defaults rather than omitting them.
			assert.equal(
				inputOf("grep", { pattern: "BEACON", path: ".", glob: "**/*", ignoreCase: false, limit: 100 }),
				"BEACON",
			);
			assert.equal(
				inputOf("grep", { pattern: "TODO", path: "src", glob: "*.ts", ignoreCase: true }),
				"TODO --glob *.ts --ignore-case in src",
			);
		});

		it("falls back to the arguments for a tool it does not know", () => {
			// An extension's tool has no argument this code can single out, and
			// its arguments are still the most informative thing available.
			assert.equal(inputOf("some-extension-tool", { a: 1 }), '{\n  "a": 1\n}');
		});
	});
});

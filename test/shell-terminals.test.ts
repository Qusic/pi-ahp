import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { it } from "node:test";
import { type AgentSessionEvent, createBashTool } from "@earendil-works/pi-coding-agent";
import {
	ActionType,
	type StateAction,
	TerminalClaimKind,
	TerminalLifecycleStatus,
	type TerminalState,
	type URI,
} from "@microsoft/agent-host-protocol";
import { chatUri, sessionUri, toolTerminalUri } from "../src/core/channels.ts";
import { AhpHost } from "../src/core/host.ts";
import { ShellTerminals } from "../src/pi/shell-terminals.ts";

const SESSION = "s1";
const CHAT = chatUri(SESSION);
const text = (value: string) => ({ content: [{ type: "text", text: value }] });
const event = (value: Record<string, unknown>) => value as unknown as AgentSessionEvent;
const start = (toolCallId: string, toolName = "bash", parentToolCallId?: string) =>
	event({
		type: "tool_execution_start",
		toolCallId,
		toolName,
		args: {},
		...(parentToolCallId ? { parentToolCallId } : {}),
	});
const update = (toolCallId: string, output: string) =>
	event({ type: "tool_execution_update", toolCallId, toolName: "bash", args: {}, partialResult: text(output) });
const end = (toolCallId: string, output: string, isError = false) =>
	event({ type: "tool_execution_end", toolCallId, toolName: "bash", result: text(output), isError });

/** A chat's shell terminals on a host, and every terminal action they committed. */
function shellTerminals(): { terminals: ShellTerminals; host: AhpHost; committed: Array<[URI, StateAction]> } {
	const host = new AhpHost();
	const committed: Array<[URI, StateAction]> = [];
	host.onActionCommitted((channel, action) => committed.push([channel, action]));
	return { terminals: new ShellTerminals(host, SESSION, CHAT), host, committed };
}

it("runs a shell command in a terminal that follows its output and exits with its code", () => {
	const { terminals, host, committed } = shellTerminals();
	const terminal = toolTerminalUri(SESSION, "call-1");
	terminals.handle(start("call-1"));
	assert.deepEqual(host.store.get(terminal), {
		title: "bash",
		content: [],
		lifecycle: { status: TerminalLifecycleStatus.Running },
		claim: { kind: TerminalClaimKind.Session, session: sessionUri(SESSION), chat: CHAT, toolCallId: "call-1" },
		isPty: false,
	});

	terminals.handle(update("call-1", ""));
	terminals.handle(update("call-1", "one\n"));
	terminals.handle(update("call-1", "one\ntwo\n"));
	// pi now keeps only the end of the output.
	terminals.handle(update("call-1", "two\nthree"));
	terminals.handle(end("call-1", "two\nthree\n\nCommand exited with code 2", true));

	assert.deepEqual(committed, [
		[terminal, { type: ActionType.TerminalData, data: "one\n" }],
		[terminal, { type: ActionType.TerminalData, data: "two\n" }],
		[terminal, { type: ActionType.TerminalCleared }],
		[terminal, { type: ActionType.TerminalData, data: "two\nthree" }],
		[terminal, { type: ActionType.TerminalExited, exitCode: 2 }],
	]);
	assert.deepEqual((host.store.get(terminal) as TerminalState).lifecycle, {
		status: TerminalLifecycleStatus.Exited,
		exitCode: 2,
	});
});

it("shows what pi's bash tool reports, as it carries on and once it keeps only the end", async () => {
	const { terminals, committed } = shellTerminals();
	terminals.handle(start("call-1"));
	// Two reports within what pi keeps, then more lines than it keeps.
	const command = "echo one; sleep 0.3; echo two; sleep 0.3; seq -f 'row %g' 1 3000";
	let reported = "";
	await createBashTool(tmpdir()).execute("call-1", { command }, undefined, (partialResult) => {
		reported = partialResult.content.map((block) => (block.type === "text" ? block.text : "")).join("");
		terminals.handle(event({ type: "tool_execution_update", toolCallId: "call-1", toolName: "bash", partialResult }));
	});

	const actions = committed.map(([, action]) => action);
	assert.deepEqual(actions.slice(0, 2), [
		{ type: ActionType.TerminalData, data: "one\n" },
		{ type: ActionType.TerminalData, data: "two\n" },
	]);
	const lastCleared = actions.findLastIndex((action) => action.type === ActionType.TerminalCleared);
	assert.ok(lastCleared > 0, "pi kept only the end of the output");
	const shown = actions
		.slice(lastCleared + 1)
		.map((action) => (action as { data: string }).data)
		.join("");
	assert.equal(shown, reported);
});

it("keeps each command's terminal apart, and ends a running one when the turn closes", () => {
	const { terminals, host, committed } = shellTerminals();
	const first = toolTerminalUri(SESSION, "call-1");
	const second = toolTerminalUri(SESSION, "call-2");
	terminals.handle(start("call-1"));
	terminals.handle(start("call-2"));
	terminals.handle(update("call-2", "second"));
	terminals.handle(update("call-1", "first"));
	terminals.handle(end("call-1", "first"));
	terminals.close();

	assert.deepEqual(committed, [
		[second, { type: ActionType.TerminalData, data: "second" }],
		[first, { type: ActionType.TerminalData, data: "first" }],
		[first, { type: ActionType.TerminalExited, exitCode: 0 }],
		[second, { type: ActionType.TerminalExited }],
	]);
	assert.equal(host.store.has(first), false);
	assert.equal(host.store.has(second), false);
});

it("gives no terminal to other tools or to a codemode script's command", () => {
	const { terminals, host, committed } = shellTerminals();
	terminals.handle(start("call-1", "read"));
	terminals.handle(start("call-2/1", "bash", "call-2"));
	terminals.handle(update("call-2/1", "nested"));
	terminals.handle(end("call-2/1", "nested"));
	terminals.close();

	assert.deepEqual(committed, []);
	assert.equal(host.store.has(toolTerminalUri(SESSION, "call-1")), false);
	assert.equal(host.store.has(toolTerminalUri(SESSION, "call-2/1")), false);
});

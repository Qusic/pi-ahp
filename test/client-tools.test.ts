/**
 * Tools an active client provides: registered in pi, called by the model, run
 * by the client.
 *
 * @see https://microsoft.github.io/agent-host-protocol/guide/customizations#client-provided-tools
 */

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { it, type TestContext } from "node:test";
import {
	createFauxCore,
	type FauxResponseStep,
	fauxAssistantMessage,
	fauxToolCall,
	type Message,
} from "@earendil-works/pi-ai";
import {
	ActionType,
	type ChatState,
	CustomizationType,
	ResponsePartKind,
	SessionInputRequestKind,
	type SessionState,
	SessionStatus,
	type StateAction,
	SUPPORTED_PROTOCOL_VERSIONS,
	ToolCallContributorKind,
	type ToolCallState,
	ToolCallStatus,
	ToolResultContentType,
} from "@microsoft/agent-host-protocol";
import type { AhpClient } from "@microsoft/agent-host-protocol/client";
import { clientExecutionId } from "../src/channels/client-executions.ts";
import { chatUri, sessionUri } from "../src/core/channels.ts";
import { clientToolName } from "../src/pi/client-tools.ts";
import { InProcessPiBackend } from "../src/pi/in-process-backend.ts";
import { CLIENT_TOOL_EXPOSURE_KEY, SessionConfigService } from "../src/pi/session-config.ts";
import { type Harness, nextClientId, startHarness } from "./harness.ts";
import { userTurnStarted } from "./support/actions.ts";
import { must } from "./support/assertions.ts";
import { eventually } from "./support/async.ts";
import { usePiEnvironment } from "./support/replay.ts";
import { assertValid } from "./support/schema.ts";

/** The label the fixture's client joins with; its tools are named after it. */
const CLIENT_LABEL = "Test client";

const ECHO = {
	name: "echo",
	title: "Echo",
	description: "Repeats text back",
	inputSchema: { type: "object" as const, properties: { text: { type: "string" } }, required: ["text"] },
};

/** The tools the model can call at the end of a transcript: pi adds and removes them in system messages. */
function availableTools(messages: readonly Message[]): string[] {
	const tools = new Set<string>();
	for (const message of messages) {
		if (message.role !== "system") continue;
		for (const tool of message.toolsAdded ?? []) tools.add(tool.name);
		for (const tool of message.toolsRemoved ?? []) tools.delete(tool.name);
	}
	return [...tools];
}

/** The model's call to this test's echo tool, whatever client prefix it carries. */
function callEcho(context: { messages: readonly Message[] }) {
	const name = availableTools(context.messages).find((tool) => tool.endsWith("_echo")) ?? "missing_echo";
	return fauxAssistantMessage(fauxToolCall(name, { text: "hi" }), { stopReason: "toolUse" });
}

interface Fixture {
	readonly harness: Harness;
	readonly client: AhpClient;
	readonly clientId: string;
	readonly session: string;
	readonly chat: string;
	/** What the model sees for each of its requests, newest last. */
	readonly requests: { tools: string[]; lastToolResult?: unknown }[];
}

/** A live host with a real pi backend whose model is scripted by `steps`. */
async function start(
	t: TestContext,
	steps: FauxResponseStep[],
	activeClientGraceMs = 30_000,
	config: Record<string, unknown> = { [CLIENT_TOOL_EXPOSURE_KEY]: "direct" },
): Promise<Fixture> {
	const { workspace } = usePiEnvironment(t);
	const requests: Fixture["requests"] = [];
	const faux = createFauxCore({});
	faux.setResponses(
		steps.map((step) => (context, options, state, model) => {
			// pi may follow a tool result with a system message, for example when a tool is withdrawn.
			const lastToolResult = context.messages.findLast((message) => message.role === "toolResult");
			requests.push({
				tools: availableTools(context.messages),
				...(lastToolResult ? { lastToolResult } : {}),
			});
			return typeof step === "function" ? step(context, options, state, model) : step;
		}),
	);
	const harness = await startHarness({
		sessions: true,
		workingDirectory: workspace,
		activeClientGraceMs,
		clientToolExposureOf: (config) =>
			new SessionConfigService({ defaultWorkingDirectory: workspace }).clientToolExposureOf(config),
		createBackend: async (session) => {
			const backend = await InProcessPiBackend.create({
				cwd: session.workingDirectory,
				sessionManager: session.sessionManager,
				clientTools: session.clientTools,
			});
			backend.session.agent.streamFunction = faux.stream as never;
			return backend;
		},
	});
	t.after(() => harness.dispose());
	const client = await harness.connect();
	const clientId = nextClientId();
	await client.initialize({ clientId, protocolVersions: SUPPORTED_PROTOCOL_VERSIONS });
	const id = randomUUID();
	const session = sessionUri(id);
	const chat = chatUri(id);
	await client.request("createSession", { channel: session, config });
	await client.subscribe(session);
	await client.subscribe(chat);
	return { harness, client, clientId, session, chat, requests };
}

function sessionState(fixture: Fixture): SessionState {
	return fixture.harness.host.store.get(fixture.session) as SessionState;
}

function chatState(fixture: Fixture): ChatState {
	return fixture.harness.host.store.get(fixture.chat) as ChatState;
}

/** The tool calls in the chat's active turn, or its last turn once it ended. */
function toolCalls(fixture: Fixture): ToolCallState[] {
	const chat = chatState(fixture);
	const parts = chat.activeTurn?.responseParts ?? chat.turns.at(-1)?.responseParts ?? [];
	return parts.flatMap((part) => (part.kind === ResponsePartKind.ToolCall ? [part.toolCall] : []));
}

function join(fixture: Fixture, tools = [ECHO]): void {
	fixture.client.dispatch(fixture.session, {
		type: ActionType.SessionActiveClientSet,
		activeClient: { clientId: fixture.clientId, displayName: CLIENT_LABEL, tools },
	});
}

async function rejectionOf(fixture: Fixture, channel: string, action: StateAction): Promise<string | undefined> {
	const events = fixture.client.attachSubscription(channel);
	const { clientSeq } = fixture.client.dispatch(channel, action);
	while (true) {
		const event = await events.next();
		if (event.done) throw new Error("subscription ended early");
		const envelope = event.value.params as { origin?: { clientSeq?: number }; rejectionReason?: string };
		if (event.value.type === "action" && envelope.origin?.clientSeq === clientSeq) return envelope.rejectionReason;
	}
}

it("runs a client's tool on that client and gives the model its result", async (t) => {
	const fixture = await start(t, [callEcho, fauxAssistantMessage("The client said hi back.")]);
	join(fixture);
	await eventually("the client to be active", () => sessionState(fixture).activeClients.length === 1);
	assertValid("state", "SessionState", sessionState(fixture));

	fixture.client.dispatch(fixture.chat, userTurnStarted("turn-1", "Use the echo tool", new Date().toISOString()));
	await eventually("the model to call the client tool", () => toolCalls(fixture)[0]?.status === ToolCallStatus.Running);
	const [call] = toolCalls(fixture);
	assert.deepEqual(call?.contributor, { kind: ToolCallContributorKind.Client, clientId: fixture.clientId });
	// The client recognises the call by its own tool name; pi's name carries the client prefix.
	assert.equal(call?.toolName, "echo");
	assert.equal(call?.displayName, "Echo");
	assert.deepEqual(JSON.parse(String(call?.status === ToolCallStatus.Running ? call.toolInput : "")), { text: "hi" });
	assert.ok(fixture.requests[0]?.tools.includes(clientToolName(CLIENT_LABEL, "echo")));
	// VS Code runs a client tool only from the session's inputNeeded list, not from the chat.
	const [request] = sessionState(fixture).inputNeeded ?? [];
	assert.ok(request?.kind === SessionInputRequestKind.ToolClientExecution);
	assert.deepEqual(
		{ ...request, toolCall: request.toolCall.toolCallId },
		{
			id: clientExecutionId(fixture.chat, call.toolCallId),
			kind: SessionInputRequestKind.ToolClientExecution,
			chat: fixture.chat,
			turnId: "turn-1",
			clientId: fixture.clientId,
			toolCall: call.toolCallId,
		},
	);
	// A call running elsewhere does not ask the user for anything.
	assert.notEqual(sessionState(fixture).status & SessionStatus.InputNeeded, SessionStatus.InputNeeded);
	assertValid("state", "SessionState", sessionState(fixture));

	fixture.client.dispatch(fixture.chat, {
		type: ActionType.ChatToolCallComplete,
		turnId: "turn-1",
		toolCallId: call.toolCallId,
		result: {
			success: true,
			pastTenseMessage: "Echoed",
			content: [{ type: ToolResultContentType.Text, text: "echo: hi" }],
		},
	});
	await eventually("the turn to finish", () => !chatState(fixture).activeTurn);

	const [completed] = toolCalls(fixture);
	assert.equal(completed?.status, ToolCallStatus.Completed);
	assert.deepEqual(sessionState(fixture).inputNeeded ?? [], []);
	assert.equal(completed?.status === ToolCallStatus.Completed && completed.success, true);
	assert.deepEqual(fixture.requests[1]?.lastToolResult, {
		...(fixture.requests[1]?.lastToolResult as object),
		content: [{ type: "text", text: "echo: hi" }],
		isError: false,
	});
	assertValid("state", "ChatState", chatState(fixture));
});

it("removes a client call from inputNeeded when its turn is cancelled", async (t) => {
	const fixture = await start(t, [callEcho, fauxAssistantMessage("unused")]);
	join(fixture);
	await eventually("the client to be active", () => sessionState(fixture).activeClients.length === 1);
	fixture.client.dispatch(fixture.chat, userTurnStarted("turn-1", "Use the echo tool", new Date().toISOString()));
	await eventually("the call to be listed", () => sessionState(fixture).inputNeeded?.length === 1);

	fixture.client.dispatch(fixture.chat, { type: ActionType.ChatTurnCancelled, turnId: "turn-1", duration: 0 });
	await eventually("the turn to end", () => !chatState(fixture).activeTurn);
	await eventually("the entry to go", () => (sessionState(fixture).inputNeeded ?? []).length === 0);
});

it("reports a client's failed result to the model as an error", async (t) => {
	const fixture = await start(t, [callEcho, fauxAssistantMessage("It failed.")]);
	join(fixture);
	await eventually("the client to be active", () => sessionState(fixture).activeClients.length === 1);
	fixture.client.dispatch(fixture.chat, userTurnStarted("turn-1", "Use the echo tool", new Date().toISOString()));
	await eventually("the call to run", () => toolCalls(fixture)[0]?.status === ToolCallStatus.Running);

	fixture.client.dispatch(fixture.chat, {
		type: ActionType.ChatToolCallComplete,
		turnId: "turn-1",
		toolCallId: toolCalls(fixture)[0]?.toolCallId ?? "",
		result: { success: false, pastTenseMessage: "Echo failed", error: { message: "No speaker attached" } },
	});
	await eventually("the turn to finish", () => !chatState(fixture).activeTurn);
	const result = fixture.requests[1]?.lastToolResult as { content: unknown; isError: boolean };
	assert.deepEqual([result.content, result.isError], [[{ type: "text", text: "No speaker attached" }], true]);
});

it("fails a waiting call when its client leaves the session", async (t) => {
	const fixture = await start(t, [callEcho, fauxAssistantMessage("The client went away.")]);
	join(fixture);
	await eventually("the client to be active", () => sessionState(fixture).activeClients.length === 1);
	fixture.client.dispatch(fixture.chat, userTurnStarted("turn-1", "Use the echo tool", new Date().toISOString()));
	await eventually("the call to run", () => toolCalls(fixture)[0]?.status === ToolCallStatus.Running);

	await fixture.client.unsubscribe(fixture.session);
	await eventually("the turn to finish", () => !chatState(fixture).activeTurn);

	assert.deepEqual(sessionState(fixture).activeClients, []);
	assert.deepEqual(sessionState(fixture).inputNeeded ?? [], []);
	// The host reports the failure the client can no longer report.
	const [call] = toolCalls(fixture);
	assert.equal(call?.status, ToolCallStatus.Completed);
	assert.match(call?.status === ToolCallStatus.Completed ? (call.error?.message ?? "") : "", /left the session/);
	const result = fixture.requests[1]?.lastToolResult as { content: { text: string }[]; isError: boolean };
	assert.equal(result?.isError, true);
	assert.match(result?.content[0]?.text ?? "", /left the session/);
});

it("keeps a disconnected client's call running while it reconnects", async (t) => {
	const fixture = await start(t, [callEcho, fauxAssistantMessage("Done after the reconnect.")]);
	join(fixture);
	await eventually("the client to be active", () => sessionState(fixture).activeClients.length === 1);
	fixture.client.dispatch(fixture.chat, userTurnStarted("turn-1", "Use the echo tool", new Date().toISOString()));
	await eventually("the call to run", () => toolCalls(fixture)[0]?.status === ToolCallStatus.Running);
	const toolCallId = toolCalls(fixture)[0]?.toolCallId ?? "";

	// The socket drops. The client keeps its place and its call keeps waiting.
	await fixture.client.shutdown();
	await eventually("the host to see the disconnect", () => !fixture.harness.host.isClientConnected(fixture.clientId));
	assert.equal(sessionState(fixture).activeClients.length, 1);
	assert.equal(toolCalls(fixture)[0]?.status, ToolCallStatus.Running);
	assert.equal(sessionState(fixture).inputNeeded?.length, 1);

	// The same client reconnects, resubscribes and finishes the call.
	const again = await fixture.harness.connect();
	await again.reconnect({
		clientId: fixture.clientId,
		lastSeenServerSeq: 0,
		subscriptions: [fixture.session, fixture.chat],
	});
	again.dispatch(fixture.chat, {
		type: ActionType.ChatToolCallComplete,
		turnId: "turn-1",
		toolCallId,
		result: {
			success: true,
			pastTenseMessage: "Echoed",
			content: [{ type: ToolResultContentType.Text, text: "echo: hi" }],
		},
	});
	await eventually("the turn to finish", () => !chatState(fixture).activeTurn);
	const result = fixture.requests[1]?.lastToolResult as { content: unknown; isError: boolean };
	assert.deepEqual([result?.content, result?.isError], [[{ type: "text", text: "echo: hi" }], false]);
	assert.equal(sessionState(fixture).activeClients.length, 1);
});

it("fails a disconnected client's call once its grace period ends", async (t) => {
	const fixture = await start(t, [callEcho, fauxAssistantMessage("The client did not come back.")], 50);
	join(fixture);
	await eventually("the client to be active", () => sessionState(fixture).activeClients.length === 1);
	fixture.client.dispatch(fixture.chat, userTurnStarted("turn-1", "Use the echo tool", new Date().toISOString()));
	await eventually("the call to run", () => toolCalls(fixture)[0]?.status === ToolCallStatus.Running);

	await fixture.client.shutdown();
	await eventually("the turn to finish", () => !chatState(fixture).activeTurn);

	assert.deepEqual(sessionState(fixture).activeClients, []);
	const result = fixture.requests[1]?.lastToolResult as { content: { text: string }[]; isError: boolean };
	assert.equal(result?.isError, true);
	assert.match(result?.content[0]?.text ?? "", /left the session/);
});

it("withdraws a tool from the model when its client stops offering it", async (t) => {
	const fixture = await start(t, [fauxAssistantMessage("First."), fauxAssistantMessage("Second.")]);
	const name = clientToolName(CLIENT_LABEL, "echo");
	join(fixture);
	await eventually("the client to be active", () => sessionState(fixture).activeClients.length === 1);
	fixture.client.dispatch(fixture.chat, userTurnStarted("turn-1", "First", new Date().toISOString()));
	await eventually(
		"the first turn to finish",
		() => chatState(fixture).turns.length === 1 && !chatState(fixture).activeTurn,
	);

	join(fixture, []);
	await eventually("the tool to be withdrawn", () => sessionState(fixture).activeClients[0]?.tools.length === 0);
	fixture.client.dispatch(fixture.chat, userTurnStarted("turn-2", "Second", new Date().toISOString()));
	await eventually(
		"the second turn to finish",
		() => chatState(fixture).turns.length === 2 && !chatState(fixture).activeTurn,
	);

	assert.deepEqual(
		fixture.requests.map((request) => request.tools.includes(name)),
		[true, false],
	);
});

it("only lets a client manage its own entry and its own tool calls", async (t) => {
	const fixture = await start(t, [fauxAssistantMessage("Unused.")]);
	assert.match(
		(await rejectionOf(fixture, fixture.session, {
			type: ActionType.SessionActiveClientSet,
			activeClient: { clientId: "someone-else", tools: [ECHO] },
		})) ?? "",
		/its own active-client entry/,
	);
	assert.match(
		(await rejectionOf(fixture, fixture.session, {
			type: ActionType.SessionActiveClientRemoved,
			clientId: "someone-else",
		})) ?? "",
		/only remove itself/,
	);
	assert.match(
		(await rejectionOf(fixture, fixture.chat, {
			type: ActionType.ChatToolCallComplete,
			turnId: "turn",
			toolCallId: "not-waiting",
			result: { success: true, pastTenseMessage: "Done" },
		})) ?? "",
		/No client tool call is waiting/,
	);
	assert.equal(
		await rejectionOf(fixture, fixture.session, {
			type: ActionType.SessionActiveClientSet,
			activeClient: { clientId: fixture.clientId, tools: [ECHO] },
		}),
		undefined,
	);
});

it("takes VS Code's tools even though it also sends customizations", async (t) => {
	const fixture = await start(t, [fauxAssistantMessage("Unused.")]);
	const reason = await rejectionOf(fixture, fixture.session, {
		type: ActionType.SessionActiveClientSet,
		activeClient: {
			clientId: fixture.clientId,
			tools: [ECHO],
			customizations: [{ type: CustomizationType.Plugin, id: "plugin", uri: "file:///plugin", name: "Plugin" }],
		},
	});
	assert.equal(reason, undefined);
	assert.equal(sessionState(fixture).activeClients[0]?.tools.length, 1);
});

it("names a client tool by its client and tool, within the model's limits", () => {
	assert.equal(clientToolName("vscode", "runTests"), "vscode_runTests");
	const client = "f45abb10-ffbe-49d0-9448-981d424d8421";
	const tool = "paseo__create_agent";
	const name = clientToolName(client, tool);
	assert.match(name, /^[A-Za-z0-9_-]{1,50}$/);
	assert.ok(name.endsWith(tool));
	assert.equal(name, clientToolName(client, tool));
	assert.notEqual(name, clientToolName(client.replace("f", "a"), tool));
	assert.notEqual(clientToolName("a:b", "create.agent"), clientToolName("a_b", "create_agent"));
	const long = clientToolName("c".repeat(40), "t".repeat(40));
	assert.equal(long.length, 50);
	assert.notEqual(long, clientToolName("c".repeat(40), `${"t".repeat(39)}u`));
});

it("reports invalid arguments without ever authorizing client execution", async (t) => {
	const fixture = await start(t, [
		() => fauxAssistantMessage(fauxToolCall(clientToolName(CLIENT_LABEL, "echo"), {}), { stopReason: "toolUse" }),
		fauxAssistantMessage("Rejected"),
	]);
	join(fixture);
	await eventually("the client to be active", () => sessionState(fixture).activeClients.length === 1);
	fixture.client.dispatch(fixture.chat, userTurnStarted("invalid", "Missing text", new Date().toISOString()));
	await eventually("the validation failure", () => fixture.requests.length === 2 && !chatState(fixture).activeTurn);
	const [call] = toolCalls(fixture);
	assert.equal(call?.status, ToolCallStatus.Completed);
	assert.equal(call.success, false);
});

it("reaches client tools from codemode by default and runs a script's call on the client", async (t) => {
	const name = clientToolName(CLIENT_LABEL, "echo");
	const script = `const said = await tools.${name}({ text: "hi" });\nreturn said;`;
	const fixture = await start(
		t,
		[
			fauxAssistantMessage(fauxToolCall("codemode", { code: script }), { stopReason: "toolUse" }),
			fauxAssistantMessage("The script got the echo."),
		],
		30_000,
		{},
	);
	join(fixture);
	await eventually("the client to be active", () => sessionState(fixture).activeClients.length === 1);

	fixture.client.dispatch(fixture.chat, userTurnStarted("turn-1", "Echo from a script", new Date().toISOString()));
	await eventually(
		"the script's call to reach the client",
		() => toolCalls(fixture).some((call) => call.toolName === "echo" && call.status === ToolCallStatus.Running),
		{ timeoutMs: 20_000, intervalMs: 20 },
	);
	// Not declared to the model: it reaches the tool only through codemode.
	assert.equal(fixture.requests[0]?.tools.includes(name), false);
	assert.ok(fixture.requests[0]?.tools.includes("codemode"));
	const call = must(toolCalls(fixture).find((candidate) => candidate.toolName === "echo"));
	assert.deepEqual(call.contributor, { kind: ToolCallContributorKind.Client, clientId: fixture.clientId });
	assert.deepEqual(JSON.parse(String(call.status === ToolCallStatus.Running ? call.toolInput : "")), { text: "hi" });
	const [request] = sessionState(fixture).inputNeeded ?? [];
	assert.equal(request?.kind, SessionInputRequestKind.ToolClientExecution);
	assertValid("state", "ChatState", chatState(fixture));

	fixture.client.dispatch(fixture.chat, {
		type: ActionType.ChatToolCallComplete,
		turnId: "turn-1",
		toolCallId: call.toolCallId,
		result: {
			success: true,
			pastTenseMessage: "Echoed",
			content: [{ type: ToolResultContentType.Text, text: "echo: hi" }],
		},
	});
	await eventually("the turn to finish", () => !chatState(fixture).activeTurn, { timeoutMs: 20_000, intervalMs: 20 });
	const result = fixture.requests[1]?.lastToolResult as { content: { text: string }[] };
	assert.match(result.content.map((block) => block.text).join(""), /echo: hi/u);
	assert.deepEqual(sessionState(fixture).inputNeeded ?? [], []);
	assertValid("state", "ChatState", chatState(fixture));
});

it("refuses an unknown client tool exposure when a session is created", async (t) => {
	const fixture = await start(t, [fauxAssistantMessage("Unused.")]);
	await assert.rejects(
		fixture.client.request("createSession", {
			channel: sessionUri(randomUUID()),
			config: { [CLIENT_TOOL_EXPOSURE_KEY]: "everywhere" },
		}),
		/clientToolExposure must be one of/u,
	);
});

it("names tools after the client so they stay the same when it reconnects with a new id", async (t) => {
	const fixture = await start(t, [fauxAssistantMessage("First."), fauxAssistantMessage("Second.")]);
	const name = clientToolName(CLIENT_LABEL, "echo");
	join(fixture);
	await eventually("the client to be active", () => sessionState(fixture).activeClients.length === 1);
	fixture.client.dispatch(fixture.chat, userTurnStarted("turn-1", "First", new Date().toISOString()));
	await eventually(
		"the first turn to finish",
		() => chatState(fixture).turns.length === 1 && !chatState(fixture).activeTurn,
	);

	// The same client, restarted with a new id.
	await fixture.client.unsubscribe(fixture.session);
	const restarted = await fixture.harness.connect();
	const clientId = nextClientId();
	await restarted.initialize({ clientId, protocolVersions: SUPPORTED_PROTOCOL_VERSIONS });
	await restarted.subscribe(fixture.session);
	await restarted.subscribe(fixture.chat);
	restarted.dispatch(fixture.session, {
		type: ActionType.SessionActiveClientSet,
		activeClient: { clientId, displayName: CLIENT_LABEL, tools: [ECHO] },
	});
	await eventually("the new client to be active", () => sessionState(fixture).activeClients[0]?.clientId === clientId);
	restarted.dispatch(fixture.chat, userTurnStarted("turn-2", "Second", new Date().toISOString()));
	await eventually(
		"the second turn to finish",
		() => chatState(fixture).turns.length === 2 && !chatState(fixture).activeTurn,
	);

	assert.deepEqual(
		fixture.requests.map((request) => request.tools.filter((tool) => tool.endsWith("_echo"))),
		[[name], [name]],
	);
});

it("runs a tool several clients offer on the client that started the turn", async (t) => {
	const fixture = await start(t, [callEcho, fauxAssistantMessage("Done.")]);
	join(fixture);
	const other = await fixture.harness.connect();
	const otherId = nextClientId();
	await other.initialize({ clientId: otherId, protocolVersions: SUPPORTED_PROTOCOL_VERSIONS });
	await other.subscribe(fixture.session);
	await other.subscribe(fixture.chat);
	other.dispatch(fixture.session, {
		type: ActionType.SessionActiveClientSet,
		activeClient: { clientId: otherId, displayName: CLIENT_LABEL, tools: [ECHO] },
	});
	await eventually("both clients to be active", () => sessionState(fixture).activeClients.length === 2);

	other.dispatch(fixture.chat, userTurnStarted("turn-1", "Use the echo tool", new Date().toISOString()));
	await eventually("the call to run", () => toolCalls(fixture)[0]?.status === ToolCallStatus.Running);
	assert.equal(fixture.requests[0]?.tools.filter((tool) => tool.endsWith("_echo")).length, 1, "one tool, not two");
	assert.deepEqual(toolCalls(fixture)[0]?.contributor, { kind: ToolCallContributorKind.Client, clientId: otherId });

	other.dispatch(fixture.chat, {
		type: ActionType.ChatToolCallComplete,
		turnId: "turn-1",
		toolCallId: toolCalls(fixture)[0]?.toolCallId ?? "",
		result: { success: true, pastTenseMessage: "Echoed", content: [{ type: ToolResultContentType.Text, text: "hi" }] },
	});
	await eventually("the turn to finish", () => !chatState(fixture).activeTurn);
});

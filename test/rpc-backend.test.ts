/**
 * A session whose pi runs in another process through RPC mode, as in a
 * sandbox. The "sandbox" here is a plain `node <pi cli>` child, with a
 * scripted model loaded as an extension, so the tests need neither Docker nor
 * a network.
 */

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import {
	ActionType,
	type ChatState,
	ResponsePartKind,
	type SessionState,
	SUPPORTED_PROTOCOL_VERSIONS,
	ToolCallContributorKind,
	type ToolCallState,
	ToolCallStatus,
	ToolResultContentType,
} from "@microsoft/agent-host-protocol";
import type { AhpClient } from "@microsoft/agent-host-protocol/client";
import { chatUri, sessionUri } from "../src/core/channels.ts";
import { ClientToolEndpoint } from "../src/pi/client-tool-endpoint.ts";
import { ClientTools } from "../src/pi/client-tools.ts";
import { RpcPiBackend } from "../src/pi/rpc-backend.ts";
import { type SandboxConfig, sandboxLaunch, toolCallRefusal } from "../src/pi/sandbox-config.ts";
import { SessionConfigService } from "../src/pi/session-config.ts";
import { type Harness, nextClientId, startHarness } from "./harness.ts";
import { userTurnStarted } from "./support/actions.ts";
import { eventually } from "./support/async.ts";

const PI_CLI = fileURLToPath(new URL("cli.js", import.meta.resolve("@earendil-works/pi-coding-agent")));
const FAUX = join(import.meta.dirname, "fixtures", "faux-provider-extension.ts");
const SLOW = { timeoutMs: 30_000, intervalMs: 20 };

const ECHO = {
	name: "echo",
	title: "Echo",
	description: "Repeats text back",
	inputSchema: { type: "object" as const, properties: { text: { type: "string" } }, required: ["text"] },
};
const MESSAGE = {
	name: "send_agent_prompt",
	description: "Messages another agent",
	inputSchema: { type: "object" as const, properties: { agentId: { type: "string" }, prompt: { type: "string" } } },
};

const SANDBOXES: SandboxConfig = {
	sandboxes: { local: { command: ["node", PI_CLI] } },
	toolPolicies: {
		narrow: { deny: ["create_*"], arguments: { send_agent_prompt: { agentId: ["Reviewer"] } } },
	},
};

type Step = string | { call: string; args: Record<string, unknown> };

interface Fixture {
	readonly harness: Harness;
	readonly client: AhpClient;
	readonly clientId: string;
	readonly session: string;
	readonly chat: string;
	readonly workspace: string;
	readonly out: string;
}

/** A host whose sessions run pi as an RPC child, with the model scripted by `steps`. */
async function start(t: TestContext, steps: Step[], config: Record<string, unknown> = {}): Promise<Fixture> {
	const root = mkdtempSync(join(tmpdir(), "pi-ahp-rpc-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const agentDir = join(root, "agent");
	const home = join(root, "home");
	const workspace = join(root, "workspace");
	const out = join(root, "out");
	for (const directory of [agentDir, home, workspace, out]) mkdirSync(directory);
	writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultProvider: "faux", defaultModel: "faux-1" }));
	const script = join(root, "script.json");
	writeFileSync(script, JSON.stringify(steps));

	const endpoint = await ClientToolEndpoint.start({ host: "127.0.0.1" });
	t.after(() => endpoint.close());
	const sessionConfig = new SessionConfigService({ defaultWorkingDirectory: workspace, sandboxes: SANDBOXES });
	const harness = await startHarness({
		sessions: true,
		workingDirectory: workspace,
		placementOf: (requested) => sessionConfig.placementOf(requested),
		createClientTools: (placement) =>
			new ClientTools(placement?.toolPolicy ? SANDBOXES.toolPolicies?.[placement.toolPolicy] : undefined),
		createBackend: (session) => {
			const sandbox = SANDBOXES.sandboxes?.[session.placement?.sandbox ?? ""];
			assert.ok(sandbox, "every session in these tests is sandboxed");
			const env = {
				...RpcPiBackend.contextEnvironment(session.sessionId, session.placement?.context ?? {}),
				PI_CODING_AGENT_DIR: agentDir,
				HOME: home,
				PI_AHP_FAUX_SCRIPT: script,
				PI_AHP_TEST_OUT: out,
			};
			const { argv } = sandboxLaunch(sandbox, session.workingDirectory, env);
			return new RpcPiBackend({
				argv: [...argv, "-e", FAUX, "-e", join(import.meta.dirname, "fixtures", "context-probe-extension.ts")],
				env,
				cwd: session.workingDirectory,
				sessionId: session.sessionId,
				sessionManager: session.sessionManager,
				clientTools: session.clientTools,
				endpoint: { server: endpoint, url: `http://127.0.0.1:${endpoint.port}/mcp` },
			});
		},
	});
	// Stops every session's pi child, then the server; t.after runs hooks in order.
	t.after(() => harness.sessions?.close());
	t.after(() => harness.dispose());
	const client = await harness.connect();
	const clientId = nextClientId();
	await client.initialize({ clientId, protocolVersions: SUPPORTED_PROTOCOL_VERSIONS });
	const id = randomUUID();
	const session = sessionUri(id);
	const chat = chatUri(id);
	await client.request("createSession", { channel: session, config: { sandbox: "local", ...config } });
	await client.subscribe(session);
	await client.subscribe(chat);
	await eventually("the sandboxed pi to start", () => sessionState(harness, session).lifecycle === "ready", SLOW);
	return { harness, client, clientId, session, chat, workspace, out };
}

function sessionState(harness: Harness, session: string): SessionState {
	return harness.host.store.get(session) as SessionState;
}

function chatState(fixture: Fixture): ChatState {
	return fixture.harness.host.store.get(fixture.chat) as ChatState;
}

function toolCalls(fixture: Fixture): ToolCallState[] {
	const chat = chatState(fixture);
	const parts = chat.activeTurn?.responseParts ?? chat.turns.at(-1)?.responseParts ?? [];
	return parts.flatMap((part) => (part.kind === ResponsePartKind.ToolCall ? [part.toolCall] : []));
}

function replyText(fixture: Fixture): string {
	const turn = chatState(fixture).turns.at(-1);
	return (turn?.responseParts ?? [])
		.flatMap((part) => (part.kind === ResponsePartKind.Markdown ? [part.content] : []))
		.join("");
}

function join_(fixture: Fixture, tools: object[]): void {
	fixture.client.dispatch(fixture.session, {
		type: ActionType.SessionActiveClientSet,
		activeClient: { clientId: fixture.clientId, displayName: "Test client", tools: tools as never },
	});
}

it("runs a turn in an RPC child and reads back the session file pi wrote", async (t) => {
	const fixture = await start(t, ["Hello from the sandbox."]);
	fixture.client.dispatch(fixture.chat, userTurnStarted("turn-1", "Say hello", new Date().toISOString()));
	await eventually("the turn to finish", () => chatState(fixture).turns.length === 1, SLOW);

	assert.equal(replyText(fixture), "Hello from the sandbox.");
	const live = fixture.harness.sessions?.get(fixture.session);
	const entries = live?.sessionManager.getEntries() ?? [];
	// pi wrote the file; the host reloaded it and did not append a line of its own.
	assert.deepEqual(
		entries.flatMap((entry) =>
			entry.type === "message" && entry.message.role !== "system" ? [entry.message.role] : [],
		),
		["user", "assistant"],
	);
});

it("sends a rename to pi, which owns the file, instead of appending it", async (t) => {
	const fixture = await start(t, ["First reply."]);
	fixture.client.dispatch(fixture.chat, userTurnStarted("turn-1", "Hi", new Date().toISOString()));
	await eventually("the turn to finish", () => chatState(fixture).turns.length === 1, SLOW);

	fixture.client.dispatch(fixture.session, { type: ActionType.SessionTitleChanged, title: "Sandboxed work" });
	const live = fixture.harness.sessions?.get(fixture.session);
	const file = live?.sessionManager.getSessionFile() ?? "";
	await eventually("pi to write the name", () => readFileSync(file, "utf8").includes('"name":"Sandboxed work"'), SLOW);
	const infos = readFileSync(file, "utf8")
		.split("\n")
		.filter((line) => line.includes('"type":"session_info"'));
	assert.equal(infos.length, 1, "one writer, one entry");
});

it("runs a client tool over the endpoint and shows the call as the client's", async (t) => {
	const fixture = await start(t, [{ call: "_echo", args: { text: "hi" } }, "The client echoed."]);
	join_(fixture, [ECHO]);
	await eventually(
		"the client to be active",
		() => sessionState(fixture.harness, fixture.session).activeClients.length === 1,
	);

	fixture.client.dispatch(fixture.chat, userTurnStarted("turn-1", "Use the echo tool", new Date().toISOString()));
	await eventually(
		"the call to reach the client",
		() => toolCalls(fixture)[0]?.status === ToolCallStatus.Running,
		SLOW,
	);
	const [call] = toolCalls(fixture);
	assert.deepEqual(call?.contributor, { kind: ToolCallContributorKind.Client, clientId: fixture.clientId });
	assert.equal(call?.toolName, "echo");

	fixture.client.dispatch(fixture.chat, {
		type: ActionType.ChatToolCallComplete,
		turnId: "turn-1",
		toolCallId: call?.toolCallId ?? "",
		result: {
			success: true,
			pastTenseMessage: "Echoed",
			content: [{ type: ToolResultContentType.Text, text: "echo: hi" }],
		},
	});
	await eventually("the turn to finish", () => chatState(fixture).turns.length === 1, SLOW);
	assert.equal(replyText(fixture), "The client echoed.");
	const live = fixture.harness.sessions?.get(fixture.session);
	const result = live?.sessionManager
		.getEntries()
		.flatMap((entry) => (entry.type === "message" && entry.message.role === "toolResult" ? [entry.message] : []))[0];
	assert.deepEqual(result?.content, [{ type: "text", text: "echo: hi" }]);
});

it("refuses a call whose argument the session's rules do not allow, without asking the client", async (t) => {
	const fixture = await start(
		t,
		[{ call: "send_agent_prompt", args: { agentId: "Planner", prompt: "x" } }, "Refused."],
		{
			toolPolicy: "narrow",
		},
	);
	join_(fixture, [MESSAGE, { ...ECHO, name: "create_agent" }]);
	await eventually(
		"the client to be active",
		() => sessionState(fixture.harness, fixture.session).activeClients.length === 1,
	);

	fixture.client.dispatch(fixture.chat, userTurnStarted("turn-1", "Message Planner", new Date().toISOString()));
	await eventually("the turn to finish", () => chatState(fixture).turns.length === 1, SLOW);
	const live = fixture.harness.sessions?.get(fixture.session);
	const messages = live?.sessionManager
		.getEntries()
		.flatMap((entry) => (entry.type === "message" ? [entry.message] : []));
	const result = messages?.find((message) => message.role === "toolResult");
	assert.equal(result?.role === "toolResult" && result.isError, true);
	assert.match(JSON.stringify(result), /only with agentId set to one of: \\"Reviewer\\"/u);
	// A denied tool is never offered; the allowed one is, with its argument limit enforced on call.
	const offered = live?.clientTools.remoteTools().map((tool) => tool.name) ?? [];
	assert.equal(offered.length, 1);
	assert.match(offered[0] ?? "", /send_agent_prompt$/u);
});

it("passes the session's context into the sandbox and keeps it out of the rules", async (t) => {
	const fixture = await start(t, ["ok"], { context: { agentName: "Reviewer", agentId: "abc123" } });
	fixture.client.dispatch(fixture.chat, userTurnStarted("turn-1", "Hi", new Date().toISOString()));
	await eventually("the turn to finish", () => chatState(fixture).turns.length === 1, SLOW);
	const seen = JSON.parse(readFileSync(join(fixture.out, "env.json"), "utf8")) as Record<string, string>;
	const live = fixture.harness.sessions?.get(fixture.session);
	assert.deepEqual(seen, {
		PI_AHP_SESSION_ID: live?.sessionId,
		PI_AHP_CTX_AGENTNAME: "Reviewer",
		PI_AHP_CTX_AGENTID: "abc123",
	});
});

it("refuses to move a sandboxed session back to an earlier turn", async (t) => {
	const fixture = await start(t, ["one"]);
	fixture.client.dispatch(fixture.chat, userTurnStarted("turn-1", "Hi", new Date().toISOString()));
	await eventually("the turn to finish", () => chatState(fixture).turns.length === 1, SLOW);
	const events = fixture.client.attachSubscription(fixture.chat);
	const { clientSeq } = fixture.client.dispatch(fixture.chat, { type: ActionType.ChatTruncated, turnId: "turn-1" });
	let reason: string | undefined;
	while (reason === undefined) {
		const event = await events.next();
		if (event.done) break;
		const envelope = event.value.params as { origin?: { clientSeq?: number }; rejectionReason?: string };
		if (event.value.type === "action" && envelope.origin?.clientSeq === clientSeq)
			reason = envelope.rejectionReason ?? "";
	}
	assert.match(reason ?? "", /cannot move back/u);
});

it("refuses an unknown sandbox or rule set instead of running unconfined", () => {
	const service = new SessionConfigService({ defaultWorkingDirectory: tmpdir(), sandboxes: SANDBOXES });
	assert.throws(() => service.placementOf({ sandbox: "elsewhere" }), /no configured sandbox/u);
	assert.throws(() => service.placementOf({ toolPolicy: "loose" }), /no configured rule set/u);
	assert.throws(() => service.placementOf({ context: { "bad key": "x" } }), /identifiers/u);
	assert.deepEqual(service.placementOf({ sandbox: "local", toolPolicy: "narrow" }), {
		sandbox: "local",
		toolPolicy: "narrow",
	});
	assert.equal(service.placementOf({ sandbox: "" }), undefined);
});

it("matches tool rules by name pattern and allowed argument values", () => {
	const policy = {
		allow: ["app_*"],
		deny: ["*create_agent"],
		arguments: { "*send_agent_prompt": { agentId: ["A"] } },
	};
	assert.equal(toolCallRefusal(policy, "app_list_agents", {}), undefined);
	assert.match(toolCallRefusal(policy, "other_tool", {}) ?? "", /may not use/u);
	assert.match(toolCallRefusal(policy, "app_create_agent", {}) ?? "", /may not use/u);
	assert.equal(toolCallRefusal(policy, "app_send_agent_prompt", { agentId: "A" }), undefined);
	assert.match(toolCallRefusal(policy, "app_send_agent_prompt", { agentId: "B" }) ?? "", /one of: "A"/u);
	assert.match(toolCallRefusal(policy, "app_send_agent_prompt", {}) ?? "", /one of/u);
	assert.equal(toolCallRefusal(undefined, "anything", {}), undefined);
});

it("launches an sbx sandbox with each variable named, never valued, on the command line", () => {
	const { argv } = sandboxLaunch({ sbx: "pi-work" }, "/work/repo", {
		PI_AHP_MCP_TOKEN: "secret",
		PI_AHP_SESSION_ID: "s",
	});
	assert.deepEqual(argv, [
		"sbx",
		"exec",
		"-i",
		"-w",
		"/work/repo",
		"-e",
		"PI_AHP_MCP_TOKEN",
		"-e",
		"PI_AHP_SESSION_ID",
		"pi-work",
		"--",
		"pi",
	]);
	assert.equal(argv.join(" ").includes("secret"), false);
});

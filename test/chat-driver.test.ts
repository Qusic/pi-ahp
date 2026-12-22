/**
 * The chat driver end-to-end: a client turn reaching a backend, streamed output
 * coming back as actions, and queued-message consumption.
 *
 * The backend is a scripted fake rather than a real agent — the point is the
 * host's turn arbitration, not the model.
 */

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { fauxAssistantMessage, type ImageContent } from "@earendil-works/pi-ai";
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import {
	ActionType,
	type ChatState,
	type Message,
	MessageAttachmentKind,
	MessageKind,
	PendingMessageKind,
	SessionLifecycle,
	type SessionState,
	SUPPORTED_PROTOCOL_VERSIONS,
	ToolResultContentType,
	TurnState,
	type URI,
} from "@microsoft/agent-host-protocol";
import type { AhpClient } from "@microsoft/agent-host-protocol/client";
import { AhpClient as Client } from "@microsoft/agent-host-protocol/client";
import { WebSocketTransport } from "@microsoft/agent-host-protocol/ws";
import { initialChatState } from "../src/channels/chat.ts";
import { installRootChannel } from "../src/channels/root.ts";
import { chatUri, sessionUri, toolTerminalUri } from "../src/core/channels.ts";
import { AhpHost } from "../src/core/host.ts";
import { ChatDriver, type PiBackend } from "../src/pi/chat-driver.ts";
import { MetadataStore } from "../src/pi/metadata-store.ts";
import { compactionNotification } from "../src/pi/pi-output.ts";
import { type BackendFactory, SessionRegistry } from "../src/pi/session-registry.ts";
import { slashCommandItems } from "../src/pi/slash-commands.ts";
import { serveWebSocket } from "../src/transport/websocket.ts";
import { userTurnStarted } from "./support/actions.ts";
import { must, turnError } from "./support/assertions.ts";
import { eventually } from "./support/async.ts";
import { ONE_PIXEL_PNG } from "./support/images.ts";
import { inMemorySessionManagerFactory } from "./support/session-storage.ts";
import { stubBackend } from "./support/stub-backend.ts";

/**
 * A backend that records prompts and replays a scripted event sequence for each
 * one, so a turn's shape is fully determined by the test.
 */
class ScriptedBackend implements PiBackend {
	readonly prompts: string[] = [];
	readonly compactions: Array<string | undefined> = [];
	readonly promptImages: Array<ImageContent[] | undefined> = [];
	readonly steers: string[] = [];
	readonly steeringImages: Array<ImageContent[] | undefined> = [];
	readonly steeringSignals: Array<AbortSignal | undefined> = [];
	/** pi's steering queue: messages it took and has not injected yet. */
	readonly steeringQueue: string[] = [];
	/** How pi answers a steer: queue it, let an extension handle it, or refuse it. */
	steerOutcome: "queued" | "handled" | Error = "queued";
	promptCalls = 0;
	promptGate: Promise<void> | undefined;
	compactionGate: Promise<void> | undefined;
	aborts = 0;
	selections = 0;
	selectionGate: Promise<void> | undefined;

	#listeners = new Set<(event: AgentSessionEvent) => void>();
	#script: (text: string) => AgentSessionEvent[];
	#releasePrompt: (() => void) | undefined;

	constructor(script: (text: string) => AgentSessionEvent[]) {
		this.#script = script;
	}

	subscribe(listener: (event: AgentSessionEvent) => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	emit(event: AgentSessionEvent): void {
		for (const listener of this.#listeners) listener(event);
		if (event.type === "agent_settled") this.#settlePrompt();
	}

	#settlePrompt(): void {
		const release = this.#releasePrompt;
		this.#releasePrompt = undefined;
		release?.();
	}

	async prompt(text: string, images?: ImageContent[], signal?: AbortSignal): Promise<void> {
		this.promptCalls += 1;
		if (this.promptGate) await this.promptGate;
		if (signal?.aborted) return;
		this.prompts.push(text);
		this.promptImages.push(images);
		// Deliver asynchronously, like a real agent: the driver must not depend
		// on events arriving inside the prompt() call.
		await Promise.resolve();
		for (const event of this.#script(text)) this.emit(event);
		if (text === "long running") {
			await new Promise<void>((resolve) => {
				this.#releasePrompt = resolve;
			});
		}
	}

	async compact(instructions: string | undefined): Promise<void> {
		this.compactions.push(instructions);
		this.emit(agentEvent({ type: "compaction_start", reason: "manual" }));
		await this.compactionGate;
		this.emit(
			agentEvent({
				type: "compaction_end",
				reason: "manual",
				result: { summary: "compacted" },
				aborted: false,
				willRetry: false,
			}),
		);
	}

	async steer(text: string, images?: ImageContent[], signal?: AbortSignal): Promise<"queued" | "handled"> {
		this.steers.push(text);
		this.steeringImages.push(images);
		this.steeringSignals.push(signal);
		if (this.steerOutcome instanceof Error) throw this.steerOutcome;
		if (this.steerOutcome === "queued") {
			this.steeringQueue.push(text);
			this.emit(agentEvent({ type: "queue_update", steering: [...this.steeringQueue], followUp: [] }));
		}
		return this.steerOutcome;
	}

	/** Injects the oldest queued steering message, as pi does between model calls. */
	injectSteering(): void {
		const text = this.steeringQueue.shift();
		this.emit(agentEvent({ type: "queue_update", steering: [...this.steeringQueue], followUp: [] }));
		this.emit(agentEvent({ type: "message_start", message: { role: "user", content: text } }));
		this.emit(agentEvent({ type: "message_end", message: { role: "user", content: text } }));
	}

	clearQueue(): void {
		this.steeringQueue.length = 0;
		this.emit(agentEvent({ type: "queue_update", steering: [], followUp: [] }));
	}

	async abort(): Promise<void> {
		this.aborts += 1;
		this.#settlePrompt();
	}

	async selectModel(): Promise<void> {
		this.selections += 1;
		await this.selectionGate;
	}
}

function embeddedText(text: string, label = "context.txt") {
	return {
		type: MessageAttachmentKind.EmbeddedResource,
		label,
		contentType: "text/plain",
		data: Buffer.from(text).toString("base64"),
	} as const;
}

function embeddedImage(label = "screenshot.png") {
	return {
		type: MessageAttachmentKind.EmbeddedResource,
		label,
		displayKind: "image",
		contentType: "image/png",
		data: ONE_PIXEL_PNG,
	} as const;
}

function turnShape(turn: ChatState["turns"][number]) {
	return { id: turn.id, text: turn.message.text, state: turn.state };
}

function agentEvent(value: object): AgentSessionEvent {
	return value as unknown as AgentSessionEvent;
}

/** One assistant message, the model's answer between steering injections. */
function reply(text: string): AgentSessionEvent[] {
	return [
		agentEvent({ type: "message_start", message: { role: "assistant" } }),
		agentEvent({
			type: "message_update",
			message: { role: "assistant" },
			assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: text },
		}),
		agentEvent({ type: "message_end", message: { role: "assistant", stopReason: "stop" } }),
	];
}

function say(text: string): AgentSessionEvent[] {
	return [
		agentEvent({ type: "agent_start" }),
		...reply(text),
		agentEvent({ type: "agent_end", messages: [], willRetry: false }),
		agentEvent({ type: "agent_settled" }),
	];
}

interface Fixture {
	readonly client: AhpClient;
	readonly host: AhpHost;
	readonly sessions: SessionRegistry;
	readonly backend: ScriptedBackend;
	readonly sessionChannel: string;
	readonly chatChannel: string;
	close(): Promise<void>;
}

async function startFixture(): Promise<Fixture> {
	const metadataDir = mkdtempSync(join(tmpdir(), "pi-ahp-driver-metadata-"));
	const host = new AhpHost({ serverInfo: { name: "pi-ahp", version: "test" } });
	installRootChannel(host, []);
	const backend = new ScriptedBackend((text) => (text === "long running" ? [] : say(`echo: ${text}`)));
	const sessions = new SessionRegistry({
		host,
		metadata: new MetadataStore(metadataDir),
		createBackend: () => backend,
		createSessionManager: inMemorySessionManagerFactory,
	});
	host.serve({
		sessions: {
			create: (params) => sessions.create(params),
			dispose: (channel) => sessions.dispose(channel),
		},
	});

	const server = await serveWebSocket(host, { host: "127.0.0.1", port: 0 });
	const client = new Client(await WebSocketTransport.connect(`ws://127.0.0.1:${server.port}`));
	client.connect();
	await client.initialize({ clientId: "driver-client", protocolVersions: SUPPORTED_PROTOCOL_VERSIONS });

	const id = randomUUID();
	const sessionChannel = sessionUri(id);
	const chatChannel = chatUri(id);
	await client.request("createSession", { channel: sessionChannel });
	await client.subscribe(sessionChannel);
	await client.subscribe(chatChannel);

	return {
		client,
		host,
		sessions,
		backend,
		sessionChannel,
		chatChannel,
		async close() {
			await client.shutdown();
			await server.close();
			rmSync(metadataDir, { recursive: true, force: true });
		},
	};
}

describe("chat driver", () => {
	let fixture: Fixture;
	let backend: ScriptedBackend;

	beforeEach(async () => {
		fixture = await startFixture();
		backend = fixture.backend;
	});

	afterEach(async () => {
		await fixture.close();
	});

	function chatState(): ChatState {
		return fixture.host.store.get(fixture.chatChannel) as ChatState;
	}

	function setPending(kind: PendingMessageKind, id: string, message: Message | string): void {
		fixture.client.dispatch(fixture.chatChannel, {
			type: ActionType.ChatPendingMessageSet,
			kind,
			id,
			message: typeof message === "string" ? { text: message, origin: { kind: MessageKind.User } } : message,
		});
	}

	/** Starts a turn that runs until the test emits `agent_settled`. */
	async function startLongRunningTurn(turnId: string): Promise<void> {
		fixture.client.dispatch(fixture.chatChannel, {
			type: ActionType.ChatTurnStarted,
			turnId,
			startedAt: new Date().toISOString(),
			message: { text: "long running", origin: { kind: MessageKind.User } },
		});
		await eventually("the long-running prompt to reach the backend", () => backend.prompts.length === 1);
	}

	function emit(events: AgentSessionEvent[]): void {
		for (const event of events) backend.emit(event);
	}

	async function untilIdle(turns: number): Promise<ChatState> {
		await eventually(`${turns} turns to finish`, () => !chatState().activeTurn && chatState().turns.length === turns);
		return chatState();
	}

	it("creates the session's default chat and points defaultChat at it", async () => {
		const session = fixture.host.store.get(fixture.sessionChannel) as SessionState;

		assert.equal(session.lifecycle, SessionLifecycle.Ready);
		assert.equal(session.chats.length, 1);
		assert.equal(session.chats[0]?.resource, fixture.chatChannel);
		assert.equal(session.defaultChat, fixture.chatChannel);
	});

	it("runs a client turn through the backend and streams the reply back", async () => {
		fixture.client.dispatch(fixture.chatChannel, {
			type: ActionType.ChatTurnStarted,
			turnId: "t1",
			startedAt: new Date().toISOString(),
			message: { text: "hello", origin: { kind: MessageKind.User } },
		});

		await eventually("the streamed turn to complete", () => {
			const state = fixture.host.store.get(fixture.chatChannel) as ChatState;
			return state.turns.length === 1;
		});

		assert.deepEqual(backend.prompts, ["hello"]);
		const state = fixture.host.store.get(fixture.chatChannel) as ChatState;
		assert.equal(state.turns[0]?.state, TurnState.Complete);
		assert.equal((must(state.turns[0]).responseParts[0] as { content: string }).content, "echo: hello");
	});

	it("runs messages that do not come from the user as ordinary prompts", async () => {
		const notification = { text: "the build finished", origin: { kind: MessageKind.SystemNotification } };
		const request = { text: "now review it", origin: { kind: MessageKind.Agent } };
		fixture.client.dispatch(fixture.chatChannel, {
			type: ActionType.ChatTurnStarted,
			turnId: "t1",
			startedAt: new Date().toISOString(),
			message: notification,
		});
		setPending(PendingMessageKind.Queued, "q-1", request);

		const state = await untilIdle(2);
		assert.deepEqual(backend.prompts, ["the build finished", "now review it"]);
		assert.deepEqual(
			state.turns.map((turn) => turn.message),
			[notification, request],
		);
	});

	it("adapts supported attachments into pi prompt text", async () => {
		const text = "inspect the path from the client";
		const expected = `${text}\n\n${fileURLToPath("file:///outside.ts")}\n\nselected context\n\nembedded context`;
		fixture.client.dispatch(fixture.chatChannel, {
			type: ActionType.ChatTurnStarted,
			turnId: "t-path",
			startedAt: new Date().toISOString(),
			message: {
				text,
				origin: { kind: MessageKind.User },
				attachments: [
					{ type: MessageAttachmentKind.Resource, label: "outside.ts", uri: "file:///outside.ts" },
					{ type: MessageAttachmentKind.Simple, label: "selection", modelRepresentation: "selected context" },
					embeddedText("embedded context", "note.txt"),
					embeddedImage(),
				],
			},
		});

		await eventually("the attachment-expanded prompt to reach the backend", () => backend.prompts.includes(expected));
		assert.equal(backend.prompts.at(-1), expected);
		assert.deepEqual(backend.promptImages.at(-1), [{ type: "image", data: ONE_PIXEL_PNG, mimeType: "image/png" }]);
	});

	it("keeps the session catalog's chat summary in step", async () => {
		fixture.client.dispatch(fixture.chatChannel, {
			type: ActionType.ChatTurnStarted,
			turnId: "t-summary",
			startedAt: new Date().toISOString(),
			message: { text: "update the summary", origin: { kind: MessageKind.User } },
		});
		await eventually(
			"the summary-driving turn to complete",
			() => (fixture.host.store.get(fixture.chatChannel) as ChatState).turns.length === 1,
		);

		const session = fixture.host.store.get(fixture.sessionChannel) as SessionState;
		const chat = fixture.host.store.get(fixture.chatChannel) as ChatState;
		assert.equal(session.chats[0]?.status, chat.status);
		assert.equal(session.chats[0]?.modifiedAt, chat.modifiedAt);
	});

	it("forwards steering text and images to the active backend", async () => {
		fixture.client.dispatch(fixture.chatChannel, {
			type: ActionType.ChatTurnStarted,
			turnId: "t-steering",
			startedAt: new Date().toISOString(),
			message: { text: "long running", origin: { kind: MessageKind.User } },
		});
		await eventually("the steerable prompt to reach the backend", () => backend.prompts.length === 1);

		fixture.client.dispatch(fixture.chatChannel, {
			type: ActionType.ChatPendingMessageSet,
			kind: PendingMessageKind.Steering,
			id: "steer-1",
			message: {
				text: "focus on tests",
				origin: { kind: MessageKind.User },
				attachments: [
					{ type: MessageAttachmentKind.Simple, label: "context", modelRepresentation: "steering context" },
					embeddedImage("steering.png"),
				],
			},
		});

		await eventually("the steering message to reach the backend", () => backend.steers.length === 1);
		assert.deepEqual(backend.steers, ["focus on tests\n\nsteering context"]);
		assert.deepEqual(backend.steeringImages[0], [{ type: "image", data: ONE_PIXEL_PNG, mimeType: "image/png" }]);
	});

	it("consumes a queued message as its own turn once the chat goes idle", async () => {
		// Queued messages never reach pi: the protocol's own state is the queue,
		// and the host starts a fresh turn for the head entry when idle.
		fixture.client.dispatch(fixture.chatChannel, {
			type: ActionType.ChatPendingMessageSet,
			kind: PendingMessageKind.Queued,
			id: "q-1",
			message: {
				text: "then do this",
				origin: { kind: MessageKind.User },
				attachments: [embeddedText("queued context", "queued.txt"), embeddedImage("queued.png")],
			},
		});

		await eventually("the queued prompt to reach the backend", () => backend.prompts.length === 1);

		const state = fixture.host.store.get(fixture.chatChannel) as ChatState;
		assert.equal(backend.prompts.at(-1), "then do this\n\nqueued context");
		assert.deepEqual(backend.promptImages.at(-1), [{ type: "image", data: ONE_PIXEL_PNG, mimeType: "image/png" }]);
		// The reducer removes the entry atomically with creating the turn, so a
		// client can never see it both queued and running.
		assert.equal(state.queuedMessages, undefined);
		assert.equal(state.turns.at(-1)?.state, TurnState.Complete);
	});

	it("holds a queued message until the active turn settles", async () => {
		fixture.client.dispatch(fixture.chatChannel, {
			type: ActionType.ChatTurnStarted,
			turnId: "t-blocking",
			startedAt: new Date().toISOString(),
			message: { text: "long running", origin: { kind: MessageKind.User } },
		});
		await eventually("the active prompt to reach the backend", () => backend.prompts.length === 1);

		fixture.client.dispatch(fixture.chatChannel, {
			type: ActionType.ChatPendingMessageSet,
			kind: PendingMessageKind.Queued,
			id: "q-after-active",
			message: { text: "run after", origin: { kind: MessageKind.User } },
		});
		await fixture.client.ping();

		const waiting = fixture.host.store.get(fixture.chatChannel) as ChatState;
		assert.equal(backend.prompts.length, 1, "queued message prompted before the active turn settled");
		assert.equal(waiting.activeTurn?.id, "t-blocking");
		assert.equal(waiting.queuedMessages?.[0]?.id, "q-after-active");

		backend.emit({ type: "agent_settled" } as AgentSessionEvent);
		await eventually("the queued message to start after settlement", () => backend.prompts.length === 2);

		const completed = fixture.host.store.get(fixture.chatChannel) as ChatState;
		assert.equal(backend.prompts.at(-1), "run after");
		assert.equal(completed.queuedMessages, undefined);
		assert.equal(completed.turns.at(-1)?.message.text, "run after");
		assert.equal(completed.turns.at(-1)?.state, TurnState.Complete);
	});

	it("shows steering pi injects as its own turn, with the client's message", async () => {
		await startLongRunningTurn("t-root");
		const message = {
			text: "focus on tests",
			origin: { kind: MessageKind.User },
			attachments: [embeddedText("steering context", "notes.txt")],
		};
		setPending(PendingMessageKind.Steering, "steer-1", message);
		await fixture.client.ping();

		emit(reply("working"));
		backend.injectSteering();

		// pi keeps only text, so the turn has to come from the pending entry.
		assert.deepEqual(chatState().activeTurn?.message, message);
		assert.equal(chatState().queuedMessages, undefined);
	});

	it("gives each steering message pi injects its own turn, in order, before the queue", async () => {
		await startLongRunningTurn("t-steered");
		setPending(PendingMessageKind.Steering, "steer-a", "first steer");
		setPending(PendingMessageKind.Steering, "steer-b", "second steer");
		setPending(PendingMessageKind.Queued, "q-next", "queued next");
		await fixture.client.ping();

		// One injection per model call: pi's default `steeringMode`.
		emit(reply("working"));
		backend.injectSteering();
		emit(reply("first answer"));
		backend.injectSteering();
		emit([...reply("second answer"), agentEvent({ type: "agent_settled" })]);

		const chat = await untilIdle(4);
		assert.deepEqual(
			chat.turns.map((turn) => turn.message.text),
			["long running", "first steer", "second steer", "queued next"],
		);
		assert.deepEqual(backend.prompts, ["long running", "queued next"]);
	});

	it("runs steering pi did not inject next, ahead of the queue", async () => {
		await startLongRunningTurn("t-late");
		setPending(PendingMessageKind.Queued, "queued", "queued after");
		setPending(PendingMessageKind.Steering, "late", "too late");
		await fixture.client.ping();

		emit([agentEvent({ type: "agent_settled" })]);

		await untilIdle(3);
		assert.deepEqual(backend.prompts, ["long running", "too late", "queued after"]);
		assert.deepEqual(backend.steeringQueue, [], "pi must not deliver it again");
		assert.equal(backend.steeringSignals[0]?.aborted, true, "steering still on its way to pi must stop with the run");
	});

	it("runs steering sent while idle as a turn of its own", async () => {
		setPending(PendingMessageKind.Steering, "idle", "steer while idle");

		await untilIdle(1);
		assert.deepEqual(backend.prompts, ["steer while idle"]);
		assert.deepEqual(backend.steers, []);
	});

	it("keeps steering pi has: a repeat is ignored, a change or withdrawal refused", async () => {
		await startLongRunningTurn("t-held");
		const message = { text: "keep going", origin: { kind: MessageKind.User } };
		setPending(PendingMessageKind.Steering, "held", message);
		setPending(PendingMessageKind.Steering, "held", message);
		setPending(PendingMessageKind.Steering, "held", "something else");
		setPending(PendingMessageKind.Queued, "held", message);
		fixture.client.dispatch(fixture.chatChannel, {
			type: ActionType.ChatPendingMessageRemoved,
			kind: PendingMessageKind.Steering,
			id: "held",
		});
		await fixture.client.ping();

		assert.deepEqual(backend.steers, ["keep going"]);
		assert.deepEqual(chatState().queuedMessages, [{ id: "held", kind: PendingMessageKind.Steering, message }]);
	});

	it("runs steering pi will not take after the turn, editable until then", async () => {
		await startLongRunningTurn("t-refused");
		backend.steerOutcome = new Error('Extension command "/review" cannot be queued.');
		setPending(PendingMessageKind.Steering, "refused", "/review");
		await fixture.client.ping();
		setPending(PendingMessageKind.Steering, "refused", "/review src");
		await fixture.client.ping();

		emit([agentEvent({ type: "agent_settled" })]);

		await untilIdle(2);
		assert.deepEqual(backend.prompts, ["long running", "/review src"]);
	});

	it("drops steering an extension handled instead of pi", async () => {
		await startLongRunningTurn("t-handled");
		backend.steerOutcome = "handled";
		setPending(PendingMessageKind.Steering, "handled", "handled elsewhere");
		await fixture.client.ping();
		assert.deepEqual(backend.steers, ["handled elsewhere"]);
		assert.equal(chatState().queuedMessages, undefined);

		emit([agentEvent({ type: "agent_settled" })]);

		await untilIdle(1);
		assert.deepEqual(backend.prompts, ["long running"]);
	});

	it("runs a steered /compact only after the current turn, never as model input", async () => {
		await startLongRunningTurn("first");
		setPending(PendingMessageKind.Steering, "compact", "/compact keep the test results");
		await fixture.client.ping();
		assert.deepEqual(backend.steers, []);
		assert.deepEqual(backend.compactions, []);

		emit([agentEvent({ type: "agent_settled" })]);

		const state = await untilIdle(2);
		assert.deepEqual(backend.prompts, ["long running"]);
		assert.deepEqual(backend.compactions, ["keep the test results"]);
		assert.deepEqual(state.turns[1]?.responseParts, [compactionNotification()]);
	});

	it("keeps steering sent during a /compact editable and runs it after", async () => {
		const compaction = Promise.withResolvers<void>();
		backend.compactionGate = compaction.promise;
		fixture.client.dispatch(fixture.chatChannel, userTurnStarted("compact", "/compact", new Date().toISOString()));
		await eventually("the compaction to start", () => backend.compactions.length === 1);
		setPending(PendingMessageKind.Steering, "during", "first draft");
		await fixture.client.ping();
		setPending(PendingMessageKind.Steering, "during", "after the compaction");
		await fixture.client.ping();
		assert.deepEqual(backend.steers, []);

		compaction.resolve();

		await untilIdle(2);
		assert.deepEqual(backend.prompts, ["after the compaction"]);
	});

	it("compacts when /compact is picked from completions, keeping its chip on the turn", async () => {
		const [completion] = slashCommandItems({ end: 4, query: "com" }, [], []);
		const attachment = must(completion?.attachment);
		const message: Message = {
			text: `${completion?.insertText}keep the test plan`,
			origin: { kind: MessageKind.User },
			// The client places the chip over the command it inserted.
			attachments: [
				{ ...attachment, range: { start: { line: 0, character: 0 }, end: { line: 0, character: "/compact".length } } },
			],
		};
		fixture.client.dispatch(fixture.chatChannel, {
			type: ActionType.ChatTurnStarted,
			turnId: "picked",
			startedAt: new Date().toISOString(),
			message,
		});
		const state = await untilIdle(1);

		assert.deepEqual(backend.compactions, ["keep the test plan"]);
		assert.deepEqual(backend.prompts, []);
		assert.deepEqual(state.turns[0]?.message.attachments, message.attachments);
		assert.deepEqual(state.turns[0]?.responseParts, [compactionNotification()]);
	});

	it("leaves pending input to the user after a failed turn", async () => {
		await startLongRunningTurn("t-fails");
		setPending(PendingMessageKind.Queued, "after-error", "not yet");
		setPending(PendingMessageKind.Steering, "steer-after-error", "nor this");
		await fixture.client.ping();

		emit([
			agentEvent({ type: "message_start", message: { role: "assistant" } }),
			agentEvent({ type: "message_end", message: { role: "assistant", stopReason: "error", errorMessage: "down" } }),
			agentEvent({ type: "agent_settled" }),
		]);

		const chat = await untilIdle(1);
		assert.equal(chat.turns[0]?.state, TurnState.Error);
		assert.deepEqual(backend.prompts, ["long running"]);
		assert.deepEqual(
			chat.queuedMessages?.map(({ id, kind }) => ({ id, kind })),
			[
				{ id: "after-error", kind: PendingMessageKind.Queued },
				{ id: "steer-after-error", kind: PendingMessageKind.Steering },
			],
		);
		assert.deepEqual(backend.steeringQueue, []);

		// pi no longer has the steering, so the user may withdraw it.
		fixture.client.dispatch(fixture.chatChannel, {
			type: ActionType.ChatPendingMessageRemoved,
			kind: PendingMessageKind.Steering,
			id: "steer-after-error",
		});
		await fixture.client.ping();
		assert.deepEqual(
			chatState().queuedMessages?.map((entry) => entry.id),
			["after-error"],
		);
	});

	it("does not start a prompt cancelled during model selection", async () => {
		let releaseSelection!: () => void;
		backend.selectionGate = new Promise<void>((resolve) => {
			releaseSelection = resolve;
		});
		try {
			fixture.client.dispatch(fixture.chatChannel, {
				type: ActionType.ChatTurnStarted,
				turnId: "t-select-cancel",
				startedAt: new Date().toISOString(),
				message: {
					text: "do not run",
					origin: { kind: MessageKind.User },
					model: { id: "pi/test-model" },
				},
			});
			await eventually("model selection to start", () => backend.selections === 1);
			fixture.client.dispatch(fixture.chatChannel, {
				type: ActionType.ChatTurnCancelled,
				turnId: "t-select-cancel",
				duration: 0,
			});
			await eventually("preflight cancellation to reach the backend", () => backend.aborts === 1);
			fixture.client.dispatch(fixture.chatChannel, {
				type: ActionType.ChatTurnStarted,
				turnId: "t-after-select-cancel",
				startedAt: new Date().toISOString(),
				message: { text: "run after selection cancellation", origin: { kind: MessageKind.User } },
			});
			await fixture.client.ping();
			assert.equal(backend.promptCalls, 0, "the next turn must wait for the cancelled one to settle");

			releaseSelection();
			const completed = await untilIdle(2);
			assert.deepEqual(backend.prompts, ["run after selection cancellation"]);
			assert.deepEqual(completed.turns.map(turnShape), [
				{ id: "t-select-cancel", text: "do not run", state: TurnState.Cancelled },
				{
					id: "t-after-select-cancel",
					text: "run after selection cancellation",
					state: TurnState.Complete,
				},
			]);

			const before = completed.turns.map((turn) => turn.id);
			fixture.client.dispatch(fixture.chatChannel, {
				type: ActionType.ChatTruncated,
				turnId: "t-select-cancel",
			});
			await fixture.client.ping();
			assert.deepEqual(
				(fixture.host.store.get(fixture.chatChannel) as ChatState).turns.map((turn) => turn.id),
				before,
				"a turn cancelled before persistence must not acquire a truncation anchor",
			);
		} finally {
			releaseSelection();
		}
	});

	it("does not run a prompt cancelled during backend preflight", async () => {
		let releasePreflight!: () => void;
		backend.promptGate = new Promise<void>((resolve) => {
			releasePreflight = resolve;
		});
		try {
			fixture.client.dispatch(fixture.chatChannel, {
				type: ActionType.ChatTurnStarted,
				turnId: "t-preflight-cancel",
				startedAt: new Date().toISOString(),
				message: {
					text: "do not run",
					origin: { kind: MessageKind.User },
					attachments: [embeddedImage()],
				},
			});
			await eventually("backend preflight to start", () => backend.promptCalls === 1);
			fixture.client.dispatch(fixture.chatChannel, {
				type: ActionType.ChatTurnCancelled,
				turnId: "t-preflight-cancel",
				duration: 0,
			});
			await eventually("preflight cancellation to reach the backend", () => backend.aborts === 1);
			fixture.client.dispatch(fixture.chatChannel, {
				type: ActionType.ChatTurnStarted,
				turnId: "t-after-preflight-cancel",
				startedAt: new Date().toISOString(),
				message: { text: "run after image preflight", origin: { kind: MessageKind.User } },
			});
			await fixture.client.ping();
			assert.equal(backend.promptCalls, 1, "the next turn must wait for the cancelled one to settle");

			releasePreflight();
			const completed = await untilIdle(2);
			assert.deepEqual(backend.prompts, ["run after image preflight"]);
			assert.deepEqual(completed.turns.map(turnShape), [
				{ id: "t-preflight-cancel", text: "do not run", state: TurnState.Cancelled },
				{
					id: "t-after-preflight-cancel",
					text: "run after image preflight",
					state: TurnState.Complete,
				},
			]);
		} finally {
			releasePreflight();
		}
	});

	it("anchors a cancelled turn and leaves pending input waiting", async () => {
		await startLongRunningTurn("t-cancel");
		const live = must(fixture.sessions.get(fixture.sessionChannel));
		// AgentSession notifies listeners, then records the same user message.
		const userMessage = { role: "user", content: "long running", timestamp: 0 } as const;
		backend.emit({ type: "message_start", message: userMessage } as AgentSessionEvent);
		backend.emit({ type: "message_end", message: userMessage } as AgentSessionEvent);
		live.sessionManager.appendMessage(userMessage);
		const abortedEntry = live.sessionManager.appendMessage(
			fauxAssistantMessage([], { stopReason: "aborted", timestamp: 0 }),
		);
		setPending(PendingMessageKind.Queued, "queued", "run later");
		setPending(PendingMessageKind.Steering, "steering", "steer later");
		await fixture.client.ping();

		fixture.client.dispatch(fixture.chatChannel, {
			type: ActionType.ChatTurnCancelled,
			turnId: "t-cancel",
			duration: 0,
		});

		await eventually("the cancelled turn to anchor", () => live.turnAnchors.get("t-cancel") === abortedEntry);
		const chat = chatState();
		assert.equal(chat.activeTurn, undefined);
		assert.equal(chat.turns.at(-1)?.state, TurnState.Cancelled);
		assert.deepEqual(
			chat.queuedMessages?.map(({ id, kind }) => ({ id, kind })),
			[
				{ id: "queued", kind: PendingMessageKind.Queued },
				{ id: "steering", kind: PendingMessageKind.Steering },
			],
		);
		assert.deepEqual(backend.prompts, ["long running"]);
		assert.deepEqual(backend.steeringQueue, []);
	});
});

/** A registry on a host of its own, for tests that bring their own backend. */
function startRegistry(t: TestContext, createBackend: BackendFactory): { host: AhpHost; sessions: SessionRegistry } {
	const metadataDir = mkdtempSync(join(tmpdir(), "pi-ahp-registry-metadata-"));
	t.after(() => rmSync(metadataDir, { recursive: true, force: true }));
	const host = new AhpHost();
	installRootChannel(host, []);
	const sessions = new SessionRegistry({
		host,
		metadata: new MetadataStore(metadataDir),
		createSessionManager: inMemorySessionManagerFactory,
		createBackend,
	});
	return { host, sessions };
}

describe("chat driver — backend start", () => {
	it("starts the backend once the driver listens, and is ready only after", async (t) => {
		const calls: string[] = [];
		const started = Promise.withResolvers<void>();
		const { host, sessions } = startRegistry(t, () =>
			stubBackend({
				subscribe: () => {
					calls.push("subscribe");
					return () => {};
				},
				start: async () => {
					calls.push("start");
					await started.promise;
				},
			}),
		);

		const uri = sessionUri(randomUUID());
		await sessions.create({ channel: uri });
		await eventually("the backend to start", () => calls.length === 2);

		assert.deepEqual(calls, ["subscribe", "start"]);
		assert.equal((host.store.get(uri) as SessionState).lifecycle, SessionLifecycle.Creating);
		started.resolve();
		await eventually(
			"the session to be ready",
			() => (host.store.get(uri) as SessionState).lifecycle === SessionLifecycle.Ready,
		);
	});
});

describe("chat driver — backend failure", () => {
	it("closes a backend that fails to start and marks the session failed", async (t) => {
		let disposed = 0;
		const { host, sessions } = startRegistry(t, () =>
			stubBackend({
				start: async () => {
					throw new Error("an extension failed");
				},
				dispose: async () => {
					disposed += 1;
				},
			}),
		);

		const uri = sessionUri(randomUUID());
		await sessions.create({ channel: uri });
		await eventually(
			"backend startup failure to reach session state",
			() => (host.store.get(uri) as SessionState).lifecycle !== SessionLifecycle.Creating,
		);

		const state = host.store.get(uri) as SessionState;
		assert.deepEqual(
			{ lifecycle: state.lifecycle, error: state.creationError?.message, disposed },
			{ lifecycle: SessionLifecycle.Failed, error: "an extension failed", disposed: 1 },
		);
	});

	it("marks the session failed when the backend cannot start", async (t) => {
		const { host, sessions } = startRegistry(t, () => {
			throw new Error("no credentials");
		});

		const uri = sessionUri(randomUUID());
		await sessions.create({ channel: uri });
		await eventually(
			"backend startup failure to reach session state",
			() => (host.store.get(uri) as SessionState).lifecycle !== SessionLifecycle.Creating,
		);

		const state = host.store.get(uri) as SessionState;
		assert.deepEqual(
			{ lifecycle: state.lifecycle, error: state.creationError?.message },
			{ lifecycle: SessionLifecycle.Failed, error: "no credentials" },
		);
	});

	it("closes the turn when prompt() rejects before any agent event", async (t) => {
		const { host, sessions } = startRegistry(t, () =>
			stubBackend({ prompt: () => Promise.reject(new Error("model unavailable")) }),
		);
		host.serve({
			sessions: {
				create: (params) => sessions.create(params),
				dispose: (channel) => sessions.dispose(channel),
			},
		});

		const server = await serveWebSocket(host, { host: "127.0.0.1", port: 0 });
		const client = new Client(await WebSocketTransport.connect(`ws://127.0.0.1:${server.port}`));
		client.connect();
		await client.initialize({ clientId: "failing-client", protocolVersions: SUPPORTED_PROTOCOL_VERSIONS });

		try {
			const id = randomUUID();
			const session = sessionUri(id);
			const chat = chatUri(id);
			await client.request("createSession", { channel: session });
			await client.subscribe(chat);

			// Dispatched through the wire so the reducer creates the active turn
			// before the side effect runs — the same ordering production relies on.
			client.dispatch(chat, {
				type: ActionType.ChatTurnStarted,
				turnId: "t1",
				startedAt: new Date().toISOString(),
				message: { text: "hi", origin: { kind: MessageKind.User } },
			});

			// Nothing will ever emit `agent_settled`, so without explicit handling
			// the turn would stay active and the session stuck at InProgress.
			await eventually(
				"the rejected prompt to close its turn",
				() => (host.store.get(chat) as ChatState).turns.length === 1,
			);
			const state = host.store.get(chat) as ChatState;
			assert.equal(state.activeTurn, undefined);
			assert.equal(state.turns[0]?.state, TurnState.Error);
			assert.match(turnError(state.turns[0])?.message ?? "", /model unavailable/);
			assert.equal((host.store.get(session) as SessionState).chats[0]?.status, state.status);
			assert.equal(sessions.catalogueOverrides()[0]?.summary.status, state.status);
		} finally {
			await client.shutdown();
			await server.close();
		}
	});
});

describe("chat driver — prompt settlement", () => {
	it("completes a prompt handled without an agent run", async (t) => {
		const sessionId = randomUUID();
		const chat = chatUri(sessionId);
		const host = new AhpHost();
		host.store.create(chat, initialChatState(chat, "Test chat"));
		const driver = new ChatDriver({ host, sessionId, chatChannel: chat, backend: stubBackend() });
		t.after(() => driver.dispose());
		const started = userTurnStarted("handled", "/command", new Date().toISOString());
		host.dispatchServerAction(chat, started);
		driver.handleClientAction(chat, started);

		await eventually("the handled prompt to close", () => (host.store.get(chat) as ChatState).turns.length === 1);
		assert.equal((host.store.get(chat) as ChatState).turns[0]?.state, TurnState.Complete);
	});

	it("closes injected turns separately and records both turn IDs", async (t) => {
		const sessionId = randomUUID();
		const chat = chatUri(sessionId);
		const host = new AhpHost();
		host.store.create(chat, initialChatState(chat, "Test chat"));
		const anchors: string[] = [];
		let notify!: (event: AgentSessionEvent) => void;
		const backend = stubBackend({
			subscribe: (listener) => {
				notify = listener;
				return () => undefined;
			},
			prompt: async () => {
				for (const event of [
					{ type: "message_start", message: { role: "user", content: "first" } },
					{ type: "message_end", message: { role: "user" } },
					{ type: "message_start", message: { role: "assistant" } },
					{ type: "message_end", message: { role: "assistant", stopReason: "error", errorMessage: "old" } },
					{ type: "message_start", message: { role: "user", content: "try again" } },
					{ type: "message_end", message: { role: "user" } },
					{ type: "message_start", message: { role: "assistant" } },
					{ type: "message_end", message: { role: "assistant", stopReason: "stop" } },
					{ type: "agent_settled" },
				])
					notify(event as AgentSessionEvent);
			},
		});
		const driver = new ChatDriver({
			host,
			sessionId,
			chatChannel: chat,
			backend,
			recordTurnAnchor: (id) => anchors.push(id),
		});
		t.after(() => driver.dispose());
		const started = userTurnStarted("initial", "first", new Date().toISOString());
		host.dispatchServerAction(chat, started);
		driver.handleClientAction(chat, started);

		await eventually("both injected turns to finish", () => (host.store.get(chat) as ChatState).turns.length === 2);
		assert.deepEqual(
			(host.store.get(chat) as ChatState).turns.map((turn) => turn.state),
			[TurnState.Error, TurnState.Complete],
		);
		assert.deepEqual(anchors, ["initial", "initial#1"]);
	});

	/**
	 * A driver whose pi runs `ls` in bash, emitting `events` once the command
	 * has started and settling its prompt once `running` does; the actions
	 * committed to the command's terminal and call; and each terminal the call
	 * pointed to, with whether it was there to subscribe to.
	 */
	function shellDriver(t: TestContext, events: readonly Record<string, unknown>[], running = Promise.resolve()) {
		const sessionId = randomUUID();
		// The chat is named apart from its session, so neither stands in for the other.
		const chat = chatUri(randomUUID());
		const terminal = toolTerminalUri(sessionId, "call-1");
		const host = new AhpHost();
		host.store.create(chat, initialChatState(chat, "Test chat"));
		const committed: string[] = [];
		const pointedTo: Array<{ resource: URI; live: boolean }> = [];
		host.onActionCommitted((channel, action) => {
			if (channel === terminal || action.type.startsWith("chat/toolCall")) committed.push(action.type);
			if (action.type !== ActionType.ChatToolCallContentChanged) return;
			for (const block of action.content) {
				if (block.type === ToolResultContentType.Terminal) {
					pointedTo.push({ resource: block.resource, live: host.store.has(block.resource) });
				}
			}
		});
		let notify!: (event: AgentSessionEvent) => void;
		const backend = stubBackend({
			subscribe: (listener) => {
				notify = listener;
				return () => undefined;
			},
			prompt: async () => {
				const call = { id: "call-1", name: "bash", arguments: { command: "ls" } };
				for (const event of [
					{ type: "agent_start" },
					{ type: "message_start", message: { role: "assistant" } },
					{
						type: "message_update",
						assistantMessageEvent: {
							type: "toolcall_start",
							contentIndex: 0,
							partial: { content: [{ type: "toolCall", id: call.id, name: call.name }] },
						},
					},
					{ type: "message_update", assistantMessageEvent: { type: "toolcall_end", contentIndex: 0, toolCall: call } },
					{ type: "message_end", message: { role: "assistant", stopReason: "toolUse" } },
					{ type: "tool_execution_start", toolCallId: "call-1", toolName: "bash", args: call.arguments },
					...events,
				])
					notify(event as AgentSessionEvent);
				await running;
			},
		});
		const driver = new ChatDriver({ host, sessionId, chatChannel: chat, backend });
		t.after(() => driver.dispose());
		const started = userTurnStarted("shell", "list", new Date().toISOString());
		host.dispatchServerAction(chat, started);
		driver.handleClientAction(chat, started);
		return { host, chat, terminal, driver, committed, pointedTo };
	}

	it("exits a shell command's terminal before its call completes, and drops it with the turn", async (t) => {
		const result = { content: [{ type: "text", text: "a" }] };
		const { host, chat, terminal, committed, pointedTo } = shellDriver(t, [
			{ type: "tool_execution_update", toolCallId: "call-1", toolName: "bash", partialResult: result },
			{ type: "tool_execution_end", toolCallId: "call-1", toolName: "bash", result, isError: false },
			{ type: "agent_settled" },
		]);

		await eventually("the turn to finish", () => (host.store.get(chat) as ChatState).turns.length === 1);
		assert.deepEqual(committed, [
			ActionType.ChatToolCallStart,
			ActionType.ChatToolCallReady,
			ActionType.ChatToolCallContentChanged,
			ActionType.TerminalData,
			ActionType.TerminalExited,
			ActionType.ChatToolCallComplete,
		]);
		assert.deepEqual(pointedTo, [{ resource: terminal, live: true }]);
		assert.equal(host.store.has(terminal), false);
	});

	it("exits a running shell command's terminal, and drops it, when the driver goes", async (t) => {
		const partialResult = { content: [{ type: "text", text: "a" }] };
		const { host, terminal, driver, committed } = shellDriver(
			t,
			[{ type: "tool_execution_update", toolCallId: "call-1", toolName: "bash", partialResult }],
			// The command never finishes.
			new Promise(() => undefined),
		);
		await eventually("the command to write", () => committed.includes(ActionType.TerminalData));

		await driver.dispose();
		assert.deepEqual(committed, [
			ActionType.ChatToolCallStart,
			ActionType.ChatToolCallReady,
			ActionType.ChatToolCallContentChanged,
			ActionType.TerminalData,
			ActionType.TerminalExited,
		]);
		assert.equal(host.store.has(terminal), false);
	});

	it("uses a rejected prompt even if Pi already emitted agent_settled", async (t) => {
		const sessionId = randomUUID();
		const chat = chatUri(sessionId);
		const host = new AhpHost();
		host.store.create(chat, initialChatState(chat, "Test chat"));
		let notify!: (event: AgentSessionEvent) => void;
		const backend = stubBackend({
			subscribe: (listener) => {
				notify = listener;
				return () => undefined;
			},
			prompt: async () => {
				notify({ type: "agent_settled", aborted: false });
				throw new Error("prompt failed after settlement");
			},
		});
		const driver = new ChatDriver({ host, sessionId, chatChannel: chat, backend });
		t.after(() => driver.dispose());
		const started = userTurnStarted("settled-rejection", "hello", new Date().toISOString());
		host.dispatchServerAction(chat, started);
		driver.handleClientAction(chat, started);

		await eventually("the rejected prompt to close", () => (host.store.get(chat) as ChatState).turns.length === 1);
		const turn = (host.store.get(chat) as ChatState).turns[0];
		assert.equal(turn?.state, TurnState.Error);
		assert.match(turnError(turn)?.message ?? "", /prompt failed after settlement/);
	});

	it("keeps streamed state active until prompt() resolves", async (t) => {
		const sessionId = randomUUID();
		const chat = chatUri(sessionId);
		const host = new AhpHost();
		host.store.create(chat, initialChatState(chat, "Test chat"));
		let notify!: (event: AgentSessionEvent) => void;
		let release!: () => void;
		const backend = stubBackend({
			subscribe: (listener) => {
				notify = listener;
				return () => undefined;
			},
			prompt: async () => {
				notify({ type: "agent_settled", aborted: false });
				await new Promise<void>((resolve) => {
					release = resolve;
				});
			},
			abort: async () => release?.(),
		});
		const driver = new ChatDriver({ host, sessionId, chatChannel: chat, backend });
		t.after(() => driver.dispose());
		const started = userTurnStarted("pending-promise", "hello", new Date().toISOString());
		host.dispatchServerAction(chat, started);
		driver.handleClientAction(chat, started);

		await eventually("the backend to emit settlement", () => release !== undefined);
		assert.equal((host.store.get(chat) as ChatState).activeTurn?.id, "pending-promise");
		assert.equal((host.store.get(chat) as ChatState).turns.length, 0);
		release();
		await eventually("the promise to close the turn", () => (host.store.get(chat) as ChatState).turns.length === 1);
		assert.equal((host.store.get(chat) as ChatState).turns[0]?.state, TurnState.Complete);
	});
});

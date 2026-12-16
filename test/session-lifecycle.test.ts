/**
 * Session lifecycle: create, ready, dispose, and the catalogue notifications
 * that keep every client's session list current.
 *
 * @see https://microsoft.github.io/agent-host-protocol/specification/session-channel
 */

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import {
	type ActionEnvelope,
	ActionType,
	type ChatState,
	CustomizationEnablementKind,
	JsonRpcErrorCodes,
	MessageAttachmentKind,
	MessageKind,
	SessionLifecycle,
	type SessionState,
	type SessionSummary,
	SUPPORTED_PROTOCOL_VERSIONS,
} from "@microsoft/agent-host-protocol";
import { type AhpClient, RpcError, type Subscription } from "@microsoft/agent-host-protocol/client";
import { chatUri, ROOT_CHANNEL, sessionUri } from "../src/core/channels.ts";
import { pathToFileUri } from "../src/core/uri.ts";
import { customizationsOf, type PiResources } from "../src/pi/customizations.ts";
import { PI_PROVIDER } from "../src/pi/provider.ts";
import { type Harness, nextClientId, startHarness } from "./harness.ts";
import { prompt } from "./support/pi-resources.ts";
import { assertValid } from "./support/schema.ts";
import { stubBackend } from "./support/stub-backend.ts";

async function nextEvent(
	subscription: Subscription,
	predicate: (event: { type: string }) => boolean,
	timeoutMs = 2_000,
): Promise<{ type: string; params: unknown }> {
	const timer = new Promise<never>((_, reject) => {
		const handle = setTimeout(() => reject(new Error("timed out waiting for an event")), timeoutMs);
		handle.unref?.();
	});
	const next = (async () => {
		for await (const event of subscription) {
			if (predicate(event)) {
				return event as { type: string; params: unknown };
			}
		}
		throw new Error("subscription ended early");
	})();
	return Promise.race([next, timer]);
}

describe("session lifecycle", () => {
	let harness: Harness;
	let workspace: string;

	before(async () => {
		workspace = mkdtempSync(join(tmpdir(), "pi-ahp-session-"));
		harness = await startHarness({ sessions: true, workingDirectory: workspace });
	});

	after(async () => {
		await harness.dispose();
		rmSync(workspace, { recursive: true, force: true });
	});

	async function initialized(
		subscriptions: string[] = [ROOT_CHANNEL],
		clientInfo?: { name: string },
	): Promise<AhpClient> {
		const client = await harness.connect();
		await client.initialize({
			clientId: nextClientId(),
			protocolVersions: SUPPORTED_PROTOCOL_VERSIONS,
			initialSubscriptions: subscriptions,
			...(clientInfo ? { clientInfo } : {}),
		});
		return client;
	}

	it("creates a session at the client-chosen URI and reports it ready", async () => {
		const client = await initialized();
		const uri = sessionUri(randomUUID());

		await client.request("createSession", { channel: uri, provider: PI_PROVIDER });

		const { result } = await client.subscribe(uri);
		const state = result.snapshot?.state as SessionState;
		assert.equal(state.provider, PI_PROVIDER);
		// Creation is asynchronous in the protocol, but this storage-only fixture
		// has no backend to start, so readiness is immediate.
		assert.equal(state.lifecycle, SessionLifecycle.Ready);
		assert.deepEqual(state.workingDirectories, [`file://${workspace}`]);
		// Every session gets exactly one chat, and it is the default. The agent
		// declares no `multipleChats` capability, which is what tells a client not
		// to call `createChat`.
		assert.equal(state.chats.length, 1);
		assert.equal(state.defaultChat, state.chats[0]?.resource);
		assertValid("state", "SessionState", state);
	});

	it("uses the first user message as an unnamed session's display title", async () => {
		const client = await initialized();
		const id = randomUUID();
		const uri = sessionUri(id);
		const chat = chatUri(id);
		await client.request("createSession", { channel: uri });
		await client.subscribe(uri);
		await client.subscribe(chat);
		const events = client.attachSubscription(uri);

		client.dispatch(chat, {
			type: ActionType.ChatTurnStarted,
			turnId: "title-turn",
			startedAt: new Date().toISOString(),
			message: {
				text: "  Review\n   auth handling  ",
				origin: { kind: MessageKind.User },
				attachments: [
					{
						type: MessageAttachmentKind.EmbeddedResource,
						label: "context.txt",
						contentType: "text/plain",
						data: Buffer.from("attachment text is not a session title").toString("base64"),
					},
				],
			},
		});
		const event = await nextEvent(events, (candidate) => {
			if (candidate.type !== "action") return false;
			return (candidate as { params?: ActionEnvelope }).params?.action.type === ActionType.SessionTitleChanged;
		});
		await client.ping();

		const envelope = event.params as ActionEnvelope;
		assert.deepEqual(envelope.action, { type: ActionType.SessionTitleChanged, title: "Review auth handling" });
		assert.equal(envelope.origin, undefined);
		const session = harness.host.store.get(uri) as SessionState;
		assert.equal(session.title, "Review auth handling");
		assert.equal(session.chats[0]?.title, "Review auth handling");
		assert.equal((harness.host.store.get(chat) as ChatState).title, "Review auth handling");
		assert.equal(harness.sessions?.get(uri)?.sessionManager.getSessionName(), undefined);
		const listed = await client.request("listSessions", { channel: ROOT_CHANNEL });
		assert.equal(listed.items.find((item) => item.resource === uri)?.title, "Review auth handling");
	});

	it("uses pi's session id as the URI's uuid", async () => {
		const client = await initialized();
		const id = randomUUID();
		await client.request("createSession", { channel: sessionUri(id) });

		const live = harness.sessions?.get(sessionUri(id));
		assert.ok(live);
		// One identity space, so no persistent uuid → session-file mapping.
		assert.equal(live.sessionId, id);
		assert.equal(live.sessionManager.getSessionId(), id);
	});

	// VS Code keeps the first URI it is told for a session, so the announcement
	// must match the one it created (Qusic/pi-ahp#7).
	for (const [name, clientInfo] of [
		["a client", undefined],
		["VS Code", { name: "vscode-editor-window" }],
	] as const) {
		it(`announces the new session on the root channel to ${name} at the URI it created`, async () => {
			const client = await initialized([ROOT_CHANNEL], clientInfo);
			const rootSubscription = client.attachSubscription(ROOT_CHANNEL);
			const id = randomUUID();
			const uri = sessionUri(id);

			await client.request("createSession", { channel: uri });

			const event = await nextEvent(rootSubscription, (candidate) => candidate.type === "sessionAdded");
			const params = event.params as { summary: SessionSummary };
			assert.equal(params.summary.resource, uri);
			assert.equal(params.summary.defaultChat, chatUri(id));
			assert.deepEqual(params.summary.chats, [{ resource: chatUri(id), title: params.summary.title }]);
			assertValid("state", "SessionSummary", params.summary);
		});
	}

	it("rejects a duplicate session URI with SessionAlreadyExists", async () => {
		const client = await initialized();
		const uri = sessionUri(randomUUID());
		await client.request("createSession", { channel: uri });

		const error = await client.request("createSession", { channel: uri }).then(
			() => undefined,
			(reason: unknown) => reason,
		);

		assert.ok(error instanceof RpcError);
		assert.equal(error.code, -32003);
	});

	it("rejects an unknown provider with ProviderNotFound", async () => {
		const client = await initialized();
		const error = await client.request("createSession", { channel: sessionUri(randomUUID()), provider: "claude" }).then(
			() => undefined,
			(reason: unknown) => reason,
		);

		assert.ok(error instanceof RpcError);
		assert.equal(error.code, -32002);
	});

	it("honours a client-supplied working directory", async () => {
		const client = await initialized();
		const other = mkdtempSync(join(tmpdir(), "pi ahp cwd-"));
		try {
			const uri = sessionUri(randomUUID());
			const workingDirectory = pathToFileUri(other);
			await client.request("createSession", { channel: uri, workingDirectories: [workingDirectory] });

			const state = harness.host.store.get(uri) as SessionState;
			assert.deepEqual(state.workingDirectories, [workingDirectory]);
		} finally {
			rmSync(other, { recursive: true, force: true });
		}
	});

	it("tracks the active session count in root state", async () => {
		const client = await initialized();
		const before = (harness.host.store.get(ROOT_CHANNEL) as { activeSessions?: number }).activeSessions ?? 0;

		await client.request("createSession", { channel: sessionUri(randomUUID()) });

		const after = (harness.host.store.get(ROOT_CHANNEL) as { activeSessions?: number }).activeSessions ?? 0;
		assert.equal(after, before + 1);
	});

	it("disposes a session, drops its channel, and announces the removal", async () => {
		const client = await initialized();
		const rootSubscription = client.attachSubscription(ROOT_CHANNEL);
		const id = randomUUID();
		const uri = sessionUri(id);
		const chat = chatUri(id);
		await client.request("createSession", { channel: uri });
		await client.subscribe(uri);
		await client.subscribe(chat);
		assert.ok(harness.host.store.has(uri));
		assert.equal(harness.host.subscriberCount(uri), 1);
		assert.equal(harness.host.subscriberCount(chat), 1);

		await client.request("disposeSession", { channel: uri });

		const event = await nextEvent(rootSubscription, (candidate) => candidate.type === "sessionRemoved");
		assert.equal((event.params as { session: string }).session, uri);
		assert.equal(harness.host.store.has(uri), false);
		assert.equal(harness.sessions?.get(uri), undefined);
		assert.equal(harness.host.subscriberCount(uri), 0);
		assert.equal(harness.host.subscriberCount(chat), 0);
	});

	it("does not let session disposal target another channel kind", async () => {
		const client = await initialized();
		await assert.rejects(
			client.request("disposeSession", { channel: ROOT_CHANNEL }),
			(error: unknown) => error instanceof RpcError && error.code === JsonRpcErrorCodes.InvalidParams,
		);
		assert.equal(harness.host.store.has(ROOT_CHANNEL), true);
	});

	it("rejects disposing a session that does not exist", async () => {
		const client = await initialized();
		const error = await client.request("disposeSession", { channel: sessionUri("nope") }).then(
			() => undefined,
			(reason: unknown) => reason,
		);

		assert.ok(error instanceof RpcError);
		assert.equal(error.code, -32001);
	});

	it("accepts session/titleChanged from a client", async () => {
		const client = await initialized();
		const uri = sessionUri(randomUUID());
		await client.request("createSession", { channel: uri });
		await client.subscribe(uri);

		client.dispatch(uri, { type: ActionType.SessionTitleChanged, title: "Refactor auth" });

		// Wait for the echo so the reducer has run before asserting.
		const subscription = client.attachSubscription(uri);
		await nextEvent(subscription, (candidate) => candidate.type === "action");
		assert.equal((harness.host.store.get(uri) as SessionState).title, "Refactor auth");
	});

	it("applies VS Code's chat-addressed rename to the owning session", async () => {
		const client = await harness.connect();
		await client.request("initialize", {
			channel: ROOT_CHANNEL,
			clientId: nextClientId(),
			protocolVersions: [...SUPPORTED_PROTOCOL_VERSIONS],
			clientInfo: { name: "vscode-editor-window" },
		});
		const id = randomUUID();
		await client.request("createSession", { channel: sessionUri(id) });

		client.dispatch(chatUri(id), { type: ActionType.SessionTitleChanged, title: "Renamed from VS Code" });
		await client.ping();

		assert.equal((harness.host.store.get(sessionUri(id)) as SessionState).title, "Renamed from VS Code");
	});

	it("takes VS Code's active client at creation, and lets it update and leave", async () => {
		const clientId = nextClientId();
		const client = await harness.connect();
		await client.request("initialize", {
			channel: ROOT_CHANNEL,
			clientId,
			protocolVersions: [...SUPPORTED_PROTOCOL_VERSIONS],
			clientInfo: { name: "vscode-editor-window" },
		});
		const uri = sessionUri(randomUUID());
		const activeClient = { clientId, tools: [] };

		// VS Code claims the role eagerly when it creates a session.
		await client.request("createSession", { channel: uri, activeClient });
		await client.subscribe(uri);
		assert.deepEqual((harness.host.store.get(uri) as SessionState).activeClients, [activeClient]);

		const updated = { clientId, displayName: "VS Code", tools: [{ name: "runTests" }] };
		for (const action of [
			{ type: ActionType.SessionActiveClientSet, activeClient: updated },
			{ type: ActionType.SessionActiveClientRemoved, clientId },
		] as const) {
			const events = client.attachSubscription(uri);
			client.dispatch(uri, action);
			const event = await nextEvent(events, (candidate) => candidate.type === "action");
			const envelope = event.params as { action?: { type?: string }; rejectionReason?: string };
			assert.equal(envelope.action?.type, action.type);
			assert.equal(envelope.rejectionReason, undefined);
			if (action.type === ActionType.SessionActiveClientSet) {
				assert.deepEqual((harness.host.store.get(uri) as SessionState).activeClients, [updated]);
			}
		}

		assert.deepEqual((harness.host.store.get(uri) as SessionState).activeClients, []);
	});

	it("refuses to create a session for another client's active-client entry", async () => {
		const client = await harness.connect();
		await client.initialize({ clientId: nextClientId(), protocolVersions: [...SUPPORTED_PROTOCOL_VERSIONS] });
		const uri = sessionUri(randomUUID());
		await assert.rejects(
			client.request("createSession", { channel: uri, activeClient: { clientId: "someone-else", tools: [] } }),
			/its own active-client entry/,
		);
		assert.equal(harness.host.store.has(uri), false);
	});
});

describe("renaming a session", () => {
	let harness: Harness;
	let workspace: string;

	before(async () => {
		workspace = mkdtempSync(join(tmpdir(), "pi-ahp-rename-"));
		harness = await startHarness({ sessions: true, workingDirectory: workspace });
	});

	after(async () => {
		await harness.dispose();
		rmSync(workspace, { recursive: true, force: true });
	});

	async function renamed(uri: string, title: string): Promise<void> {
		const client = await harness.connect();
		await client.initialize({ clientId: nextClientId(), protocolVersions: SUPPORTED_PROTOCOL_VERSIONS });
		const { subscription } = await client.subscribe(uri);
		const dispatched = client.dispatch(uri, { type: ActionType.SessionTitleChanged, title });
		await nextEvent(subscription, (event) => {
			if (event.type !== "action") return false;
			const envelope = (event as { params?: ActionEnvelope }).params;
			return envelope?.origin?.clientSeq === dispatched.clientSeq;
		});
		await client.ping();
	}

	it("records the new name on the session", async () => {
		const client = await harness.connect();
		await client.initialize({ clientId: nextClientId(), protocolVersions: SUPPORTED_PROTOCOL_VERSIONS });
		const uri = sessionUri(randomUUID());
		await client.request("createSession", { channel: uri });

		await renamed(uri, "Refactor auth middleware");

		// The same call pi's own `/resume` rename makes, so a session renamed
		// here reads the same from pi's CLI.
		assert.equal(harness.sessions?.get(uri)?.sessionManager.getSessionName(), "Refactor auth middleware");
	});

	it("does not create a file for a session that never got a reply", async () => {
		const client = await harness.connect();
		await client.initialize({ clientId: nextClientId(), protocolVersions: SUPPORTED_PROTOCOL_VERSIONS });
		const uri = sessionUri(randomUUID());
		await client.request("createSession", { channel: uri });
		await renamed(uri, "Never answered");

		// pi withholds the file until a session has an assistant message, so an
		// empty conversation leaves nothing behind. The name is held in memory
		// and flushed with everything else
		// once the first reply arrives — renaming does not change that policy,
		// and forcing a write here would litter the disk with empty sessions.
		const file = harness.sessions?.get(uri)?.sessionManager.getSessionFile();
		assert.ok(file);
		assert.equal(existsSync(file), false);
	});

	it("mirrors the name onto the chat and the catalogue entry", async () => {
		const client = await harness.connect();
		await client.initialize({ clientId: nextClientId(), protocolVersions: SUPPORTED_PROTOCOL_VERSIONS });
		const id = randomUUID();
		const uri = sessionUri(id);
		await client.request("createSession", { channel: uri });
		await renamed(uri, "Ship the release");

		const session = harness.host.store.get(uri) as SessionState;
		const chat = harness.host.store.get(chatUri(id)) as ChatState;
		assert.equal(session.title, "Ship the release");
		// `ChatState` denormalises its summary fields, so both representations
		// have to move together or a client watching only the session drifts.
		assert.equal(chat.title, "Ship the release");
		assert.equal(session.chats[0]?.title, "Ship the release");

		client.dispatch(chatUri(id), {
			type: ActionType.ChatTurnStarted,
			turnId: "after-rename",
			startedAt: new Date().toISOString(),
			message: { text: "This must not replace the explicit name", origin: { kind: MessageKind.User } },
		});
		await client.ping();
		assert.equal((harness.host.store.get(uri) as SessionState).title, "Ship the release");
	});
});

describe("a live session's customizations", () => {
	const resources: PiResources = { skills: [], prompts: [prompt("/prompts/fix.md")] };

	it("lists what the agent loaded before the session is ready", async (t) => {
		const start = Promise.withResolvers<void>();
		const harness = await startHarness({
			sessions: true,
			createBackend: async () => {
				await start.promise;
				return stubBackend({ resources: () => resources });
			},
		});
		t.after(() => harness.dispose());
		const client = await harness.connect();
		await client.initialize({ clientId: nextClientId(), protocolVersions: SUPPORTED_PROTOCOL_VERSIONS });
		const uri = sessionUri(randomUUID());
		await client.request("createSession", { channel: uri });
		await client.subscribe(uri);
		const events = client.attachSubscription(uri);

		start.resolve();
		const seen: string[] = [];
		await nextEvent(events, (event) => {
			if (event.type !== "action") return false;
			const type = (event as unknown as { params: ActionEnvelope }).params.action.type;
			seen.push(type);
			return type === ActionType.SessionReady;
		});

		assert.deepEqual(seen, [ActionType.SessionCustomizationsChanged, ActionType.SessionReady]);
		assert.deepEqual((harness.host.store.get(uri) as SessionState).customizations, customizationsOf(resources));
	});

	it("refuses to toggle one", async (t) => {
		const harness = await startHarness({
			sessions: true,
			createBackend: () => stubBackend({ resources: () => resources }),
		});
		t.after(() => harness.dispose());
		const client = await harness.connect();
		await client.initialize({ clientId: nextClientId(), protocolVersions: SUPPORTED_PROTOCOL_VERSIONS });
		const uri = sessionUri(randomUUID());
		await client.request("createSession", { channel: uri });
		await client.subscribe(uri);
		const listed = customizationsOf(resources);
		const events = client.attachSubscription(uri);

		client.dispatch(uri, {
			type: ActionType.SessionCustomizationToggled,
			id: "file:///prompts/fix.md",
			enablement: [{ kind: CustomizationEnablementKind.Session, enabled: false }],
		});
		const event = await nextEvent(events, (candidate) => candidate.type === "action");

		assert.equal((event.params as ActionEnvelope).rejectionReason, "This host cannot toggle customizations");
		assert.deepEqual((harness.host.store.get(uri) as SessionState).customizations, listed);
	});
});

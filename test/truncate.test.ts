/**
 * Truncating a conversation must move both the protocol view and pi's session
 * leaf. Sessions are append-only trees, so later messages form a new branch
 * instead of deleting the abandoned entries.
 */

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { createFauxCore, fauxAssistantMessage } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import {
	ActionType,
	type ChatState,
	MessageKind,
	SUPPORTED_PROTOCOL_VERSIONS,
	type Turn,
	TurnState,
} from "@microsoft/agent-host-protocol";
import { AhpClient } from "@microsoft/agent-host-protocol/client";
import { WebSocketTransport } from "@microsoft/agent-host-protocol/ws";
import { installRootChannel } from "../src/channels/root.ts";
import { chatUri, sessionUri } from "../src/core/channels.ts";
import { AhpHost } from "../src/core/host.ts";
import { InProcessPiBackend } from "../src/pi/in-process-backend.ts";
import { MetadataStore } from "../src/pi/metadata-store.ts";
import { PiSessionCatalogue } from "../src/pi/session-catalogue.ts";
import { SessionHydrator } from "../src/pi/session-hydrator.ts";
import { SessionRegistry } from "../src/pi/session-registry.ts";
import { type RunningServer, serveWebSocket } from "../src/transport/websocket.ts";
import { nextClientId, startHarness } from "./harness.ts";
import { must } from "./support/assertions.ts";
import { eventually } from "./support/async.ts";
import { usePiEnvironment } from "./support/replay.ts";
import { fixtureSessionDirectory } from "./support/session-files.ts";
import { persistentSessionManagerFactory } from "./support/session-storage.ts";
import { stubBackend } from "./support/stub-backend.ts";

/** Complete turns on one Pi branch; returns each turn's question and answer entry ids. */
function writeSession(root: string, id: string, cwd: string, turnCount = 2) {
	const directory = fixtureSessionDirectory(root, cwd);
	const at = "2026-01-01T00:00:00.000Z";
	const lines = [JSON.stringify({ type: "session", id, parentId: null, timestamp: at, version: 3, cwd })];
	let parentId: string | null = null;
	const push = (message: Record<string, unknown>): string => {
		const entryId = randomUUID();
		lines.push(JSON.stringify({ type: "message", id: entryId, parentId, timestamp: at, message }));
		parentId = entryId;
		return entryId;
	};
	const userIds: string[] = [];
	const answerIds: string[] = [];
	for (let index = 0; index < turnCount; index += 1) {
		const label = index === 0 ? "first" : index === 1 ? "second" : String(index + 1);
		userIds.push(push({ role: "user", content: `${label} question`, timestamp: 0 }));
		answerIds.push(push({ role: "assistant", content: [{ type: "text", text: `${label} answer` }], timestamp: 0 }));
	}
	writeFileSync(join(directory, `2026-01-01T00-00-00-000Z_${id}.jsonl`), `${lines.join("\n")}\n`);
	return { userIds, answerIds };
}

interface Fixture {
	host: AhpHost;
	client: AhpClient;
	server: RunningServer;
	sessionId: string;
	userIds: string[];
	answerIds: string[];
	truncated: string[];
	truncateStarted: Promise<void>;
	readonly backendCreations: number;
	close(): Promise<void>;
}

async function startFixture(
	options: { acceptTruncate?: boolean; truncateError?: Error; gate?: Promise<void>; turnCount?: number } = {},
): Promise<Fixture> {
	const root = mkdtempSync(join(tmpdir(), "pi-ahp-trunc-"));
	const workspace = mkdtempSync(join(tmpdir(), "pi-ahp-trunc-cwd-"));
	const sessionId = randomUUID();
	const { userIds, answerIds } = writeSession(root, sessionId, workspace, options.turnCount);

	const host = new AhpHost();
	installRootChannel(host, []);
	const metadata = new MetadataStore(join(root, "ahp"));
	const catalogue = new PiSessionCatalogue(root, metadata);
	host.serve({ catalogue });

	const truncated: string[] = [];
	const truncateStarted = Promise.withResolvers<void>();
	let backendCreations = 0;
	const sessions = new SessionRegistry({
		host,
		metadata,
		defaultWorkingDirectory: workspace,
		createBackend: () => {
			backendCreations += 1;
			return stubBackend({
				truncate: async (entryId) => {
					truncated.push(entryId);
					truncateStarted.resolve();
					await options.gate;
					if (options.truncateError) throw options.truncateError;
					return options.acceptTruncate !== false;
				},
			});
		},
		createSessionManager: persistentSessionManagerFactory(root),
	});
	host.serve({
		sessions: {
			create: (params) => sessions.create(params),
			dispose: (channel) => sessions.dispose(channel),
		},
	});
	host.serve({
		hydrator: new SessionHydrator({
			host,
			catalogue,
			metadata,
			operations: sessions.operations,
			isLive: (uri) => sessions.has(uri),
			isDisposing: (uri) => sessions.isDisposing(uri),
			adopt: (session) => void sessions.adopt(session),
		}),
	});

	const server = await serveWebSocket(host, { host: "127.0.0.1", port: 0 });
	const client = new AhpClient(await WebSocketTransport.connect(`ws://127.0.0.1:${server.port}`));
	client.connect();
	await client.initialize({ clientId: "trunc-client", protocolVersions: SUPPORTED_PROTOCOL_VERSIONS });

	return {
		host,
		client,
		server,
		sessionId,
		userIds,
		answerIds,
		truncated,
		truncateStarted: truncateStarted.promise,
		get backendCreations() {
			return backendCreations;
		},
		async close() {
			await client.shutdown();
			await server.close();
			rmSync(root, { recursive: true, force: true });
			rmSync(workspace, { recursive: true, force: true });
		},
	};
}

describe("in-process pi navigation", () => {
	it("clears a lone pending message and truncates to an earlier reply", async (t) => {
		const { workspace } = usePiEnvironment(t);
		let backend: InProcessPiBackend | undefined;
		try {
			const manager = SessionManager.inMemory(workspace);
			backend = await InProcessPiBackend.create({ cwd: workspace, sessionManager: manager });
			// Clear-all names the first user message, which is still the leaf while
			// its turn has no reply.
			const start = manager.getLeafId();
			const user = manager.appendMessage({ role: "user", content: "pending", timestamp: 0 });
			assert.equal(manager.getLeafId(), user);
			assert.equal(await backend.truncate(user), true);
			assert.equal(manager.getLeafId(), start);

			manager.appendMessage({ role: "user", content: "first", timestamp: 0 });
			const reply = manager.appendMessage(fauxAssistantMessage("answered"));
			manager.appendMessage({ role: "user", content: "next", timestamp: 0 });
			manager.appendMessage(fauxAssistantMessage("later"));
			assert.equal(await backend.truncate(reply), true);
			assert.equal(manager.getLeafId(), reply);
		} finally {
			await backend?.dispose();
		}
	});

	it("reports an extension's veto", async (t) => {
		const { agentDir, workspace } = usePiEnvironment(t);
		mkdirSync(join(agentDir, "extensions"));
		writeFileSync(
			join(agentDir, "extensions", "veto.js"),
			`export default function (pi) { pi.on("session_before_tree", () => ({ cancel: true })); }`,
		);
		let backend: InProcessPiBackend | undefined;
		try {
			const manager = SessionManager.inMemory(workspace);
			backend = await InProcessPiBackend.create({ cwd: workspace, sessionManager: manager });
			await backend.start();
			manager.appendMessage({ role: "user", content: "first", timestamp: 0 });
			const reply = manager.appendMessage(fauxAssistantMessage("answered"));
			const next = manager.appendMessage({ role: "user", content: "next", timestamp: 0 });
			assert.equal(await backend.truncate(reply), false);
			assert.equal(manager.getLeafId(), next);
		} finally {
			await backend?.dispose();
		}
	});

	it("restores to the point right after a manual /compact", async (t) => {
		const { workspace } = usePiEnvironment(t);
		const faux = createFauxCore({});
		faux.setResponses([
			// Long enough that pi has something to compact.
			fauxAssistantMessage("x".repeat(4000)),
			fauxAssistantMessage("y".repeat(4000)),
			fauxAssistantMessage("Summary of the conversation so far."),
			fauxAssistantMessage("after"),
		]);
		let manager: SessionManager | undefined;
		const harness = await startHarness({
			sessions: true,
			workingDirectory: workspace,
			createBackend: async (session) => {
				manager = session.sessionManager;
				const backend = await InProcessPiBackend.create({
					cwd: session.workingDirectory,
					sessionManager: session.sessionManager,
				});
				backend.session.agent.streamFunction = faux.stream as never;
				return backend;
			},
		});
		t.after(() => harness.dispose());
		const client = await harness.connect();
		await client.initialize({ clientId: nextClientId(), protocolVersions: SUPPORTED_PROTOCOL_VERSIONS });
		const id = randomUUID();
		await client.request("createSession", { channel: sessionUri(id) });
		const chat = chatUri(id);
		await client.subscribe(chat);
		const chatState = () => harness.host.store.get(chat) as ChatState;
		const turn = async (turnId: string, text: string) => {
			client.dispatch(chat, {
				type: ActionType.ChatTurnStarted,
				turnId,
				startedAt: new Date().toISOString(),
				message: { text, origin: { kind: MessageKind.User } },
			});
			await eventually(
				`${turnId} to end`,
				() => chatState().activeTurn === undefined && chatState().turns.some((done) => done.id === turnId),
				{ timeoutMs: 10_000 },
			);
		};

		await turn("first", "Tell me a long story.");
		await turn("second", "Another one.");
		await turn("compact", "/compact");
		await turn("after", "And now?");

		assert.equal(must(chatState().turns.find((done) => done.id === "compact")).state, TurnState.Complete);

		// The last turn's actions may still be on their way to the client.
		await client.ping();
		const subscription = client.attachSubscription(chat);
		client.dispatch(chat, { type: ActionType.ChatTruncated, turnId: "compact" });
		const echo = must((await subscription.next()).value);
		assert.equal(echo.type, "action");
		assert.equal(echo.params.action.type, ActionType.ChatTruncated);
		assert.equal(echo.params.rejectionReason, undefined);
		assert.deepEqual(
			chatState().turns.map((done) => done.id),
			["first", "second", "compact"],
		);
		assert.equal(must(manager).getLeafEntry()?.type, "compaction");
	});
});

describe("chat/truncated", () => {
	it("asks pi to move to the named turn, not just the client's view", async () => {
		const fresh = await startFixture();
		try {
			const chat = chatUri(fresh.sessionId);
			const { result } = await fresh.client.subscribe(chat);
			const turns = (must(result.snapshot).state as ChatState).turns;
			assert.equal(turns.length, 2);

			const subscription = fresh.client.attachSubscription(chat);
			fresh.client.dispatch(chat, { type: ActionType.ChatTruncated, turnId: must(turns[0]).id });
			const echo = must((await subscription.next()).value);
			assert.equal(echo.type, "action");
			assert.equal(echo.params.action.type, ActionType.ChatTruncated);
			assert.equal(echo.params.rejectionReason, undefined);

			// Both halves have to move: the reducer drops the later turn, and pi is
			// told to branch from the kept one.
			assert.equal((fresh.host.store.get(chat) as ChatState).turns.length, 1);
			assert.deepEqual(fresh.truncated, [fresh.answerIds[0]]);
		} finally {
			await fresh.close();
		}
	});

	it("reuses one attached backend for successive truncations", async () => {
		const fresh = await startFixture();
		try {
			const chat = chatUri(fresh.sessionId);
			const { result } = await fresh.client.subscribe(chat);
			const first = must((must(result.snapshot).state as ChatState).turns[0]);
			const subscription = fresh.client.attachSubscription(chat);
			fresh.client.dispatch(chat, { type: ActionType.ChatTruncated, turnId: first.id });
			const kept = must((await subscription.next()).value);
			assert.equal(kept.type, "action");
			assert.equal(kept.params.rejectionReason, undefined);
			fresh.client.dispatch(chat, { type: ActionType.ChatTruncated });
			const cleared = must((await subscription.next()).value);
			assert.equal(cleared.type, "action");
			assert.equal(cleared.params.rejectionReason, undefined);
			assert.equal(fresh.backendCreations, 1);
			assert.deepEqual(fresh.truncated, [fresh.answerIds[0], fresh.userIds[0]]);
		} finally {
			await fresh.close();
		}
	});

	it("maps 'clear everything' onto the first entry", async () => {
		const fresh = await startFixture();
		try {
			const chat = chatUri(fresh.sessionId);
			await fresh.client.subscribe(chat);

			const subscription = fresh.client.attachSubscription(chat);
			fresh.client.dispatch(chat, { type: ActionType.ChatTruncated });
			const echo = must((await subscription.next()).value);
			assert.equal(echo.type, "action");
			assert.equal(echo.params.action.type, ActionType.ChatTruncated);
			assert.equal(echo.params.rejectionReason, undefined);

			assert.equal((fresh.host.store.get(chat) as ChatState).turns.length, 0);
			assert.deepEqual(fresh.truncated, [fresh.userIds[0]]);
		} finally {
			await fresh.close();
		}
	});

	it("rejects a backend veto or failure before reducing the client action", async () => {
		const cases = [
			{ options: { acceptTruncate: false }, reason: "Could not truncate: The agent refused truncation" },
			{ options: { truncateError: new Error("navigation failed") }, reason: "Could not truncate: navigation failed" },
		];
		for (const { options, reason } of cases) {
			const fresh = await startFixture(options);
			try {
				const chat = chatUri(fresh.sessionId);
				const { result } = await fresh.client.subscribe(chat);
				const initial = must(result.snapshot).state as ChatState;
				const subscription = fresh.client.attachSubscription(chat);
				fresh.client.dispatch(chat, { type: ActionType.ChatTruncated, turnId: must(initial.turns[0]).id });
				fresh.client.dispatch(chat, {
					type: ActionType.ChatDraftChanged,
					draft: { text: "still here", origin: { kind: MessageKind.User } },
				});

				const { value } = await subscription.next();
				assert.equal(value?.type, "action");
				assert.equal(value.params.rejectionReason, reason);
				const next = must((await subscription.next()).value);
				assert.equal(next.type, "action");
				assert.equal(next.params.action.type, ActionType.ChatDraftChanged);
				assert.equal((fresh.host.store.get(chat) as ChatState).turns.length, 2);
				assert.equal((fresh.host.store.get(chat) as ChatState).draft?.text, "still here");
				assert.equal(fresh.truncated.length, 1);
			} finally {
				await fresh.close();
			}
		}
	});

	it("runs synchronous effects before navigating pi", async () => {
		const fresh = await startFixture();
		const chat = chatUri(fresh.sessionId);
		const removeEffect = fresh.host.addClientActionEffect((channel, action) => {
			if (channel === chat && action.type === ActionType.ChatTruncated) throw new Error("effect denied");
			return undefined;
		});
		try {
			const { result } = await fresh.client.subscribe(chat);
			const first = must((must(result.snapshot).state as ChatState).turns[0]);
			const subscription = fresh.client.attachSubscription(chat);
			fresh.client.dispatch(chat, { type: ActionType.ChatTruncated, turnId: first.id });

			const { value } = await subscription.next();
			assert.equal(value?.type, "action");
			assert.equal(value.params.rejectionReason, `Could not apply ${ActionType.ChatTruncated}: effect denied`);
			assert.equal((fresh.host.store.get(chat) as ChatState).turns.length, 2);
			assert.equal(fresh.backendCreations, 0);
			assert.deepEqual(fresh.truncated, []);
		} finally {
			removeEffect();
			await fresh.close();
		}
	});

	it("orders later client actions behind an unresolved navigation", async () => {
		const gate = Promise.withResolvers<void>();
		const fresh = await startFixture({ gate: gate.promise });
		try {
			const chat = chatUri(fresh.sessionId);
			const { result } = await fresh.client.subscribe(chat);
			const first = must((must(result.snapshot).state as ChatState).turns[0]);
			const subscription = fresh.client.attachSubscription(chat);
			fresh.client.dispatch(chat, { type: ActionType.ChatTruncated, turnId: first.id });
			await fresh.truncateStarted;
			fresh.client.dispatch(chat, {
				type: ActionType.ChatDraftChanged,
				draft: { text: "later draft", origin: { kind: MessageKind.User } },
			});
			await fresh.client.ping();
			assert.equal((fresh.host.store.get(chat) as ChatState).turns.length, 2);
			assert.equal((fresh.host.store.get(chat) as ChatState).draft, undefined);

			gate.resolve();
			const firstEcho = must((await subscription.next()).value);
			const secondEcho = must((await subscription.next()).value);
			assert.equal(firstEcho.type, "action");
			assert.equal(secondEcho.type, "action");
			assert.equal(firstEcho.params.action.type, ActionType.ChatTruncated);
			assert.equal(secondEcho.params.action.type, ActionType.ChatDraftChanged);
			assert.ok(secondEcho.params.serverSeq > firstEcho.params.serverSeq);
			assert.equal((fresh.host.store.get(chat) as ChatState).turns.length, 1);
			assert.equal((fresh.host.store.get(chat) as ChatState).draft?.text, "later draft");
		} finally {
			gate.resolve();
			await fresh.close();
		}
	});

	it("loads bounded pages before truncating to an older turn", async () => {
		const fresh = await startFixture({ turnCount: 45 });
		try {
			const chat = chatUri(fresh.sessionId);
			const { result } = await fresh.client.subscribe(chat);
			const initial = must(result.snapshot).state as ChatState;
			assert.equal(initial.turns.length, 20);
			assert.ok(initial.turnsNextCursor);
			const target = `${fresh.sessionId}-${must(fresh.userIds[0])}`;
			const subscription = fresh.client.attachSubscription(chat);
			fresh.client.dispatch(chat, { type: ActionType.ChatTruncated, turnId: target });

			const firstPage = must((await subscription.next()).value);
			const secondPage = must((await subscription.next()).value);
			const committed = must((await subscription.next()).value);
			for (const [page, start, end] of [
				[firstPage, 5, 25],
				[secondPage, 0, 5],
			] as const) {
				assert.equal(page.type, "action");
				if (page.params.action.type !== ActionType.ChatTurnsLoaded) throw new Error("expected history page");
				assert.deepEqual(
					page.params.action.turns.map((turn: Turn) => turn.id),
					fresh.userIds.slice(start, end).map((id) => `${fresh.sessionId}-${id}`),
				);
			}
			assert.equal(committed.type, "action");
			assert.equal(committed.params.action.type, ActionType.ChatTruncated);
			assert.equal(committed.params.rejectionReason, undefined);
			assert.deepEqual(
				(fresh.host.store.get(chat) as ChatState).turns.map((turn) => turn.id),
				[target],
			);
			assert.deepEqual(fresh.truncated, [fresh.answerIds[0]]);
		} finally {
			await fresh.close();
		}
	});

	it("refuses truncation while a turn is active", async () => {
		const fresh = await startFixture();
		try {
			const chat = chatUri(fresh.sessionId);
			await fresh.client.subscribe(chat);
			fresh.host.dispatchServerAction(chat, {
				type: ActionType.ChatTurnStarted,
				turnId: "ongoing",
				startedAt: new Date().toISOString(),
				message: { text: "working", origin: { kind: MessageKind.User } },
			});
			const subscription = fresh.client.attachSubscription(chat);
			const started = must((await subscription.next()).value);
			assert.equal(started.type, "action");
			assert.equal(started.params.action.type, ActionType.ChatTurnStarted);
			fresh.client.dispatch(chat, { type: ActionType.ChatTruncated });

			const { value } = await subscription.next();
			assert.equal(value?.type, "action");
			assert.equal(value.params.rejectionReason, "Cannot truncate while a turn is active");
			assert.equal((fresh.host.store.get(chat) as ChatState).turns.length, 2);
			assert.equal((fresh.host.store.get(chat) as ChatState).activeTurn?.id, "ongoing");
			assert.deepEqual(fresh.truncated, []);
		} finally {
			await fresh.close();
		}
	});

	it("rejects a stale turn id after truncating to an earlier turn", async () => {
		const fresh = await startFixture();
		try {
			const chat = chatUri(fresh.sessionId);
			const { result } = await fresh.client.subscribe(chat);
			const turns = (must(result.snapshot).state as ChatState).turns;
			const subscription = fresh.client.attachSubscription(chat);
			fresh.client.dispatch(chat, { type: ActionType.ChatTruncated, turnId: must(turns[0]).id });
			const accepted = must((await subscription.next()).value);
			assert.equal(accepted.type, "action");
			assert.equal(accepted.params.rejectionReason, undefined);
			fresh.client.dispatch(chat, { type: ActionType.ChatTruncated, turnId: must(turns[1]).id });
			const rejected = must((await subscription.next()).value);
			assert.equal(rejected.type, "action");
			assert.equal(
				rejected.params.rejectionReason,
				`Cannot truncate: turn ${must(turns[1]).id} is not in the chat's loaded history`,
			);
			assert.equal((fresh.host.store.get(chat) as ChatState).turns.length, 1);
			assert.equal(fresh.truncated.length, 1);
		} finally {
			await fresh.close();
		}
	});

	it("refuses empty and unknown turn IDs without navigating pi", async () => {
		const fresh = await startFixture();
		try {
			const chat = chatUri(fresh.sessionId);
			const { result } = await fresh.client.subscribe(chat);
			const before = (must(result.snapshot).state as ChatState).turns.length;
			const subscription = fresh.client.attachSubscription(chat);

			fresh.client.dispatch(chat, { type: ActionType.ChatTruncated, turnId: "" });
			const empty = must((await subscription.next()).value);
			assert.equal(empty.type, "action");
			assert.equal(empty.params.rejectionReason, "A truncation turnId must be a non-empty string");
			fresh.client.dispatch(chat, { type: ActionType.ChatTruncated, turnId: "no-such-turn" });

			// Refused before the reducer runs: accepting would truncate the
			// client's view while pi kept everything.
			const { value } = await subscription.next();
			assert.equal(value?.type, "action");
			assert.equal(
				value.params.rejectionReason,
				"Cannot truncate: turn no-such-turn is not in the chat's loaded history",
			);
			assert.equal((fresh.host.store.get(chat) as ChatState).turns.length, before);
			assert.deepEqual(fresh.truncated, []);
		} finally {
			await fresh.close();
		}
	});
});

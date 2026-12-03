/** Durable session removal and its concurrency boundary. */

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import {
	ActionType,
	type ChatState,
	JsonRpcErrorCodes,
	MessageKind,
	PendingMessageKind,
	SessionLifecycle,
	type SessionState,
	SUPPORTED_PROTOCOL_VERSIONS,
	TurnState,
} from "@microsoft/agent-host-protocol";
import type { AhpClient, Subscription } from "@microsoft/agent-host-protocol/client";
import { chatUri, ROOT_CHANNEL, sessionUri } from "../src/core/channels.ts";
import type { PiBackend } from "../src/pi/chat-driver.ts";
import type { BackendFactory, SessionFileDeletionResult } from "../src/pi/session-registry.ts";
import { type Harness, nextClientId, startHarness } from "./harness.ts";
import { expectRpcError, must } from "./support/assertions.ts";
import { eventually } from "./support/async.ts";
import { stubBackend } from "./support/stub-backend.ts";

interface DisposalFixture {
	readonly harness: Harness;
	readonly client: AhpClient;
	close(): Promise<void>;
}

async function startDisposalFixture(options: {
	createBackend?: BackendFactory;
	deleteFile?: (path: string) => SessionFileDeletionResult | Promise<SessionFileDeletionResult>;
}): Promise<DisposalFixture> {
	const root = mkdtempSync(join(tmpdir(), "pi-ahp-disposal-"));
	const workspace = join(root, "workspace");
	const sessionRoot = join(root, "sessions");
	mkdirSync(workspace);
	const harness = await startHarness({
		sessions: true,
		workingDirectory: workspace,
		sessionRoot,
		...(options.createBackend ? { createBackend: options.createBackend } : {}),
		...(options.deleteFile ? { deleteFile: options.deleteFile } : {}),
	});
	const client = await harness.connect();
	await client.initialize({ clientId: nextClientId(), protocolVersions: SUPPORTED_PROTOCOL_VERSIONS });
	return {
		harness,
		client,
		async close() {
			await harness.dispose();
			rmSync(root, { recursive: true, force: true });
		},
	};
}

async function nextRejectedAction(subscription: Subscription, clientSeq: number): Promise<string | undefined> {
	const timeout = new Promise<never>((_, reject) => {
		const timer = setTimeout(() => reject(new Error("timed out waiting for a rejected action")), 2_000);
		timer.unref?.();
	});
	const next = (async () => {
		while (true) {
			const event = await subscription.next();
			if (event.done) throw new Error("subscription ended early");
			if (event.value.type !== "action") continue;
			const envelope = event.value.params as { origin?: { clientSeq?: number }; rejectionReason?: string };
			if (envelope.origin?.clientSeq === clientSeq) return envelope.rejectionReason;
		}
	})();
	return Promise.race([next, timeout]);
}

async function createReadySession(fixture: DisposalFixture): Promise<{ uri: string; chat: string }> {
	const id = randomUUID();
	const uri = sessionUri(id);
	await fixture.client.request("createSession", { channel: uri });
	await eventually(
		"the session backend to become ready",
		() => (fixture.harness.host.store.get(uri) as SessionState).lifecycle === SessionLifecycle.Ready,
	);
	return { uri, chat: chatUri(id) };
}

describe("session disposal", () => {
	it("keeps the session usable on a new backend when durable deletion fails", async () => {
		let deletionAttempts = 0;
		let created = 0;
		let disposed = 0;
		const prompts: string[] = [];
		const fixture = await startDisposalFixture({
			createBackend: () => {
				const backend = ++created;
				return stubBackend({
					prompt: async (text) => {
						prompts.push(`backend ${backend}: ${text}`);
					},
					dispose: async () => {
						disposed += 1;
					},
				});
			},
			deleteFile: () => {
				deletionAttempts += 1;
				return { ok: false, error: "permission denied" };
			},
		});
		try {
			const { uri, chat } = await createReadySession(fixture);
			const activeBefore = (fixture.harness.host.store.get(ROOT_CHANNEL) as { activeSessions?: number }).activeSessions;
			assert.equal(activeBefore, 1);

			const error = await expectRpcError(
				fixture.client.request("disposeSession", { channel: uri }),
				JsonRpcErrorCodes.InternalError,
			);

			assert.match(error.message, /permission denied/u);
			assert.equal(deletionAttempts, 1);
			assert.deepEqual({ created, disposed }, { created: 1, disposed: 1 });
			assert.equal(fixture.harness.sessions?.has(uri), true);
			assert.equal(
				(fixture.harness.host.store.get(ROOT_CHANNEL) as { activeSessions?: number }).activeSessions,
				activeBefore,
			);
			const listed = await fixture.client.request("listSessions", { channel: ROOT_CHANNEL });
			assert.deepEqual(
				listed.items.map((item) => item.resource),
				[uri],
			);

			fixture.client.dispatch(uri, { type: ActionType.SessionTitleChanged, title: "Still here" });
			await fixture.client.ping();
			assert.equal((fixture.harness.host.store.get(uri) as SessionState).title, "Still here");

			await fixture.client.subscribe(chat);
			fixture.client.dispatch(chat, {
				type: ActionType.ChatTurnStarted,
				turnId: "after-failure",
				startedAt: new Date().toISOString(),
				message: { text: "still here", origin: { kind: MessageKind.User } },
			});
			await eventually("the next turn to reach a backend", () => prompts.length === 1);
			assert.deepEqual(prompts, ["backend 2: still here"]);
		} finally {
			await fixture.close();
		}
	});

	it("coalesces concurrent requests and rejects new work until deletion settles", async () => {
		let deletionAttempts = 0;
		let finishDeletion!: (result: { ok: boolean }) => void;
		const deletion = new Promise<{ ok: boolean }>((resolve) => {
			finishDeletion = resolve;
		});
		const fixture = await startDisposalFixture({
			deleteFile: () => {
				deletionAttempts += 1;
				return deletion;
			},
		});
		try {
			const { uri } = await createReadySession(fixture);
			const { subscription } = await fixture.client.subscribe(uri);
			const titleBefore = (fixture.harness.host.store.get(uri) as SessionState).title;

			const first = fixture.client.request("disposeSession", { channel: uri });
			await eventually("durable deletion to start", () => deletionAttempts === 1);
			const second = fixture.client.request("disposeSession", { channel: uri });
			const dispatched = fixture.client.dispatch(uri, {
				type: ActionType.SessionTitleChanged,
				title: "Too late",
			});
			assert.ok(await nextRejectedAction(subscription, dispatched.clientSeq));
			assert.equal((fixture.harness.host.store.get(uri) as SessionState).title, titleBefore);
			const archive = fixture.client.dispatch(uri, {
				type: ActionType.SessionIsArchivedChanged,
				isArchived: true,
			});
			assert.match((await nextRejectedAction(subscription, archive.clientSeq)) ?? "", /being disposed/u);
			const id = must(fixture.harness.sessions?.get(uri)).sessionId;
			assert.equal(must(fixture.harness.metadata).sessions.get(id, "archive"), false);

			finishDeletion({ ok: true });
			await Promise.all([first, second]);
			assert.equal(deletionAttempts, 1);
			assert.equal(fixture.harness.host.store.has(uri), false);
		} finally {
			finishDeletion({ ok: false });
			await fixture.close();
		}
	});

	it("quiesces and closes an active backend before deleting, even when closing fails", async () => {
		let promptStarted = false;
		let releasePrompt: (() => void) | undefined;
		const steps: string[] = [];
		const backend = stubBackend({
			prompt: async () => {
				await new Promise<void>((resolve) => {
					promptStarted = true;
					releasePrompt = resolve;
				});
				steps.push("prompt settled");
			},
			abort: async () => {
				steps.push("abort");
				releasePrompt?.();
			},
			dispose: async () => {
				steps.push("dispose");
				throw new Error("cleanup failed");
			},
		});
		const fixture = await startDisposalFixture({
			createBackend: () => backend,
			deleteFile: () => {
				steps.push("delete");
				return { ok: true };
			},
		});
		let unsubscribe: (() => void) | undefined;
		try {
			const { uri, chat } = await createReadySession(fixture);
			const terminals: string[] = [];
			unsubscribe = fixture.harness.host.onActionCommitted((channel, action) => {
				if (
					channel === chat &&
					(action.type === ActionType.ChatTurnComplete ||
						action.type === ActionType.ChatTurnCancelled ||
						action.type === ActionType.ChatError)
				)
					terminals.push(action.type);
			});
			await fixture.client.subscribe(chat);
			fixture.client.dispatch(chat, {
				type: ActionType.ChatTurnStarted,
				turnId: "turn-to-delete",
				startedAt: new Date().toISOString(),
				message: { text: "keep running", origin: { kind: MessageKind.User } },
			});
			await eventually("the active prompt to start", () => promptStarted);

			await fixture.client.request("disposeSession", { channel: uri });

			assert.deepEqual(steps, ["abort", "prompt settled", "dispose", "delete"]);
			assert.deepEqual(terminals, [ActionType.ChatTurnCancelled]);
			assert.equal(fixture.harness.host.store.has(uri), false);
		} finally {
			unsubscribe?.();
			releasePrompt?.();
			await fixture.close();
		}
	});

	it("resumes queued work when backend quiescence fails", async () => {
		const listeners = new Set<(event: AgentSessionEvent) => void>();
		const prompts: string[] = [];
		const abortFailure = Promise.withResolvers<void>();
		let releasePrompt: (() => void) | undefined;
		let promptSettled = false;
		let deletionAttempts = 0;
		const backend = stubBackend({
			subscribe: (listener) => {
				listeners.add(listener);
				return () => listeners.delete(listener);
			},
			prompt: async (text) => {
				prompts.push(text);
				if (text === "active") {
					await new Promise<void>((resolve) => {
						releasePrompt = resolve;
					});
					promptSettled = true;
				}
			},
			abort: async () => {
				for (const listener of listeners) listener({ type: "agent_settled" } as AgentSessionEvent);
				releasePrompt?.();
				await abortFailure.promise;
				throw new Error("abort failed");
			},
		});
		const fixture = await startDisposalFixture({
			createBackend: () => backend,
			deleteFile: () => {
				deletionAttempts += 1;
				return { ok: true };
			},
		});
		try {
			const { uri, chat } = await createReadySession(fixture);
			await fixture.client.subscribe(chat);
			fixture.client.dispatch(chat, {
				type: ActionType.ChatTurnStarted,
				turnId: "active",
				startedAt: new Date().toISOString(),
				message: { text: "active", origin: { kind: MessageKind.User } },
			});
			await eventually("the active prompt to start", () => prompts.length === 1);
			fixture.client.dispatch(chat, {
				type: ActionType.ChatPendingMessageSet,
				kind: PendingMessageKind.Queued,
				id: "after-failure",
				message: { text: "after failure", origin: { kind: MessageKind.User } },
			});
			await fixture.client.ping();

			const disposing = fixture.client.request("disposeSession", { channel: uri });
			await eventually("the active prompt to settle during quiescence", () => promptSettled);
			await fixture.client.ping();
			assert.equal((fixture.harness.host.store.get(chat) as ChatState).activeTurn?.id, "active");
			assert.deepEqual(prompts, ["active"], "queued work started before disposal rolled back");
			abortFailure.resolve();
			const error = await expectRpcError(disposing, JsonRpcErrorCodes.InternalError);

			assert.match(error.message, /abort failed/u);
			await eventually("queued work to resume", () => prompts.includes("after failure"));
			assert.equal((fixture.harness.host.store.get(chat) as ChatState).turns[0]?.state, TurnState.Complete);
			assert.equal(deletionAttempts, 0);
			assert.equal(fixture.harness.sessions?.has(uri), true);
		} finally {
			abortFailure.resolve();
			releasePrompt?.();
			await fixture.close();
		}
	});

	it("resumes accepted preflight when quiescence fails", async () => {
		const selection = Promise.withResolvers<void>();
		const abort = Promise.withResolvers<void>();
		let selecting = false;
		let aborting = false;
		let prompts = 0;
		const backend = stubBackend({
			selectModel: async () => {
				selecting = true;
				await selection.promise;
			},
			prompt: async () => {
				prompts += 1;
			},
			abort: async () => {
				aborting = true;
				await abort.promise;
				throw new Error("abort failed");
			},
		});
		const fixture = await startDisposalFixture({ createBackend: () => backend });
		try {
			const { uri, chat } = await createReadySession(fixture);
			await fixture.client.subscribe(chat);
			fixture.client.dispatch(chat, {
				type: ActionType.ChatTurnStarted,
				turnId: "preflight",
				startedAt: new Date().toISOString(),
				message: { text: "start after rollback", origin: { kind: MessageKind.User }, model: { id: "pi/model" } },
			});
			await eventually("selection to start", () => selecting);

			const disposing = fixture.client.request("disposeSession", { channel: uri });
			await eventually("quiescence to start", () => aborting);
			selection.resolve();
			await fixture.client.ping();
			assert.equal(prompts, 0, "the prompt ran while disposal was undecided");
			abort.resolve();
			await expectRpcError(disposing, JsonRpcErrorCodes.InternalError);
			await eventually("the accepted prompt to resume", () => prompts === 1);
			await eventually(
				"the resumed turn to finish",
				() => (fixture.harness.host.store.get(chat) as ChatState).turns.length === 1,
			);
			assert.equal((fixture.harness.host.store.get(chat) as ChatState).turns[0]?.state, TurnState.Complete);
		} finally {
			selection.resolve();
			abort.resolve();
			await fixture.close();
		}
	});

	it("drains an in-flight model selection before deleting", async () => {
		let selectionStarted = false;
		let selectionSettled = false;
		let finishSelection!: () => void;
		const selection = new Promise<void>((resolve) => {
			finishSelection = resolve;
		});
		let prompts = 0;
		let deletionAttempts = 0;
		const backend = stubBackend({
			selectModel: async () => {
				selectionStarted = true;
				await selection;
				selectionSettled = true;
			},
			prompt: async () => {
				prompts += 1;
			},
		});
		const fixture = await startDisposalFixture({
			createBackend: () => backend,
			deleteFile: () => {
				deletionAttempts += 1;
				assert.equal(selectionSettled, true, "deletion overtook a session-writing model selection");
				return { ok: true };
			},
		});
		try {
			const { uri, chat } = await createReadySession(fixture);
			await fixture.client.subscribe(chat);
			fixture.client.dispatch(chat, {
				type: ActionType.ChatTurnStarted,
				turnId: "turn-selecting",
				startedAt: new Date().toISOString(),
				message: {
					text: "switch first",
					origin: { kind: MessageKind.User },
					model: { id: "pi/other-model" },
				},
			});
			await eventually("model selection to start", () => selectionStarted);

			const disposing = fixture.client.request("disposeSession", { channel: uri });
			await fixture.client.ping();
			assert.equal(deletionAttempts, 0);

			finishSelection();
			await disposing;
			assert.equal(deletionAttempts, 1);
			assert.equal(prompts, 0, "a prompt started after disposal quiesced its turn");
		} finally {
			finishSelection();
			await fixture.close();
		}
	});

	it("disposes a backend created after removal", async () => {
		let finishStart!: (backend: PiBackend) => void;
		const starting = new Promise<PiBackend>((resolve) => {
			finishStart = resolve;
		});
		let backendDisposals = 0;
		const fixture = await startDisposalFixture({ createBackend: () => starting });
		try {
			const uri = sessionUri(randomUUID());
			await fixture.client.request("createSession", { channel: uri });
			await fixture.client.request("disposeSession", { channel: uri });
			finishStart(
				stubBackend({
					dispose: async () => {
						backendDisposals += 1;
					},
				}),
			);
			await eventually("the late backend to be disposed", () => backendDisposals === 1);

			assert.equal(fixture.harness.host.store.has(uri), false);
		} finally {
			await fixture.close();
		}
	});

	it("disposes a backend that finishes starting after removal", async () => {
		const started = Promise.withResolvers<void>();
		let starting = false;
		let backendDisposals = 0;
		const fixture = await startDisposalFixture({
			createBackend: () =>
				stubBackend({
					start: async () => {
						starting = true;
						await started.promise;
					},
					dispose: async () => {
						backendDisposals += 1;
					},
				}),
		});
		try {
			const uri = sessionUri(randomUUID());
			await fixture.client.request("createSession", { channel: uri });
			await eventually("the backend to start", () => starting);
			await fixture.client.request("disposeSession", { channel: uri });
			started.resolve();
			await eventually("the late backend to be disposed", () => backendDisposals === 1);

			assert.equal(fixture.harness.host.store.has(uri), false);
		} finally {
			started.resolve();
			await fixture.close();
		}
	});
});

describe("closing the session registry", () => {
	it("closes the backend of every live session", async () => {
		const disposed: string[] = [];
		let created = 0;
		const fixture = await startDisposalFixture({
			createBackend: () => {
				const backend = `backend ${++created}`;
				return stubBackend({
					dispose: async () => {
						disposed.push(backend);
					},
				});
			},
		});
		try {
			await createReadySession(fixture);
			await createReadySession(fixture);

			await must(fixture.harness.sessions).close();

			assert.deepEqual(disposed.sort(), ["backend 1", "backend 2"]);
		} finally {
			await fixture.close();
		}
	});
});

/** `pi-ahp restart`: the turns it cuts off are resumed by the next host, and only then. */

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { ActionType, type ChatState, MessageKind, SUPPORTED_PROTOCOL_VERSIONS } from "@microsoft/agent-host-protocol";
import { AhpClient } from "@microsoft/agent-host-protocol/client";
import { WebSocketTransport } from "@microsoft/agent-host-protocol/ws";
import { chatUri } from "../src/core/channels.ts";
import { createPiHost, type PiHost } from "../src/host/pi-host.ts";
import {
	RESTART_SIGNAL,
	RESUME_MESSAGE,
	readHostPid,
	takeResumeRecord,
	writeHostPid,
	writeResumeRecord,
} from "../src/host/restart.ts";
import { closeOnSignal } from "../src/host/serve.ts";
import type { PiBackend } from "../src/pi/chat-driver.ts";
import { MetadataStore } from "../src/pi/metadata-store.ts";
import { serveWebSocket } from "../src/transport/websocket.ts";
import { must } from "./support/assertions.ts";
import { eventually } from "./support/async.ts";
import { writeSessionFixture } from "./support/session-files.ts";
import { persistentSessionStorage } from "./support/session-storage.ts";
import { stubBackend } from "./support/stub-backend.ts";

function tempDir(t: TestContext, prefix: string): string {
	const directory = mkdtempSync(join(tmpdir(), prefix));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	return directory;
}

/** A host over `sessionRoot` whose agent records prompts and keeps each one running. */
async function hostOver(t: TestContext, sessionRoot: string, workspace: string) {
	const prompts: string[] = [];
	const backend: PiBackend = stubBackend({
		prompt: async (text) => {
			prompts.push(text);
			// A turn that is still working when the host stops.
			await new Promise(() => {});
		},
	});
	const metadata = new MetadataStore(join(sessionRoot, "ahp"));
	const built: PiHost = await createPiHost({
		serverInfo: { name: "pi-ahp", version: "restart-test" },
		workingDirectory: workspace,
		modelRuntime: { getAvailable: async () => [], getProvider: () => undefined },
		sessionStorage: persistentSessionStorage(sessionRoot, metadata),
		metadata,
		createBackend: () => backend,
		deleteFile: () => ({ ok: true }),
		loadResources: async () => ({ skills: [], prompts: [] }),
	});
	const server = await serveWebSocket(built.host, { host: "127.0.0.1", port: 0 });
	t.after(() => server.close());
	return { built, server, prompts };
}

it("resumes a turn the restart cut off as a system notice, in a session saved on disk", async (t) => {
	const sessionRoot = tempDir(t, "pi-ahp-restart-sessions-");
	const workspace = tempDir(t, "pi-ahp-restart-cwd-");
	const ahpDir = tempDir(t, "pi-ahp-restart-ahp-");
	const id = randomUUID();
	writeSessionFixture(sessionRoot, id, workspace);

	// The host before the restart, with a turn running in the session.
	const before = await hostOver(t, sessionRoot, workspace);
	const client = new AhpClient(await WebSocketTransport.connect(`ws://127.0.0.1:${before.server.port}`));
	client.connect();
	t.after(() => client.shutdown());
	await client.initialize({ clientId: "restart-client", protocolVersions: SUPPORTED_PROTOCOL_VERSIONS });
	await client.subscribe(chatUri(id));
	client.dispatch(chatUri(id), {
		type: ActionType.ChatTurnStarted,
		turnId: "working",
		startedAt: new Date().toISOString(),
		message: { text: "refactor the parser", origin: { kind: MessageKind.User } },
	});
	await eventually("the turn to reach the agent", () => before.prompts.length === 1);
	assert.deepEqual(before.built.sessions.runningTurns(), [{ sessionId: id, turnId: "working" }]);

	// What `pi-ahp restart` writes as the host stops.
	writeResumeRecord(
		before.built.sessions.runningTurns().map((turn) => turn.sessionId),
		ahpDir,
	);

	// The host after the restart takes the record once and resumes the session.
	const after = await hostOver(t, sessionRoot, workspace);
	const resume = takeResumeRecord(ahpDir);
	assert.deepEqual(resume, [id]);
	assert.deepEqual(takeResumeRecord(ahpDir), [], "the record is gone once taken");
	assert.deepEqual(await after.built.startTurns(resume, RESUME_MESSAGE), [id]);

	assert.deepEqual(after.prompts, [RESUME_MESSAGE.text]);
	const chat = after.built.host.store.get(chatUri(id)) as ChatState;
	assert.equal(chat.activeTurn?.message.origin.kind, MessageKind.SystemNotification);
	assert.equal(chat.activeTurn?.message.text, RESUME_MESSAGE.text);

	// A session already running a turn is not given a second one.
	assert.deepEqual(await after.built.startTurns([id], RESUME_MESSAGE), []);
	// Nor is a session that no longer exists.
	assert.deepEqual(await after.built.startTurns([randomUUID()], RESUME_MESSAGE), []);
});

it("ignores a resume record left by an earlier restart, or one it cannot read", (t) => {
	const ahpDir = tempDir(t, "pi-ahp-restart-ahp-");
	writeResumeRecord(["a", "b", "a"], ahpDir);
	assert.deepEqual(takeResumeRecord(ahpDir), ["a", "b"]);

	writeResumeRecord(["a"], ahpDir);
	assert.deepEqual(takeResumeRecord(ahpDir, Date.now() + 11 * 60 * 1000), []);
	assert.equal(existsSync(join(ahpDir, "resume.json")), false);

	writeFileSync(join(ahpDir, "resume.json"), "not json");
	assert.deepEqual(takeResumeRecord(ahpDir), []);
	assert.equal(existsSync(join(ahpDir, "resume.json")), false);
});

it("records the sessions to resume only on the restart signal", (t) => {
	const ahpDir = tempDir(t, "pi-ahp-restart-ahp-");
	const exits: (number | undefined)[] = [];
	t.mock.method(process, "exit", ((code?: number) => {
		exits.push(code);
	}) as typeof process.exit);
	const before = new Set(
		["SIGINT", "SIGTERM", RESTART_SIGNAL].flatMap((signal) => process.listeners(signal as NodeJS.Signals)),
	);
	t.after(() => {
		for (const signal of ["SIGINT", "SIGTERM", RESTART_SIGNAL] as const) {
			for (const listener of process.listeners(signal)) if (!before.has(listener)) process.off(signal, listener);
		}
	});

	// SIGTERM, as a service manager or a plain `kill` sends: nothing to resume.
	const closing = Promise.withResolvers<void>();
	closeOnSignal(
		{ host: "127.0.0.1", port: 0, close: () => closing.promise, runningSessions: () => ["working"] },
		ahpDir,
	);
	assert.equal(readHostPid(ahpDir), process.pid);
	must(process.listeners("SIGTERM").at(-1))("SIGTERM");
	assert.equal(existsSync(join(ahpDir, "resume.json")), false);

	// The restart signal records what was running first.
	const restarting = Promise.withResolvers<void>();
	closeOnSignal(
		{ host: "127.0.0.1", port: 0, close: () => restarting.promise, runningSessions: () => ["working", "other"] },
		ahpDir,
	);
	must(process.listeners(RESTART_SIGNAL).at(-1))(RESTART_SIGNAL);
	assert.deepEqual(
		(JSON.parse(readFileSync(join(ahpDir, "resume.json"), "utf8")) as { sessionIds: string[] }).sessionIds,
		["working", "other"],
	);
});

it("forgets its pid only while the pid file is still its own", (t) => {
	const ahpDir = tempDir(t, "pi-ahp-restart-ahp-");
	const forget = writeHostPid(ahpDir);
	writeFileSync(join(ahpDir, "host.pid"), "999999\n");
	forget();
	assert.equal(readHostPid(ahpDir), 999999, "a newer host's pid stays");
	writeHostPid(ahpDir)();
	assert.equal(readHostPid(ahpDir), undefined);
});

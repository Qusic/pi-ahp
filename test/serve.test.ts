/** How the host's entry points stop. */

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { it } from "node:test";
import { SUPPORTED_PROTOCOL_VERSIONS } from "@microsoft/agent-host-protocol";
import { AhpClient } from "@microsoft/agent-host-protocol/client";
import { WebSocketTransport } from "@microsoft/agent-host-protocol/ws";
import { sessionUri } from "../src/core/channels.ts";
import { closeOnSignal, startHost } from "../src/host/serve.ts";
import { must } from "./support/assertions.ts";
import { eventually } from "./support/async.ts";
import { installSessionEventProbe } from "./support/extension-probe.ts";
import { usePiEnvironment } from "./support/replay.ts";

it("shuts down every session's extensions when the host closes", async (t) => {
	const { agentDir, workspace } = usePiEnvironment(t);
	const previousAhpDir = process.env.PI_AHP_DIR;
	process.env.PI_AHP_DIR = join(agentDir, "ahp");
	t.after(() => {
		if (previousAhpDir === undefined) delete process.env.PI_AHP_DIR;
		else process.env.PI_AHP_DIR = previousAhpDir;
	});
	const events = installSessionEventProbe(agentDir);

	const server = await startHost({ host: "127.0.0.1", port: 0, workingDirectory: workspace });
	try {
		const client = new AhpClient(await WebSocketTransport.connect(`ws://127.0.0.1:${server.port}`));
		client.connect();
		await client.initialize({ clientId: "serve-test", protocolVersions: SUPPORTED_PROTOCOL_VERSIONS });
		await client.request("createSession", { channel: sessionUri(randomUUID()) });
		await eventually("the session's extensions to start", () => events().length === 1);
	} finally {
		await server.close();
	}
	assert.deepEqual(events(), ["session_start:startup", "session_shutdown:quit"]);
});

it("exits at once on a second signal while closing still waits", (t) => {
	const exits: (number | undefined)[] = [];
	t.mock.method(process, "exit", ((code?: number) => {
		exits.push(code);
	}) as typeof process.exit);
	const closing = Promise.withResolvers<void>();
	closeOnSignal({ host: "127.0.0.1", port: 0, close: () => closing.promise });
	const shutdown = must(process.listeners("SIGTERM").at(-1));
	t.after(() => {
		process.off("SIGINT", shutdown);
		process.off("SIGTERM", shutdown);
	});

	process.emit("SIGTERM");
	assert.deepEqual(exits, []);
	process.emit("SIGINT");
	assert.deepEqual(exits, [1]);
});

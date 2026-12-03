/** pi's extensions in a real session, started and stopped with its backend. */

import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { it } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { InProcessPiBackend } from "../src/pi/in-process-backend.ts";
import { installSessionEventProbe } from "./support/extension-probe.ts";
import { usePiEnvironment } from "./support/replay.ts";

it("starts pi's extensions with the backend and shuts them down with it", async (t) => {
	const { agentDir, workspace } = usePiEnvironment(t);
	const events = installSessionEventProbe(agentDir);

	const backend = await InProcessPiBackend.create({
		cwd: workspace,
		sessionManager: SessionManager.inMemory(workspace),
	});
	try {
		assert.deepEqual(events(), []);
		await backend.start();
		assert.deepEqual(events(), ["session_start:startup"]);
	} finally {
		await backend.dispose();
	}
	assert.deepEqual(events(), ["session_start:startup", "session_shutdown:quit"]);
});

it("logs pi's diagnostics and extension errors", async (t) => {
	const { agentDir, workspace } = usePiEnvironment(t);
	writeFileSync(join(agentDir, "models.json"), "{");
	const extensions = join(agentDir, "extensions");
	mkdirSync(extensions);
	writeFileSync(join(extensions, "broken.js"), `export default function () { throw new Error("cannot load"); }`);
	writeFileSync(
		join(extensions, "failing.js"),
		`export default function (pi) { pi.on("session_start", () => { throw new Error("cannot start"); }); }`,
	);
	const logged: string[] = [];

	const backend = await InProcessPiBackend.create({
		cwd: workspace,
		sessionManager: SessionManager.inMemory(workspace),
		log: (message) => logged.push(message),
	});
	try {
		await backend.start();
	} finally {
		await backend.dispose();
	}

	// pi words the diagnostic and the load failure; this host only says what
	// kind each is and which extension it was.
	assert.equal(logged.length, 3);
	assert.match(logged[0] ?? "", /^warning: .*models\.json/u);
	assert.match(logged[1] ?? "", /^error: .*\/extensions\/broken\.js: .*cannot load$/u);
	assert.equal(logged[2], `error: ${join(extensions, "failing.js")} in session_start: cannot start`);
});

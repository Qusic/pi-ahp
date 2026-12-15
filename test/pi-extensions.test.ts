/** pi's extensions in a real session, its built-in ones included, started and stopped with its backend. */

import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { it } from "node:test";
import { createFauxCore, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { InProcessPiBackend } from "../src/pi/in-process-backend.ts";
import { must } from "./support/assertions.ts";
import { eventually } from "./support/async.ts";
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

it("lists the commands pi's extensions registered, for the slash command menu", async (t) => {
	const { agentDir, workspace } = usePiEnvironment(t);
	const extensions = join(agentDir, "extensions");
	mkdirSync(extensions);
	const file = join(extensions, "rename.js");
	writeFileSync(
		file,
		`export default function (pi) { pi.registerCommand("rename", { description: "Set the session name", handler: async () => {} }); }`,
	);

	const backend = await InProcessPiBackend.create({
		cwd: workspace,
		sessionManager: SessionManager.inMemory(workspace),
	});
	try {
		await backend.start();
		const commands = backend.extensionCommands();
		assert.deepEqual(
			commands.find((command) => command.name === "rename"),
			{ name: "rename", description: "Set the session name", path: file },
		);
		// pi's built-in MCP extension has no file for a chip to point at.
		assert.equal(must(commands.find((command) => command.name === "mcp")).path, undefined);
	} finally {
		await backend.dispose();
	}
});

it("loads pi's built-in codemode and tool_search", async (t) => {
	const { workspace } = usePiEnvironment(t);

	const backend = await InProcessPiBackend.create({
		cwd: workspace,
		sessionManager: SessionManager.inMemory(workspace),
	});
	const names = backend.session.getAllTools().map((tool) => tool.name);
	await backend.dispose();

	const missing = ["codemode", "tool_search"].filter((name) => !names.includes(name));
	assert.deepEqual(missing, []);
});

it("serves MCP tools in a session and stops their servers with it", async (t) => {
	const { agentDir, workspace } = usePiEnvironment(t);
	const pidFile = join(workspace, "server.pid");
	const server = join(import.meta.dirname, "fixtures", "mcp-echo-server.mjs");
	writeFileSync(
		join(agentDir, "mcp.json"),
		JSON.stringify({
			mcpServers: { probe: { command: process.execPath, args: [server, pidFile], exposure: "direct" } },
		}),
	);
	const manager = SessionManager.inMemory(workspace);
	const backend = await InProcessPiBackend.create({ cwd: workspace, sessionManager: manager });
	let pid = 0;
	try {
		const faux = createFauxCore({});
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("mcp__probe__echo", { text: "hello" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("Done."),
		]);
		backend.session.agent.streamFunction = faux.stream as never;

		await backend.start();
		await backend.prompt("Echo hello");

		const results = manager
			.getEntries()
			.flatMap((entry) => (entry.type === "message" && entry.message.role === "toolResult" ? [entry.message] : []));
		assert.deepEqual(
			results.map(({ toolName, content, isError }) => ({ toolName, content, isError })),
			[{ toolName: "mcp__probe__echo", content: [{ type: "text", text: "echo: hello" }], isError: false }],
		);
		pid = Number(readFileSync(pidFile, "utf8"));
		assert.equal(isRunning(pid), true);
	} finally {
		await backend.dispose();
	}
	await eventually("the MCP server to exit", () => !isRunning(pid));
});

function isRunning(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

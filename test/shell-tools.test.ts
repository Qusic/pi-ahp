import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { it } from "node:test";
import { createBashTool } from "@earendil-works/pi-coding-agent";
import { shellTerminal } from "../src/pi/shell-tools.ts";

const BASH_CALL = { sessionId: "s", toolCallId: "call-1", toolName: "bash" };

/** What pi's own bash tool reports for a command: its text, and whether it is an error. */
async function runBash(
	command: string,
	signal?: AbortSignal,
	onUpdate?: (update: { content: unknown[] }) => void,
): Promise<{ text: string; isError: boolean }> {
	try {
		const result = await createBashTool(tmpdir()).execute("call-1", { command }, signal, onUpdate);
		const text = result.content.map((block) => (block.type === "text" ? block.text : "")).join("\n");
		return { text, isError: (result as { isError?: boolean }).isError === true };
	} catch (error) {
		// pi reports a command that never exited as a thrown error, which becomes the result's text.
		return { text: (error as Error).message, isError: true };
	}
}

it("reads the output and exit code from what pi's bash tool reports", async () => {
	const cases = [
		{ name: "succeeded", command: "printf 'a\\nb\\n'", result: { exitCode: 0, preview: "a\nb\n" } },
		{ name: "printed nothing", command: "true", result: { exitCode: 0, preview: "" } },
		{ name: "exited non-zero", command: "printf x; exit 3", result: { exitCode: 3, preview: "x" } },
		{ name: "exited non-zero printing nothing", command: "exit 4", result: { exitCode: 4, preview: "" } },
	];
	for (const { name, command, result } of cases) {
		const { text, isError } = await runBash(command);
		assert.deepEqual(
			shellTerminal(BASH_CALL, text, isError),
			{ type: "terminal", resource: "ahp-terminal:/s/call-1", title: "bash", isPty: false, result },
			name,
		);
	}
});

it("gives no exit code for a command that never exited, and keeps what pi reported", async () => {
	const controller = new AbortController();
	// Aborted once its output arrives, so the result has output and a status line.
	const { text, isError } = await runBash("printf partial; sleep 5", controller.signal, (update) => {
		if (update.content.length > 0) controller.abort();
	});
	assert.deepEqual(shellTerminal(BASH_CALL, text, isError).result, { preview: text });
});

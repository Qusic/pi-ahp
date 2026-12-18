import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { type AssistantMessage, createFauxCore, fauxAssistantMessage } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import {
	ResponsePartKind,
	ToolCallCancellationReason,
	ToolCallStatus,
	TurnState,
} from "@microsoft/agent-host-protocol";
import { CLEAR_ALL_ANCHOR, rebuildHistoryFromSession } from "../src/pi/history.ts";
import { InProcessPiBackend } from "../src/pi/in-process-backend.ts";
import { COMPACTION_NOTICE } from "../src/pi/pi-output.ts";
import { initialTurnsWindow, loadOlderTurns } from "../src/pi/turn-paging.ts";
import { must } from "./support/assertions.ts";
import { ONE_PIXEL_PNG } from "./support/images.ts";
import { usePiEnvironment } from "./support/replay.ts";

function session(): SessionManager {
	return SessionManager.inMemory(join(tmpdir(), "pi-ahp-history-test"));
}

function user(manager: SessionManager, text: string): string {
	return manager.appendMessage({ role: "user", content: text, timestamp: 0 });
}

function assistant(
	manager: SessionManager,
	content: string | AssistantMessage["content"],
	stopReason: "stop" | "error" | "aborted" | "toolUse" = "stop",
	errorMessage?: string,
): string {
	return manager.appendMessage({
		role: "assistant",
		content: typeof content === "string" ? [{ type: "text", text: content }] : content,
		stopReason,
		...(errorMessage ? { errorMessage } : {}),
		timestamp: 0,
	} as never);
}

function toolResult(manager: SessionManager, toolCallId: string, toolName: string, text: string): string {
	return manager.appendMessage({
		role: "toolResult",
		toolCallId,
		toolName,
		content: [{ type: "text", text }],
		isError: false,
		timestamp: 0,
	} as never);
}

describe("rebuilding a user-visible branch", () => {
	it("restores a final failure and cancellation, including the final error part", () => {
		const manager = session();
		user(manager, "failed prompt");
		assistant(manager, "partial", "error", "provider unavailable");
		user(manager, "cancelled prompt");
		assistant(manager, "partial", "aborted", "user cancelled");

		const { turns } = rebuildHistoryFromSession(manager);
		assert.equal(turns[0]?.state, TurnState.Error);
		assert.deepEqual(turns[0]?.responseParts.at(-1), {
			kind: ResponsePartKind.Error,
			error: { errorType: "agentRunFailed", message: "provider unavailable" },
		});
		assert.equal(turns[1]?.state, TurnState.Cancelled);
		assert.equal(
			turns[1]?.responseParts.some((part) => part.kind === ResponsePartKind.Error),
			false,
		);
	});

	it("lets a successful assistant attempt replace an earlier persisted error", () => {
		const manager = session();
		user(manager, "try again");
		const failed = assistant(manager, "partial", "error", "transient");
		manager.appendContextEdit(failed, null); // pi omits the retry attempt from model context, not from history.
		assistant(manager, "recovered");

		const turn = must(rebuildHistoryFromSession(manager).turns[0]);
		assert.equal(turn.state, TurnState.Complete);
		assert.deepEqual(
			turn.responseParts.filter((part) => part.kind === ResponsePartKind.Markdown).map((part) => part.content),
			["partial", "recovered"],
		);
		assert.equal(
			turn.responseParts.some((part) => part.kind === ResponsePartKind.Error),
			false,
		);
	});

	it("restores the last counted usage when a later reply is aborted", () => {
		const manager = session();
		user(manager, "token usage");
		for (const [stopReason, usage] of [
			["toolUse", { input: 3, output: 20, cacheRead: 2000, cacheWrite: 100 }],
			["aborted", { input: 50, output: 5, cacheRead: 0, cacheWrite: 0 }],
		] as const) {
			manager.appendMessage({
				role: "assistant",
				content: [],
				provider: "test",
				model: "test-model",
				stopReason,
				usage,
				timestamp: 0,
			} as never);
		}

		assert.deepEqual(rebuildHistoryFromSession(manager).turns[0]?.usage, {
			inputTokens: 2103,
			outputTokens: 20,
			cacheReadTokens: 2000,
			model: "test/test-model",
		});
	});

	it("anchors a retry omission but not a context edit targeting an older turn", () => {
		const manager = session();
		user(manager, "older request");
		const older = assistant(manager, "older answer");
		const opened = user(manager, "retrying request");
		const failed = assistant(manager, "partial", "error", "try again");
		const omission = manager.appendContextEdit(failed, null);
		manager.appendContextEdit(older, null);

		const { turns, anchors } = rebuildHistoryFromSession(manager);
		assert.equal(turns[1]?.state, TurnState.Error);
		const anchor = must(anchors.get(`turn-${opened}`));
		assert.equal(anchor, omission);
		manager.branch(anchor); // As pi navigation does for a non-user truncation anchor.
		assert.deepEqual(
			manager.buildSessionContext().messages.map((message) => message.role),
			["user", "assistant", "user"],
			"keeping the turn must preserve its omission without retaining the later unrelated edit",
		);
	});

	it("keeps one turn across a compaction that retained only its assistant suffix", () => {
		const manager = session();
		user(manager, "older request");
		assistant(manager, "older answer");
		const opened = user(manager, "long request");
		const failed = assistant(manager, "failed attempt", "error", "context overflow");
		manager.appendContextEdit(failed, null);
		manager.appendCompaction("model summary", failed, 100);
		const recovered = assistant(manager, "recovered answer");
		user(manager, "next request");
		assistant(manager, "next answer");

		assert.equal(manager.buildContextEntries()[1]?.id, failed, "pi can keep a turn starting at its assistant");
		const { turns, anchors } = rebuildHistoryFromSession(manager);
		assert.deepEqual(
			turns.map((turn) => turn.message.text),
			["older request", "long request", "next request"],
		);
		const turn = must(turns[1]);
		assert.equal(turn.id, `turn-${opened}`);
		assert.equal(turn.state, TurnState.Complete);
		assert.deepEqual(
			turn.responseParts.map((part) => ("content" in part ? part.content : part.kind)),
			["failed attempt", COMPACTION_NOTICE, "recovered answer"],
		);
		assert.equal(anchors.get(turn.id), recovered);

		const initial = initialTurnsWindow(turns, 1);
		const older = loadOlderTurns(manager, "turn", initial.nextCursor, 1);
		assert.equal(older.turns[0]?.id, turn.id);
		assert.deepEqual(older.turns[0]?.responseParts, turn.responseParts, "paging must not repeat a retained assistant");
	});

	it("keeps compaction between user messages with the preceding turn", () => {
		const manager = session();
		const opened = user(manager, "first request");
		assistant(manager, "first answer");
		const compaction = manager.appendCompaction("model summary", opened, 100);
		user(manager, "next request");
		assistant(manager, "next answer");

		const { turns, anchors } = rebuildHistoryFromSession(manager);
		assert.deepEqual(
			turns.map((turn) => turn.message.text),
			["first request", "next request"],
		);
		assert.deepEqual(
			turns[0]?.responseParts.map((part) => ("content" in part ? part.content : part.kind)),
			["first answer", COMPACTION_NOTICE],
		);
		assert.equal(anchors.get(must(turns[0]).id), compaction);
	});

	it("does not anchor a user-only turn, and cancels an unfinished tool call", () => {
		const manager = session();
		const opened = user(manager, "unfinished");
		const pending = rebuildHistoryFromSession(manager);
		assert.equal(pending.anchors.get(must(pending.turns[0]).id), undefined);
		assert.equal(pending.anchors.get(CLEAR_ALL_ANCHOR), opened);

		assistant(manager, [{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "a" } }], "aborted");
		const turn = must(rebuildHistoryFromSession(manager).turns[0]);
		assert.equal(turn.state, TurnState.Cancelled);
		const part = must(turn.responseParts.find((candidate) => candidate.kind === ResponsePartKind.ToolCall));
		assert.equal(part.toolCall.status, ToolCallStatus.Cancelled);
		assert.equal(
			part.toolCall.status === ToolCallStatus.Cancelled && part.toolCall.reason,
			ToolCallCancellationReason.Skipped,
		);
	});

	it("describes tool calls from the session's working directory, in older pages too", () => {
		const manager = session();
		user(manager, "read the notes");
		assistant(
			manager,
			[{ type: "toolCall", id: "call-1", name: "read", arguments: { path: `${manager.getCwd()}/src/notes.txt` } }],
			"toolUse",
		);
		toolResult(manager, "call-1", "read", "notes");
		user(manager, "thanks");

		const { turns } = rebuildHistoryFromSession(manager);
		const part = must(turns[0]?.responseParts.find((candidate) => candidate.kind === ResponsePartKind.ToolCall));
		assert.ok(part.toolCall.status === ToolCallStatus.Completed);
		assert.deepEqual(
			{
				invocationMessage: part.toolCall.invocationMessage,
				toolInput: part.toolCall.toolInput,
				pastTenseMessage: part.toolCall.pastTenseMessage,
			},
			{
				invocationMessage: "Reading src/notes.txt",
				toolInput: `${manager.getCwd()}/src/notes.txt`,
				pastTenseMessage: "Read src/notes.txt",
			},
		);
		const older = loadOlderTurns(manager, "turn", initialTurnsWindow(turns, 1).nextCursor, 1);
		assert.deepEqual(older.turns, turns.slice(0, 1));
	});

	it("restores an image a tool returned", () => {
		const manager = session();
		user(manager, "look at the pixel");
		assistant(manager, [{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "pixel.png" } }], "toolUse");
		manager.appendMessage({
			role: "toolResult",
			toolCallId: "call-1",
			toolName: "read",
			content: [
				{ type: "text", text: "Read image file [image/png]" },
				{ type: "image", data: ONE_PIXEL_PNG, mimeType: "image/png" },
			],
			isError: false,
			timestamp: 0,
		} as never);

		const { turns } = rebuildHistoryFromSession(manager);
		const part = must(turns[0]?.responseParts.find((candidate) => candidate.kind === ResponsePartKind.ToolCall));
		assert.ok(part.toolCall.status === ToolCallStatus.Completed);
		assert.deepEqual(part.toolCall.content, [
			{ type: "text", text: "Read image file [image/png]" },
			{ type: "embeddedResource", data: ONE_PIXEL_PNG, contentType: "image/png" },
		]);
	});

	it("times a turn until the agent's last message", (t) => {
		t.mock.timers.enable({ apis: ["Date"] });
		const manager = session();
		user(manager, "answered");
		t.mock.timers.tick(1_500);
		const answer = assistant(manager, "answer");
		// Kept with the turn, but run an hour later.
		t.mock.timers.tick(3_600_000);
		manager.appendMessage({
			role: "bashExecution",
			command: "ls",
			output: "notes.txt",
			exitCode: 0,
			timestamp: 0,
		} as never);
		manager.appendCompaction("summary", answer, 100);

		user(manager, "ended by a tool");
		t.mock.timers.tick(1_000);
		assistant(manager, [{ type: "toolCall", id: "call-1", name: "finish", arguments: {} }], "toolUse");
		t.mock.timers.tick(2_000);
		// A tool can end the run, leaving its result as the turn's last message.
		toolResult(manager, "call-1", "finish", "done");

		user(manager, "never answered");

		assert.deepEqual(
			rebuildHistoryFromSession(manager).turns.map((turn) => turn.duration),
			[1_500, 3_000, undefined],
		);
	});

	it("keeps consecutive reasoning in one part until an answer or tool call, as it streamed live", () => {
		const manager = session();
		const opened = user(manager, "think it through");
		const failed = assistant(
			manager,
			[
				{ type: "thinking", thinking: "First" },
				{ type: "thinking", thinking: "Second" },
			],
			"error",
			"temporary failure",
		);
		const tooling = assistant(
			manager,
			[
				{ type: "thinking", thinking: "Third" },
				{ type: "text", text: "Answer" },
				{ type: "thinking", thinking: "Check" },
				{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "notes.txt" } },
			],
			"toolUse",
		);
		toolResult(manager, "call-1", "read", "notes");
		const answered = assistant(manager, [
			{ type: "thinking", thinking: "Next" },
			{ type: "text", text: "Done" },
		]);

		const turn = must(rebuildHistoryFromSession(manager).turns[0]);
		const id = (entry: string, index: number): string => `turn-${opened}:${entry}:${index}`;
		assert.deepEqual(
			turn.responseParts.map((part) => (part.kind === ResponsePartKind.ToolCall ? part.kind : part)),
			[
				{ kind: ResponsePartKind.Reasoning, id: id(failed, 0), content: "First\n\nSecond\n\nThird" },
				{ kind: ResponsePartKind.Markdown, id: id(tooling, 1), content: "Answer" },
				{ kind: ResponsePartKind.Reasoning, id: id(tooling, 2), content: "Check" },
				ResponsePartKind.ToolCall,
				{ kind: ResponsePartKind.Reasoning, id: id(answered, 0), content: "Next" },
				{ kind: ResponsePartKind.Markdown, id: id(answered, 1), content: "Done" },
			],
		);
	});
});

it("reads a skill pi expanded back as the command that ran it", async (t) => {
	const { agentDir, workspace } = usePiEnvironment(t);
	mkdirSync(join(agentDir, "skills", "review"), { recursive: true });
	writeFileSync(
		join(agentDir, "skills", "review", "SKILL.md"),
		"---\nname: review\ndescription: Review code\n---\nBe thorough.\n",
	);
	const manager = SessionManager.inMemory(workspace);
	let backend: InProcessPiBackend | undefined;
	try {
		backend = await InProcessPiBackend.create({ cwd: workspace, sessionManager: manager });
		const faux = createFauxCore({});
		faux.setResponses([fauxAssistantMessage("Reviewed."), fauxAssistantMessage("Reviewed again.")]);
		backend.session.agent.streamFunction = faux.stream as never;

		await backend.prompt("/skill:review src/index.ts");
		await backend.prompt("/skill:review");

		assert.deepEqual(
			rebuildHistoryFromSession(manager, { turnIdPrefix: "skill" }).turns.map((turn) => turn.message.text),
			["/skill:review src/index.ts", "/skill:review"],
		);
	} finally {
		await backend?.dispose();
	}
});

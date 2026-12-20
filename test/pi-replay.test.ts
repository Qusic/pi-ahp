/**
 * Replays captured provider streams through the current pi and then through the
 * host mapper. The comparison stops at AHP-visible turn state: pi may change
 * event chunking or add internal events without breaking this adapter.
 */

import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { type AgentSessionEvent, SessionManager } from "@earendil-works/pi-coding-agent";
import {
	type ChatState,
	chatReducer,
	ResponsePartKind,
	type StateAction,
	type Turn,
} from "@microsoft/agent-host-protocol";
import { initialChatState } from "../src/channels/chat.ts";
import { TurnMapper } from "../src/pi/event-mapper.ts";
import { rebuildHistoryFromSession } from "../src/pi/history.ts";
import { userTurnStarted } from "./support/actions.ts";
import { loadRecordedFixtures } from "./support/recorded-fixtures.ts";
import { createReplayEnvironment, type ReplayEnvironment, replayTurns } from "./support/replay.ts";
import { assertValid } from "./support/schema.ts";

const fixtures = loadRecordedFixtures();

function settledRuns(events: readonly AgentSessionEvent[]): AgentSessionEvent[][] {
	const runs: AgentSessionEvent[][] = [];
	let current: AgentSessionEvent[] = [];
	for (const event of events) {
		current.push(event);
		if (event.type === "agent_settled") {
			runs.push(current);
			current = [];
		}
	}
	// Manual compaction events can follow the last prompt and have no AHP turn.
	// An unmatched agent run, on the other hand, means replay never settled.
	assert.equal(
		current.some((event) => event.type === "agent_start"),
		false,
		"last agent run never settled",
	);
	return runs;
}

function contentShape(content: unknown): unknown {
	if (!Array.isArray(content)) return undefined;
	return content.map((block) => {
		const value = block as { type?: unknown; text?: unknown };
		return {
			type: value.type,
			...(typeof value.text === "string" ? { hasText: value.text.length > 0 } : {}),
		};
	});
}

function partShape(part: Turn["responseParts"][number]): unknown {
	switch (part.kind) {
		case ResponsePartKind.Markdown:
		case ResponsePartKind.Reasoning:
			return { kind: part.kind, content: part.content };
		case ResponsePartKind.ToolCall: {
			const call = part.toolCall as typeof part.toolCall & {
				success?: boolean;
				pastTenseMessage?: string;
				toolInput?: string;
				content?: unknown;
				error?: unknown;
			};
			return {
				kind: part.kind,
				toolName: call.toolName,
				status: call.status,
				success: call.success,
				displayName: call.displayName,
				invocationMessage: call.invocationMessage,
				pastTenseMessage: call.pastTenseMessage,
				toolInput: call.toolInput,
				content: contentShape(call.content),
				hasError: call.error !== undefined,
			};
		}
		case ResponsePartKind.Error:
			return { kind: part.kind, error: part.error };
		default:
			return { kind: part.kind };
	}
}

function turnShape(turn: Turn): unknown {
	return {
		state: turn.state,
		message: turn.message.text,
		responseParts: turn.responseParts.map(partShape),
		usage: turn.usage,
	};
}

/**
 * A turn as a client receives it, but for its ids, which live mapping and a
 * rebuild each generate, and its timing, which only live mapping measures.
 * JSON drops undefined fields, as the wire does.
 */
function withoutIdsOrTiming(turn: Turn): unknown {
	const responseParts = turn.responseParts.map((part) => {
		switch (part.kind) {
			case ResponsePartKind.Markdown:
				return { ...part, id: undefined };
			case ResponsePartKind.Reasoning:
				// pi streams "\n\n" after each part of a reasoning summary but stores the
				// parts joined, so live reasoning can end in blank lines a rebuild never sees.
				return { ...part, id: undefined, startedAt: undefined, duration: undefined, content: part.content.trimEnd() };
			default:
				return part;
		}
	});
	return JSON.parse(
		JSON.stringify({ ...turn, id: undefined, startedAt: undefined, duration: undefined, responseParts }),
	);
}

/** Maps each independent prompt run and removes timing and generated IDs. */
function ahpBehavior(
	sessionId: string,
	events: readonly AgentSessionEvent[],
	prompt: string,
	shape: (turn: Turn) => unknown = turnShape,
): unknown[] {
	return settledRuns(events).map((run, index) => {
		const turnId = `replay-${index}`;
		const mapper = new TurnMapper(turnId, 0, { sessionId });
		const actions: StateAction[] = [
			userTurnStarted(turnId, index === 0 ? prompt : `follow-up-${index}`, "1970-01-01T00:00:00.000Z"),
		];
		for (const event of run) actions.push(...mapper.handle(event));
		actions.push(...mapper.finish());
		for (const action of actions) {
			assertValid("actions", "StateAction", action, `non-conforming ${action.type}`);
		}

		let state = initialChatState(`ahp-chat:/replay-${index}`, "Replay");
		for (const action of actions) state = chatReducer(state, action as never);
		assert.equal(state.activeTurn, undefined);
		return (state as ChatState).turns.map(shape);
	});
}

describe("recorded provider streams preserve AHP-visible behavior", { concurrency: false }, () => {
	let environment: ReplayEnvironment;

	before(() => {
		environment = createReplayEnvironment();
	});

	after(() => {
		environment.close();
	});

	for (const { scenario, fixture } of fixtures) {
		it(fixture.name, async () => {
			assert.ok(fixture.turns.length > 0, `${fixture.name}: no recorded provider turns`);
			const { events } = await replayTurns(fixture, scenario, environment);
			assert.deepEqual(
				ahpBehavior("replay", events, fixture.prompt),
				ahpBehavior("replay", fixture.events, fixture.prompt),
				`${fixture.name}: current pi events no longer produce the recorded AHP behavior`,
			);
		});
	}
});

describe("history reloaded from pi's session file reads as it did live", { concurrency: false }, () => {
	let environment: ReplayEnvironment;

	before(() => {
		environment = createReplayEnvironment();
	});

	after(() => {
		environment.close();
	});

	for (const { scenario, fixture } of fixtures) {
		// pi does not record that a manual compaction came after the prompt rather
		// than inside it, so the rebuild keeps its notice with the last turn.
		if (scenario.followUp?.compact) continue;
		it(fixture.name, async () => {
			const { events, sessionFile } = await replayTurns(fixture, scenario, environment);
			const session = SessionManager.open(sessionFile);
			assert.deepEqual(
				rebuildHistoryFromSession(session).turns.map(withoutIdsOrTiming),
				ahpBehavior(session.getSessionId(), events, fixture.prompt, withoutIdsOrTiming).flat(),
			);
		});
	}
});

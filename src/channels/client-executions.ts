/**
 * Mirrors the chat's client tool calls into the session's `inputNeeded` list.
 *
 * A client such as VS Code runs a client tool only when it finds a
 * `toolClientExecution` entry for it in `SessionState.inputNeeded`; it does not
 * act on the chat's tool call parts alone. The entries are derived from the
 * chat after every change, so they appear when a call starts running for its
 * client and go when it completes, is cancelled, its turn ends, or its client
 * leaves.
 */

import {
	ActionType,
	type ChatState,
	ResponsePartKind,
	SessionInputRequestKind,
	type SessionState,
	type SessionToolClientExecutionRequest,
	type StateAction,
	ToolCallContributorKind,
	ToolCallStatus,
	type URI,
} from "@microsoft/agent-host-protocol";

/** The entry id for a call: unique within the session, stable across updates. */
export function clientExecutionId(chat: URI, toolCallId: string): string {
	return `${chat}#${toolCallId}`;
}

function runningClientCalls(chat: URI, state: ChatState | undefined): SessionToolClientExecutionRequest[] {
	const turn = state?.activeTurn;
	if (!turn) return [];
	const requests: SessionToolClientExecutionRequest[] = [];
	for (const part of turn.responseParts) {
		if (part.kind !== ResponsePartKind.ToolCall) continue;
		const call = part.toolCall;
		if (call.status !== ToolCallStatus.Running) continue;
		const contributor = call.contributor;
		if (contributor?.kind !== ToolCallContributorKind.Client || !contributor.clientId) continue;
		requests.push({
			id: clientExecutionId(chat, call.toolCallId),
			kind: SessionInputRequestKind.ToolClientExecution,
			chat,
			turnId: turn.id,
			clientId: contributor.clientId,
			toolCall: call,
		});
	}
	return requests;
}

/**
 * The session actions that bring `inputNeeded` in line with the chat's running
 * client calls. Entries of other kinds, and entries for other chats, are left
 * alone.
 */
export function clientExecutionActions(
	session: SessionState | undefined,
	chat: URI,
	state: ChatState | undefined,
): StateAction[] {
	const wanted = runningClientCalls(chat, state);
	const current = (session?.inputNeeded ?? []).filter(
		(request) => request.kind === SessionInputRequestKind.ToolClientExecution && request.chat === chat,
	);
	const actions: StateAction[] = [];
	for (const request of current) {
		if (!wanted.some((next) => next.id === request.id)) {
			actions.push({ type: ActionType.SessionInputNeededRemoved, id: request.id });
		}
	}
	for (const request of wanted) {
		const existing = current.find((entry) => entry.id === request.id);
		if (!existing || JSON.stringify(existing) !== JSON.stringify(request)) {
			actions.push({ type: ActionType.SessionInputNeededSet, request });
		}
	}
	return actions;
}

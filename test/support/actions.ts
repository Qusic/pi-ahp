/** Chat actions a test starts turns with. */

import { ActionType, MessageKind, type StateAction } from "@microsoft/agent-host-protocol";

/** Builds the `chat/turnStarted` action for a user message. */
export function userTurnStarted(turnId: string, text: string, startedAt: string): StateAction {
	return {
		type: ActionType.ChatTurnStarted,
		turnId,
		startedAt,
		message: { text, origin: { kind: MessageKind.User } },
	};
}

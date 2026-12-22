/**
 * Channel URI scheme helpers.
 *
 * Channels are the routing key for the whole protocol: every command and every
 * notification carries `params.channel`, so `(method, channel)` is enough to
 * dispatch a message.
 *
 * @see https://microsoft.github.io/agent-host-protocol/specification/subscriptions
 */

import type { URI } from "@microsoft/agent-host-protocol";

export const ROOT_CHANNEL = "ahp-root://";

const SESSION_SCHEME = "ahp-session:";
const CHAT_SCHEME = "ahp-chat:";
const TERMINAL_SCHEME = "ahp-terminal:";
const CHANGESET_SCHEME = "ahp-changeset:";
export const RESOURCE_WATCH_SCHEME = "ahp-resource-watch:";

export type ChannelKind = "root" | "session" | "chat" | "terminal" | "changeset" | "resourceWatch";

/** Whether an action namespace belongs to the reducer behind a channel. */
export function actionBelongsToChannel(type: unknown, kind: ChannelKind): boolean {
	return typeof type === "string" && type.startsWith(`${kind}/`);
}

function isRootChannel(uri: URI): boolean {
	return uri === ROOT_CHANNEL;
}

function isSessionChannel(uri: URI): boolean {
	return uri.startsWith(`${SESSION_SCHEME}/`);
}

export function isChatChannel(uri: URI): boolean {
	return uri.startsWith(`${CHAT_SCHEME}/`);
}

/**
 * Classifies a channel URI, or `undefined` for a scheme this host does not
 * serve.
 *
 * Deliberately strict: it drives `subscribe`, where guessing wrong would create
 * a channel with the wrong reducer. A command that creates a resource can
 * register its client-chosen URI with an explicit kind instead.
 */
export function channelKind(uri: URI): ChannelKind | undefined {
	if (isRootChannel(uri)) {
		return "root";
	}
	if (isSessionChannel(uri)) {
		return "session";
	}
	if (isChatChannel(uri)) {
		return "chat";
	}
	if (uri.startsWith(`${TERMINAL_SCHEME}/`)) {
		return "terminal";
	}
	if (uri.startsWith(`${CHANGESET_SCHEME}/`)) {
		return "changeset";
	}
	if (uri.startsWith(`${RESOURCE_WATCH_SCHEME}/`)) {
		return "resourceWatch";
	}
	return undefined;
}

/** The `<id>` of `<scheme>/<id>`, when it is a single non-empty path segment. */
function singleSegmentId(uri: URI, scheme: string): string | undefined {
	const id = uri.startsWith(`${scheme}/`) ? uri.slice(scheme.length + 1) : "";
	return /^[^/?#]+$/.test(id) ? id : undefined;
}

/** `ahp-session:/<id>` → `<id>`. Returns `undefined` when the URI is not a session. */
export function sessionIdFromUri(uri: URI): string | undefined {
	return singleSegmentId(uri, SESSION_SCHEME);
}

export function sessionUri(sessionId: string): URI {
	return `${SESSION_SCHEME}/${sessionId}`;
}

/** `ahp-chat:/<id>` → `<id>`. Returns `undefined` when the URI is not a chat. */
export function chatIdFromUri(uri: URI): string | undefined {
	return singleSegmentId(uri, CHAT_SCHEME);
}

export function chatUri(chatId: string): URI {
	return `${CHAT_SCHEME}/${chatId}`;
}

/**
 * The terminal a tool call's shell output is reported under. It carries the
 * session, since a forked session repeats its parent's tool call ids.
 *
 * A tool call id is whatever the model's provider made it, and URI libraries
 * differ in which characters they escape, so a client could subscribe with
 * the URI spelled differently. The id is written in base64url: letters,
 * digits, `-` and `_`, which no library escapes.
 */
export function toolTerminalUri(sessionId: string, toolCallId: string): URI {
	return `${TERMINAL_SCHEME}/${sessionId}/${Buffer.from(toolCallId).toString("base64url")}`;
}

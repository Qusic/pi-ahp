/** Shared display-title rules for live, catalogued, and hydrated sessions. */

import type { SessionEntry, SessionManager } from "@earendil-works/pi-coding-agent";
import { textFromPiUserContent } from "./user-message.ts";

export const NEW_SESSION_TITLE = "New Session";
const UNTITLED_SESSION_TITLE = "Untitled session";
const TITLE_FALLBACK_LENGTH = 60;

/** The first thing a user wrote in a session, on any branch, as pi's session list takes it. */
export function firstUserText(entries: readonly SessionEntry[]): string | undefined {
	for (const entry of entries) {
		if (entry.type !== "message" || entry.message.role !== "user") continue;
		const text = textFromPiUserContent(entry.message.content).trim();
		if (text) return text;
	}
	return undefined;
}

/** pi displays the first user message when no explicit session name exists. */
export function fallbackSessionTitle(text: string | undefined): string | undefined {
	const collapsed = text?.replace(/\s+/gu, " ").trim() ?? "";
	if (!collapsed) {
		return undefined;
	}
	return collapsed.length > TITLE_FALLBACK_LENGTH ? `${collapsed.slice(0, TITLE_FALLBACK_LENGTH - 1)}…` : collapsed;
}

/** What pi's session list shows for a stored session: its name, or else its first message. */
export function sessionTitleOf(manager: SessionManager): string {
	return (
		manager.getSessionName() ?? fallbackSessionTitle(firstUserText(manager.getEntries())) ?? UNTITLED_SESSION_TITLE
	);
}

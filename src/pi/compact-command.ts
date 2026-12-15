/** What a `/compact` message asks for. */
export interface CompactCommand {
	/** What the summary should focus on, when the message says. */
	readonly instructions: string | undefined;
}

/** Only a leading, exact command is special; paths and ordinary prose are untouched. */
export function parseCompact(text: string): CompactCommand | undefined {
	const match = /^\/compact(?:\s+([\s\S]*))?$/u.exec(text.trimEnd());
	return match ? { instructions: match[1]?.trim() || undefined } : undefined;
}

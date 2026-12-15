/**
 * `/compact`, which this host runs itself.
 *
 * pi handles `/compact` in its own interface rather than in `prompt()`, where
 * it would reach the model as plain text, so a message that is the command
 * compacts the conversation through pi's `compact()`, in a turn of its own.
 */

/** The command's name, without the `/`. */
export const COMPACT_COMMAND = "compact";

/** What a `/compact` message asks for. */
export interface CompactCommand {
	/** What the summary should focus on, when the message says. */
	readonly instructions: string | undefined;
}

/**
 * The `/compact` a message is. Like pi, this reads a command only when it opens
 * the message, so paths and prose that mention `/compact` are left alone.
 */
export function parseCompact(text: string): CompactCommand | undefined {
	const match = /^\/(\S+)(?:\s+([\s\S]*))?$/u.exec(text.trimEnd());
	return match?.[1] === COMPACT_COMMAND ? { instructions: match[2] } : undefined;
}

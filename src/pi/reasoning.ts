/**
 * How the pieces of one reasoning run join, live or rebuilt from pi's session.
 *
 * AHP times a contiguous run of reasoning rather than a provider's block, so
 * consecutive reasoning blocks, even across assistant messages, share one part.
 * Each piece starts a paragraph of its own.
 */

/** What goes between a run's text so far and its next piece. */
export function reasoningSeparator(before: string): string {
	return before.endsWith("\n\n") ? "" : "\n\n";
}

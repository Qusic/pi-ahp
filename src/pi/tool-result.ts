/** How pi's tool results read in the protocol, whether live or rebuilt from pi's session. */

import { type ToolCallResult, type ToolResultContent, ToolResultContentType } from "@microsoft/agent-host-protocol";

function textContent(text: string): ToolResultContent[] {
	return [{ type: ToolResultContentType.Text, text }];
}

/**
 * The unified diff pi computes for an edit, if this result carries one.
 *
 * `edit` is the only built-in tool that reports structured details, and its
 * text says how many blocks were replaced — a count the client cannot render
 * or check. The patch beside it is the part worth showing, in the same
 * monospace block a shell command gets.
 */
function editPatch(result: unknown): string | undefined {
	const patch = (result as { details?: { patch?: unknown } } | undefined)?.details?.patch;
	return typeof patch === "string" && patch.length > 0 ? patch : undefined;
}

/** The text a pi tool result reports: its text blocks, joined. */
function reportedText(result: unknown): string | undefined {
	const blocks = (result as { content?: unknown[] } | undefined)?.content;
	if (!Array.isArray(blocks)) {
		return undefined;
	}
	const texts = blocks
		.filter((block): block is { type: "text"; text: string } => (block as { type?: string })?.type === "text")
		.map((block) => block.text)
		.filter((text) => text.length > 0);
	return texts.length > 0 ? texts.join("\n") : undefined;
}

/** Flattens pi's tool result content blocks into the protocol's text blocks. */
export function toolResultContent(result: unknown): ToolResultContent[] | undefined {
	const text = reportedText(result);
	return text === undefined ? undefined : textContent(text);
}

/**
 * The result of a call pi finished.
 *
 * `finished` is how the call reads once done, so the completed line names the
 * same subject the running one did rather than dropping back to the tool.
 */
export function toolCallResult(finished: string, result: unknown, isError: boolean): ToolCallResult {
	const text = editPatch(result) ?? reportedText(result);
	const pastTenseMessage = isError ? `${finished} failed` : finished;
	return {
		success: !isError,
		pastTenseMessage,
		...(text === undefined ? {} : { content: textContent(text) }),
		// A failed tool has already said why — an ENOENT naming the path it could
		// not open, a non-zero exit with its stderr. That text is what belongs in
		// `error.message`, which is where a client looks; restating the call there
		// leaves the reason visible only to clients that also render content.
		...(isError ? { error: { message: text?.trim() || pastTenseMessage } } : {}),
	};
}

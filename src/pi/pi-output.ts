/** How pi's output reads in AHP, the same live or rebuilt from pi's session. */

import {
	type ErrorResponsePart,
	ResponsePartKind,
	type SystemNotificationResponsePart,
	type ToolCallResult,
	type ToolResultContent,
	ToolResultContentType,
	type UsageInfo,
} from "@microsoft/agent-host-protocol";
import { normalizeImageMimeType } from "./image-mime.ts";
import { modelSelectionId } from "./models.ts";

/** Token counts pi reports for one assistant message. */
export interface PiUsage {
	readonly input: number;
	readonly output: number;
	readonly cacheRead: number;
	readonly cacheWrite: number;
}

/**
 * What one of pi's assistant messages used. Like pi's own context count, it
 * leaves out a reply that was aborted, failed or reported no tokens.
 */
export function usageOf(message: {
	readonly provider?: string;
	readonly model?: string;
	readonly stopReason?: string;
	readonly usage?: PiUsage;
}): UsageInfo | undefined {
	const { provider, model, stopReason, usage } = message;
	if (!usage || stopReason === "aborted" || stopReason === "error") return undefined;
	// Clients take inputTokens as the whole prompt and cacheReadTokens as the
	// cached part of it, while pi reports each kind of input separately.
	const inputTokens = usage.input + usage.cacheRead + usage.cacheWrite;
	if (inputTokens + usage.output === 0) return undefined;
	return {
		inputTokens,
		outputTokens: usage.output,
		cacheReadTokens: usage.cacheRead,
		// As the model list names it, so clients can look it up.
		...(provider && model ? { model: modelSelectionId({ provider, id: model }) } : {}),
	};
}

/** How a turn ended, or how it stands so far. */
export type TurnResult =
	| { readonly outcome: "complete" | "cancelled" }
	| { readonly outcome: "error"; readonly message: string | undefined };

/**
 * How one of pi's assistant messages leaves its turn, or undefined while it is
 * still pending. A later attempt in the same turn can still replace it.
 */
export function turnResultOf(message: {
	readonly stopReason?: string;
	readonly errorMessage?: string | undefined;
}): TurnResult | undefined {
	const { stopReason } = message;
	if (stopReason === "aborted") return { outcome: "cancelled" };
	if (stopReason === "error") return { outcome: "error", message: message.errorMessage };
	return stopReason && stopReason !== "pending" ? { outcome: "complete" } : undefined;
}

/** The part a failed turn ends with. */
export function agentRunFailure(message: string | undefined): ErrorResponsePart {
	return {
		kind: ResponsePartKind.Error,
		error: { errorType: "agentRunFailed", message: message ?? "The agent run failed" },
	};
}

/** Compaction changes the model's context, not the user's visible transcript. */
export const COMPACTION_NOTICE = "Conversation compacted. Earlier messages remain available in history.";

export function compactionNotification(): SystemNotificationResponsePart {
	return { kind: ResponsePartKind.SystemNotification, content: COMPACTION_NOTICE };
}

/**
 * What goes between a reasoning run's text so far and its next piece.
 *
 * AHP times a contiguous run of reasoning rather than a provider's block, so
 * consecutive reasoning blocks, even across assistant messages, share one part.
 * Each piece starts a paragraph of its own.
 */
export function reasoningSeparator(before: string): string {
	return before.endsWith("\n\n") ? "" : "\n\n";
}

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

/** The images a pi tool result reports, such as an image file `read` opened. */
function reportedImages(result: unknown): ToolResultContent[] {
	const blocks = (result as { content?: unknown[] } | undefined)?.content;
	if (!Array.isArray(blocks)) {
		return [];
	}
	return blocks.flatMap((block): ToolResultContent[] => {
		const { type, data, mimeType } = (block ?? {}) as { type?: unknown; data?: unknown; mimeType?: unknown };
		const contentType = typeof mimeType === "string" ? normalizeImageMimeType(mimeType) : undefined;
		return type === "image" && typeof data === "string" && data.length > 0 && contentType
			? [{ type: ToolResultContentType.EmbeddedResource, data, contentType }]
			: [];
	});
}

function resultContent(text: string | undefined, result: unknown): ToolResultContent[] | undefined {
	const content = [...(text === undefined ? [] : textContent(text)), ...reportedImages(result)];
	return content.length > 0 ? content : undefined;
}

/** Maps pi's tool result content blocks onto the protocol's text and image blocks. */
export function toolResultContent(result: unknown): ToolResultContent[] | undefined {
	return resultContent(reportedText(result), result);
}

/**
 * The result of a call pi finished.
 *
 * `finished` is how the call reads once done, so the completed line names the
 * same subject the running one did rather than dropping back to the tool.
 */
export function toolCallResult(finished: string, result: unknown, isError: boolean): ToolCallResult {
	const text = editPatch(result) ?? reportedText(result);
	const content = resultContent(text, result);
	const pastTenseMessage = isError ? `${finished} failed` : finished;
	return {
		success: !isError,
		pastTenseMessage,
		...(content === undefined ? {} : { content }),
		// A failed tool has already said why — an ENOENT naming the path it could
		// not open, a non-zero exit with its stderr. That text is what belongs in
		// `error.message`, which is where a client looks; restating the call there
		// leaves the reason visible only to clients that also render content.
		...(isError ? { error: { message: text?.trim() || pastTenseMessage } } : {}),
	};
}

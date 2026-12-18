/** Reconstructs the protocol-visible part of a user message stored by pi. */

import { parseSkillBlock } from "@earendil-works/pi-coding-agent";
import {
	type Message,
	type MessageAttachment,
	MessageAttachmentKind,
	MessageKind,
} from "@microsoft/agent-host-protocol";
import { piImages } from "./image-mime.ts";

interface PiContentBlock {
	readonly type?: unknown;
	readonly text?: unknown;
}

function blocksOf(content: unknown): PiContentBlock[] {
	return Array.isArray(content)
		? content.filter((block): block is PiContentBlock => typeof block === "object" && block !== null)
		: [];
}

/**
 * The text a user sent, as pi's own views show it: a skill pi expanded into
 * the message reads as the command that ran it.
 */
export function textFromPiUserContent(content: unknown): string {
	const text = storedText(content);
	const skill = parseSkillBlock(text);
	return skill ? `/skill:${skill.name}${skill.userMessage ? ` ${skill.userMessage}` : ""}` : text;
}

function storedText(content: unknown): string {
	if (typeof content === "string") {
		return content;
	}
	return blocksOf(content)
		.filter((block) => block.type === "text" && typeof block.text === "string")
		.map((block) => block.text as string)
		.join("");
}

function imageAttachments(content: unknown): MessageAttachment[] {
	return piImages(content).map((image, index) => ({
		type: MessageAttachmentKind.EmbeddedResource,
		label: `Image ${index + 1}`,
		displayKind: "image",
		...image,
	}));
}

/**
 * pi persists image bytes but not client-side labels, so replay uses stable
 * ordinal labels while preserving the actual image and MIME type.
 */
export function userMessageFromPiContent(content: unknown): Message {
	const attachments = imageAttachments(content);
	return {
		text: textFromPiUserContent(content),
		origin: { kind: MessageKind.User },
		...(attachments.length > 0 ? { attachments } : {}),
	};
}

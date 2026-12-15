/**
 * pi's slash commands as AHP completions.
 *
 * AHP leaves the text that runs a customization to the host: a client asks
 * for completions after `/` and inserts what comes back. pi runs a skill as
 * `/skill:<name>` and a prompt template as `/<name>`, and only when the command
 * opens the message. An extension's commands run the same way, as `/<name>`.
 */

import {
	type CompletionItem,
	type Customization,
	CustomizationType,
	MessageAttachmentKind,
} from "@microsoft/agent-host-protocol";
import { pathToFileUri } from "../core/uri.ts";

/** The character that opens a slash command. */
export const SLASH_TRIGGER = "/";

/**
 * The attachment kind of a command's chip, which VS Code shows as a skill and
 * sends back with the message. AHP does not define it. Prompt templates use it
 * too: VS Code would send any other kind back as a plain file reference.
 */
export const SLASH_COMMAND_DISPLAY_KIND = "skill";

/**
 * pi's own command for compacting the conversation. The chat driver runs a
 * message that opens with it as a compaction, never as a prompt.
 */
const COMPACT_COMMAND = "compact";

export interface SlashToken {
	/** Offset just past the token. */
	readonly end: number;
	/** Everything after the `/`. */
	readonly query: string;
}

/** Finds the command the cursor sits in, which pi runs only when it opens the message. */
export function findSlashCommand(text: string, offset: number): SlashToken | undefined {
	const end = Math.max(0, Math.min(offset, text.length));
	if (end === 0 || !text.startsWith(SLASH_TRIGGER)) {
		return undefined;
	}
	const query = text.slice(SLASH_TRIGGER.length, end);
	return /\s/u.test(query) ? undefined : { end, query };
}

/**
 * A command a pi extension registered. AHP has no customization for extensions,
 * so these come from the running agent rather than from the session's list.
 */
export interface ExtensionCommand {
	/** What pi runs it as, without the `/`. */
	readonly name: string;
	readonly description?: string;
	/** The extension's file, which the chip points to. pi's built-in extensions have none. */
	readonly path?: string;
}

/**
 * The skills, prompt templates and extension commands pi can run whose command
 * or name starts with what was typed, each inserted as its command and attached
 * as its chip.
 */
export function slashCommandItems(
	customizations: readonly Customization[],
	token: SlashToken,
	extensionCommands: readonly ExtensionCommand[] = [],
): CompletionItem[] {
	const query = token.query.toLowerCase();
	// pi runs an extension's command before a skill or template of the same name.
	const extensionNames = new Set(extensionCommands.map((command) => command.name));
	const items: CompletionItem[] = [];
	const compact = `${SLASH_TRIGGER}${COMPACT_COMMAND} `;
	if (COMPACT_COMMAND.startsWith(query)) {
		items.push({
			insertText: compact,
			rangeStart: 0,
			rangeEnd: token.end,
			// A built-in command has no file to point at. An empty simple attachment
			// shows the chip and adds nothing to what pi receives.
			attachment: {
				type: MessageAttachmentKind.Simple,
				label: `${SLASH_TRIGGER}${COMPACT_COMMAND}`,
				displayKind: SLASH_COMMAND_DISPLAY_KIND,
				modelRepresentation: "",
				_meta: { description: "Compact the conversation, with optional instructions for the summary" },
			},
		});
	}
	for (const child of customizations.flatMap((container) => container.children ?? [])) {
		if (child.type !== CustomizationType.Skill && child.type !== CustomizationType.Prompt) continue;
		const command = child.type === CustomizationType.Skill ? `skill:${child.name}` : child.name;
		// pi reads a command up to its first space, so a name with one cannot run.
		if (/\s/u.test(child.name)) continue;
		// A message opening with /compact always compacts, so a template of that name cannot run.
		if (command === COMPACT_COMMAND) continue;
		if (extensionNames.has(command)) continue;
		if (!command.toLowerCase().startsWith(query) && !child.name.toLowerCase().startsWith(query)) continue;
		items.push({
			insertText: `${SLASH_TRIGGER}${command} `,
			rangeStart: 0,
			rangeEnd: token.end,
			attachment: {
				type: MessageAttachmentKind.Resource,
				label: `${SLASH_TRIGGER}${command}`,
				displayKind: SLASH_COMMAND_DISPLAY_KIND,
				uri: child.uri,
				_meta: { ...(child.description ? { description: child.description } : {}), ...child._meta },
			},
		});
	}
	for (const command of extensionCommands) {
		if (/\s/u.test(command.name) || !command.name.toLowerCase().startsWith(query)) continue;
		const label = `${SLASH_TRIGGER}${command.name}`;
		const meta = command.description ? { description: command.description } : {};
		items.push({
			insertText: `${label} `,
			rangeStart: 0,
			rangeEnd: token.end,
			// Without a file to point at, the chip adds nothing to the prompt.
			attachment: command.path
				? {
						type: MessageAttachmentKind.Resource,
						label,
						displayKind: SLASH_COMMAND_DISPLAY_KIND,
						uri: pathToFileUri(command.path),
						_meta: meta,
					}
				: {
						type: MessageAttachmentKind.Simple,
						label,
						displayKind: SLASH_COMMAND_DISPLAY_KIND,
						modelRepresentation: "",
						_meta: meta,
					},
		});
	}
	return items.sort((a, b) => a.insertText.localeCompare(b.insertText));
}

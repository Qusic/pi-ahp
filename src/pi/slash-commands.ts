/**
 * pi's slash commands as AHP completions.
 *
 * AHP leaves the text that runs a customization to the host: a client asks
 * for completions after `/` and inserts what comes back. pi runs a skill as
 * `/skill:<name>` and a prompt template as `/<name>`, and only when the command
 * opens the message. An extension's commands run the same way, as `/<name>`,
 * and so does `/compact`, which this host runs as pi's compaction.
 */

import {
	type CompletionItem,
	type Customization,
	CustomizationType,
	MessageAttachmentKind,
	type URI,
} from "@microsoft/agent-host-protocol";
import { pathToFileUri } from "../core/uri.ts";
import { COMPACT_COMMAND } from "./compact-command.ts";

/** The character that opens a slash command. */
export const SLASH_TRIGGER = "/";

/**
 * The attachment kind of a command's chip, which VS Code shows as a skill and
 * sends back with the message. AHP does not define it. Prompt templates use it
 * too: VS Code would send any other kind back as a plain file reference.
 */
export const SLASH_COMMAND_DISPLAY_KIND = "skill";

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

/** A command pi can run, before it becomes a completion. */
interface SlashCommand {
	/** What follows the `/`, such as `skill:review`. */
	readonly command: string;
	/** The bare name, such as a skill's `review`, which the query may also match. */
	readonly name?: string;
	/** The command's file, which the chip points to. */
	readonly uri?: URI;
	readonly meta: Record<string, unknown>;
}

/** This host runs `/compact` before pi sees the message. */
const COMPACT: SlashCommand = {
	command: COMPACT_COMMAND,
	meta: { description: "Compact the conversation, with optional instructions for the summary" },
};

/**
 * The commands pi can run whose command or name starts with what was typed,
 * each inserted as its command and attached as its chip.
 */
export function slashCommandItems(
	token: SlashToken,
	customizations: readonly Customization[],
	extensionCommands: readonly ExtensionCommand[],
): CompletionItem[] {
	// When names collide, only the first of these runs: /compact never reaches
	// pi, which runs an extension's command before a skill or template.
	const commands = [
		COMPACT,
		...extensionCommands.map(extensionSlashCommand),
		...customizations.flatMap(customizationSlashCommands),
	];
	const query = token.query.toLowerCase();
	const taken = new Set<string>();
	const items: CompletionItem[] = [];
	for (const { command, name, uri, meta } of commands) {
		if (taken.has(command)) continue;
		taken.add(command);
		// pi reads a command up to its first space, so one with a space cannot run.
		if (/\s/u.test(command)) continue;
		if (!command.toLowerCase().startsWith(query) && !name?.toLowerCase().startsWith(query)) continue;
		const label = `${SLASH_TRIGGER}${command}`;
		items.push({
			insertText: `${label} `,
			rangeStart: 0,
			rangeEnd: token.end,
			// Without a file to point at, the chip adds nothing to the prompt.
			attachment: uri
				? { type: MessageAttachmentKind.Resource, label, displayKind: SLASH_COMMAND_DISPLAY_KIND, uri, _meta: meta }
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

function extensionSlashCommand(command: ExtensionCommand): SlashCommand {
	return {
		command: command.name,
		...(command.path ? { uri: pathToFileUri(command.path) } : {}),
		meta: command.description ? { description: command.description } : {},
	};
}

/** The skills and prompt templates a customization holds, as pi runs them. */
function customizationSlashCommands(container: Customization): SlashCommand[] {
	return (container.children ?? []).flatMap((child) =>
		child.type === CustomizationType.Skill || child.type === CustomizationType.Prompt
			? [
					{
						command: child.type === CustomizationType.Skill ? `skill:${child.name}` : child.name,
						name: child.name,
						uri: child.uri,
						meta: { ...(child.description ? { description: child.description } : {}), ...child._meta },
					},
				]
			: [],
	);
}

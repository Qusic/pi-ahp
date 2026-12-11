/**
 * pi's skills and prompt templates as AHP customizations.
 *
 * Each directory pi loaded them from becomes a read-only directory container,
 * so any client can list what a session offers, for example in a slash-command
 * picker. Extension commands are left out: many only work with pi's own UI.
 *
 * @see https://microsoft.github.io/agent-host-protocol/guide/customizations
 */

import { basename, dirname } from "node:path";
import type { Skill } from "@earendil-works/pi-coding-agent";
import {
	type ChildCustomization,
	type Customization,
	CustomizationLoadStatus,
	CustomizationType,
	type DirectoryCustomization,
} from "@microsoft/agent-host-protocol";
import { pathToFileUri } from "../core/uri.ts";

type PiSkill = Pick<Skill, "name" | "description" | "filePath" | "disableModelInvocation">;

interface PiPromptTemplate {
	readonly name: string;
	readonly description: string;
	readonly filePath: string;
}

type Contents = CustomizationType.Skill | CustomizationType.Prompt;

/** Groups children under the directory each was loaded from, in pi's order. */
function directories(
	contents: Contents,
	entries: readonly { readonly directory: string; readonly child: ChildCustomization }[],
): DirectoryCustomization[] {
	const byDirectory = new Map<string, ChildCustomization[]>();
	for (const { directory, child } of entries) {
		const children = byDirectory.get(directory);
		if (children) children.push(child);
		else byDirectory.set(directory, [child]);
	}
	return [...byDirectory].map(([directory, children]) => {
		const uri = pathToFileUri(directory);
		return {
			type: CustomizationType.Directory,
			id: `directory:${contents}:${uri}`,
			uri,
			name: basename(directory),
			enabled: true,
			contents,
			// pi reads these once, with the session: a file written later would not appear.
			writable: false,
			load: { kind: CustomizationLoadStatus.Loaded },
			children,
		};
	});
}

export function piCustomizations(skills: readonly PiSkill[], prompts: readonly PiPromptTemplate[]): Customization[] {
	return [
		...directories(
			CustomizationType.Skill,
			skills.map((skill) => {
				const uri = pathToFileUri(skill.filePath);
				return {
					// A skill is a directory holding SKILL.md, or a markdown file by itself.
					directory:
						basename(skill.filePath) === "SKILL.md" ? dirname(dirname(skill.filePath)) : dirname(skill.filePath),
					child: {
						type: CustomizationType.Skill,
						id: `skill:${uri}`,
						uri,
						name: skill.name,
						description: skill.description,
						...(skill.disableModelInvocation ? { disableModelInvocation: true } : {}),
					},
				};
			}),
		),
		...directories(
			CustomizationType.Prompt,
			prompts.map((prompt) => {
				const uri = pathToFileUri(prompt.filePath);
				return {
					directory: dirname(prompt.filePath),
					child: {
						type: CustomizationType.Prompt,
						id: `prompt:${uri}`,
						uri,
						name: prompt.name,
						description: prompt.description,
					},
				};
			}),
		),
	];
}

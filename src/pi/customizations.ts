/**
 * pi's skills and prompt templates as AHP customizations: what a client lists
 * as usable in a session.
 *
 * Extensions are not listed. AHP has no customization for code that registers
 * commands, tools and UI, and their commands may need pi's own UI.
 */

import { basename, dirname } from "node:path";
import type { PromptTemplate, Skill, SourceInfo } from "@earendil-works/pi-coding-agent";
import {
	type Customization,
	CustomizationLoadStatus,
	CustomizationType,
	type DirectoryCustomization,
	type PluginCustomization,
	type PromptCustomization,
	type SkillCustomization,
} from "@microsoft/agent-host-protocol";
import { pathToFileUri } from "../core/uri.ts";

/** What a session loads that a user can run by name. */
export interface PiResources {
	readonly skills: readonly Skill[];
	readonly prompts: readonly PromptTemplate[];
}

/**
 * Groups resources the way pi finds them: each package becomes a plugin, and
 * everything else the directory it was found in.
 */
export function customizationsOf(resources: PiResources): Customization[] {
	const containers = new Map<string, PluginCustomization | DirectoryCustomization>();
	const place = (sourceInfo: SourceInfo, path: string, child: SkillCustomization | PromptCustomization): void => {
		const packageDirectory = sourceInfo.origin === "package" ? sourceInfo.baseDir : undefined;
		const directory = packageDirectory ?? dirname(path);
		const uri = pathToFileUri(directory);
		// A folder listed in settings for both skills and prompts is two directories.
		const id = packageDirectory ? uri : `${child.type}:${uri}`;
		let container = containers.get(id);
		if (!container) {
			const load = { kind: CustomizationLoadStatus.Loaded } as const;
			container = packageDirectory
				? { type: CustomizationType.Plugin, id, uri, name: sourceInfo.source, load, children: [] }
				: {
						type: CustomizationType.Directory,
						id,
						uri,
						name: directory,
						enabled: true,
						contents: child.type,
						// pi loads these once per session: a file written here would only load in the next one.
						writable: false,
						load,
						children: [],
					};
			containers.set(id, container);
		}
		container.children?.push(child);
	};

	for (const skill of resources.skills) {
		const uri = pathToFileUri(skill.filePath);
		// A skill is a folder holding SKILL.md, or a markdown file on its own.
		const path = basename(skill.filePath) === "SKILL.md" ? dirname(skill.filePath) : skill.filePath;
		place(skill.sourceInfo, path, {
			type: CustomizationType.Skill,
			id: uri,
			uri,
			name: skill.name,
			description: skill.description,
			...(skill.disableModelInvocation ? { disableModelInvocation: true } : {}),
		});
	}
	for (const prompt of resources.prompts) {
		const uri = pathToFileUri(prompt.filePath);
		place(prompt.sourceInfo, prompt.filePath, {
			type: CustomizationType.Prompt,
			id: uri,
			uri,
			name: prompt.name,
			description: prompt.description,
			...(prompt.argumentHint ? { _meta: { argumentHint: prompt.argumentHint } } : {}),
		});
	}
	return [...containers.values()];
}

/** pi's skills and prompt templates, shaped as its resource loader returns them. */

import { basename, dirname } from "node:path";
import type { PromptTemplate, Skill, SourceInfo } from "@earendil-works/pi-coding-agent";

export function skill(filePath: string, sourceInfo: Partial<SourceInfo> = {}, overrides: Partial<Skill> = {}): Skill {
	const name = basename(filePath) === "SKILL.md" ? basename(dirname(filePath)) : basename(filePath, ".md");
	return {
		name,
		description: `The ${name} skill`,
		filePath,
		baseDir: dirname(filePath),
		disableModelInvocation: false,
		sourceInfo: { path: filePath, source: "auto", scope: "user", origin: "top-level", ...sourceInfo },
		...overrides,
	};
}

export function prompt(filePath: string, sourceInfo: Partial<SourceInfo> = {}): PromptTemplate {
	const name = basename(filePath, ".md");
	return {
		name,
		description: `The ${name} prompt`,
		content: "",
		filePath,
		sourceInfo: { path: filePath, source: "auto", scope: "user", origin: "top-level", ...sourceInfo },
	};
}

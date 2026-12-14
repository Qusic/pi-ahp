/** pi's cwd-bound services, built one way for the host's model list and for every session. */

import {
	type AgentSessionServices,
	createAgentSessionServices,
	createCodemodeExtension,
	createMcpExtension,
	createToolSearchExtension,
	DefaultResourceLoader,
	type ExtensionFactory,
	getAgentDir,
	type InlineExtension,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type { PiResources } from "./customizations.ts";
import { readProjectTrust } from "./project-trust.ts";

/**
 * The built-in extensions pi's CLI loads and SDK sessions do not, named and
 * flagged as the CLI lists them: `-builtin:<name>` in settings disables one,
 * and an extension that registers the same tool or command replaces it. pi
 * does not export the fourth, llama.cpp.
 */
const BUILT_IN_EXTENSIONS: InlineExtension[] = [
	{ name: "codemode", factory: createCodemodeExtension(), replaceable: true, builtin: true },
	{ name: "tool-search", factory: createToolSearchExtension(), replaceable: true, builtin: true },
	{ name: "mcp", factory: createMcpExtension(), replaceable: true, builtin: true },
];

/** Builds pi's services for `cwd`, logging its diagnostics and, as its CLI does, extensions that failed to load. */
export async function createPiServices(
	cwd: string,
	log?: (message: string) => void,
	/** Extensions only this session runs, such as the one that registers its clients' tools. */
	sessionExtensions: readonly { readonly name: string; readonly factory: ExtensionFactory }[] = [],
): Promise<AgentSessionServices> {
	const services = await createAgentSessionServices({
		cwd,
		settingsManager: settingsFor(cwd),
		resourceLoaderOptions: {
			extensionFactories: [
				...BUILT_IN_EXTENSIONS,
				...sessionExtensions.map(({ name, factory }) => ({ name, factory, hidden: true })),
			],
		},
	});
	for (const { type, message } of services.diagnostics) log?.(`${type}: ${message}`);
	const extensions = services.resourceLoader.getExtensions();
	for (const { path, error } of extensions.errors) log?.(`error: ${path}: ${error}`);
	for (const { path, warning } of extensions.warnings ?? []) log?.(`warning: ${path}: ${warning}`);
	return services;
}

/**
 * The skills and prompt templates a session in `cwd` loads, found without
 * running an extension, so a session can show them before its agent starts.
 */
export async function loadPiResources(cwd: string): Promise<PiResources> {
	const loader = new DefaultResourceLoader({
		cwd,
		agentDir: getAgentDir(),
		settingsManager: settingsFor(cwd),
		noExtensions: true,
		noThemes: true,
		noContextFiles: true,
	});
	await loader.reload();
	return { skills: loader.getSkills().skills, prompts: loader.getPrompts().prompts };
}

function settingsFor(cwd: string): SettingsManager {
	// SDK construction defaults projectTrusted to true and does not run the
	// CLI's trust prompt, so pass the folder's decision explicitly.
	const { trusted } = readProjectTrust(cwd);
	return SettingsManager.create(cwd, undefined, { projectTrusted: trusted });
}

/** pi's cwd-bound services, built one way for the host's model list and for every session. */

import {
	type AgentSessionServices,
	createAgentSessionServices,
	createCodemodeExtension,
	createMcpExtension,
	createToolSearchExtension,
	type InlineExtension,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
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
export async function createPiServices(cwd: string, log?: (message: string) => void): Promise<AgentSessionServices> {
	const services = await createAgentSessionServices({
		cwd,
		settingsManager: settingsFor(cwd),
		resourceLoaderOptions: { extensionFactories: BUILT_IN_EXTENSIONS },
	});
	for (const { type, message } of services.diagnostics) log?.(`${type}: ${message}`);
	const extensions = services.resourceLoader.getExtensions();
	for (const { path, error } of extensions.errors) log?.(`error: ${path}: ${error}`);
	for (const { path, warning } of extensions.warnings ?? []) log?.(`warning: ${path}: ${warning}`);
	return services;
}

function settingsFor(cwd: string): SettingsManager {
	// SDK construction defaults projectTrusted to true and does not run the
	// CLI's trust prompt, so pass the folder's decision explicitly.
	const { trusted } = readProjectTrust(cwd);
	return SettingsManager.create(cwd, undefined, { projectTrusted: trusted });
}

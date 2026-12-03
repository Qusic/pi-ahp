/** pi's cwd-bound services, built one way for the host's model list and for every session. */

import {
	type AgentSessionServices,
	createAgentSessionServices,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { readProjectTrust } from "./project-trust.ts";

/** Builds pi's services for `cwd`, logging its diagnostics and, as its CLI does, extensions that failed to load. */
export async function createPiServices(cwd: string, log?: (message: string) => void): Promise<AgentSessionServices> {
	// SDK construction defaults projectTrusted to true and does not run the
	// CLI's trust prompt, so pass the folder's decision explicitly.
	const { trusted } = readProjectTrust(cwd);
	const services = await createAgentSessionServices({
		cwd,
		settingsManager: SettingsManager.create(cwd, undefined, { projectTrusted: trusted }),
	});
	for (const { type, message } of services.diagnostics) log?.(`${type}: ${message}`);
	const extensions = services.resourceLoader.getExtensions();
	for (const { path, error } of extensions.errors) log?.(`error: ${path}: ${error}`);
	for (const { path, warning } of extensions.warnings ?? []) log?.(`warning: ${path}: ${warning}`);
	return services;
}

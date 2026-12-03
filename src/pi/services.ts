/** pi's cwd-bound services, built one way for the host's model list and for every session. */

import {
	type AgentSessionServices,
	createAgentSessionServices,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { readProjectTrust } from "./project-trust.ts";

export async function createPiServices(cwd: string): Promise<AgentSessionServices> {
	// SDK construction defaults projectTrusted to true and does not run the
	// CLI's trust prompt, so pass the folder's decision explicitly.
	const { trusted } = readProjectTrust(cwd);
	return createAgentSessionServices({
		cwd,
		settingsManager: SettingsManager.create(cwd, undefined, { projectTrusted: trusted }),
	});
}

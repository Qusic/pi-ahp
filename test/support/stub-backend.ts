/** Stand-ins for pi that do nothing, so a test overrides only what it watches. */

import type { PiBackend } from "../../src/pi/chat-driver.ts";
import type { PiResources } from "../../src/pi/customizations.ts";

export function stubBackend(overrides: Partial<PiBackend> = {}): PiBackend {
	return {
		subscribe: () => () => {},
		prompt: async () => {},
		steer: async () => "queued",
		abort: async () => {},
		...overrides,
	};
}

/** A pi that finds no skills or prompt templates, so a host never reads the user's own. */
export async function noPiResources(): Promise<PiResources> {
	return { skills: [], prompts: [] };
}

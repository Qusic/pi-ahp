/** A pi backend that does nothing, so a test overrides only what it watches. */

import type { PiBackend } from "../../src/pi/chat-driver.ts";

export function stubBackend(overrides: Partial<PiBackend> = {}): PiBackend {
	return {
		subscribe: () => () => {},
		prompt: async () => {},
		steer: async () => "queued",
		abort: async () => {},
		...overrides,
	};
}

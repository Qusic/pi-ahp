/** Shared host construction; each entry point owns its endpoint and authentication policy. */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { getAhpDir } from "../core/ahp-dir.ts";
import { pathToFileUri } from "../core/uri.ts";
import { MetadataStore } from "../pi/metadata-store.ts";
import { createDefaultPiSessionStorage } from "../pi/session-storage.ts";
import { type RunningServer, serveWebSocket } from "../transport/websocket.ts";
import { createPiHost } from "./pi-host.ts";
import { RESTART_SIGNAL, RESUME_MESSAGE, takeResumeRecord, writeHostPid, writeResumeRecord } from "./restart.ts";

/**
 * Read from the manifest rather than restated here.
 *
 * The name and version go out in `serverInfo` during the handshake, so a copy
 * that drifts from the package tells clients something untrue about what they
 * are connected to. Resolved relative to this file, which keeps working when
 * the package is installed somewhere else.
 */
const manifest = JSON.parse(
	readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "..", "package.json"), "utf8"),
) as { name: string; version: string };

export const NAME = manifest.name;
export const VERSION = manifest.version;

export interface ServeOptions {
	readonly host: string;
	readonly port: number;
	/** Absent or empty disables the WebSocket upgrade credential. */
	readonly connectionToken?: string | undefined;
	readonly workingDirectory: string;
	readonly log?: ((message: string) => void) | undefined;
}

/** A running host, and the sessions with a turn running in it. */
export interface RunningHost extends RunningServer {
	runningSessions(): string[];
}

export async function startHost(options: ServeOptions): Promise<RunningHost> {
	const metadata = new MetadataStore(getAhpDir());
	const piHost = await createPiHost({
		serverInfo: { name: NAME, version: VERSION },
		defaultDirectory: pathToFileUri(options.workingDirectory),
		workingDirectory: options.workingDirectory,
		sessionStorage: createDefaultPiSessionStorage(metadata),
		metadata,
		...(options.log ? { log: options.log } : {}),
	});

	const server = await serveWebSocket(piHost.host, {
		host: options.host,
		port: options.port,
		...(options.connectionToken ? { connectionToken: options.connectionToken } : {}),
		...(options.log ? { log: options.log } : {}),
	});
	// Turns the restart before this one cut off. Clients reconnect on their
	// own; a resumed turn reaches them like any other once they do.
	const resume = takeResumeRecord(getAhpDir(), Date.now(), options.log);
	if (resume.length > 0) {
		void piHost.startTurns(resume, RESUME_MESSAGE).then((started) => {
			options.log?.(`resumed ${started.length} of ${resume.length} interrupted session(s)`);
		});
	}

	return {
		...server,
		runningSessions: () => [...new Set(piHost.sessions.runningTurns().map((turn) => turn.sessionId))],
		async close() {
			await server.close();
			// Once no client is left to start another session's backend.
			await piHost.close();
		},
	};
}

/**
 * Closes `server` on SIGINT/SIGTERM; a second signal exits without waiting.
 *
 * With a running host, `pi-ahp restart`'s signal closes it the same way,
 * after recording the sessions with a running turn for the next host to resume.
 */
export function closeOnSignal(server: RunningServer | RunningHost, directory: string = getAhpDir()): void {
	let closing = false;
	const forgetPid = "runningSessions" in server ? writeHostPid(directory) : undefined;
	const shutdown = (): void => {
		// Closing waits for extensions to shut down, and one can hold it up.
		if (closing) process.exit(1);
		closing = true;
		void server.close().then(() => {
			forgetPid?.();
			process.exit(0);
		});
	};
	process.on("SIGINT", shutdown);
	process.on("SIGTERM", shutdown);
	if ("runningSessions" in server) {
		process.on(RESTART_SIGNAL, () => {
			if (!closing) {
				try {
					writeResumeRecord(server.runningSessions(), directory);
				} catch (error) {
					process.stderr.write(`pi-ahp: could not record the sessions to resume: ${String(error)}\n`);
				}
			}
			shutdown();
		});
	}
}

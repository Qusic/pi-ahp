/**
 * `pi-ahp restart`: stop the running host so its service manager starts it
 * again, and have the new host resume the turns the restart cut off.
 *
 * Only this command resumes. A host stopped any other way (a signal from the
 * service manager, Ctrl+C, a crash) leaves nothing behind, so its interrupted
 * turns stay stopped as before.
 *
 * The running host records its pid in `host.pid`. The command sends it
 * SIGUSR2; the host writes the sessions with a running turn to
 * `resume.json`, then shuts down as it would on SIGTERM. The next host reads
 * and deletes that file once it is listening, and sends each session a
 * system notification as a new turn.
 */

import fs from "node:fs";
import { join } from "node:path";
import { type Message, MessageKind } from "@microsoft/agent-host-protocol";
import { getAhpDir } from "../core/ahp-dir.ts";

export const RESTART_SIGNAL = "SIGUSR2";

export const RESUME_MESSAGE: Message = {
	text: "The server was restarted. If you were in the middle of work, continue. This is not a user message.",
	origin: { kind: MessageKind.SystemNotification },
};

/** A record older than this is from some other stop, not the restart that wrote it. */
const RESUME_MAX_AGE_MS = 10 * 60 * 1000;

interface ResumeRecord {
	readonly writtenAt: string;
	readonly sessionIds: readonly string[];
}

function pidPath(directory: string): string {
	return join(directory, "host.pid");
}

function resumePath(directory: string): string {
	return join(directory, "resume.json");
}

/** Records this process as the running host, for `pi-ahp restart` to find. */
export function writeHostPid(directory: string = getAhpDir()): () => void {
	fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
	fs.writeFileSync(pidPath(directory), `${process.pid}\n`, { mode: 0o600 });
	return () => {
		// Another host may have started since and written its own pid.
		if (readHostPid(directory) === process.pid) fs.rmSync(pidPath(directory), { force: true });
	};
}

export function readHostPid(directory: string = getAhpDir()): number | undefined {
	try {
		const pid = Number.parseInt(fs.readFileSync(pidPath(directory), "utf8"), 10);
		return Number.isInteger(pid) && pid > 0 ? pid : undefined;
	} catch {
		return undefined;
	}
}

/** Writes the sessions to resume, for the next host. */
export function writeResumeRecord(sessionIds: readonly string[], directory: string = getAhpDir()): void {
	const record: ResumeRecord = { writtenAt: new Date().toISOString(), sessionIds: [...new Set(sessionIds)] };
	fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
	const temporary = `${resumePath(directory)}.${process.pid}.tmp`;
	fs.writeFileSync(temporary, `${JSON.stringify(record)}\n`, { mode: 0o600 });
	fs.renameSync(temporary, resumePath(directory));
}

/**
 * Takes the sessions a restart left to resume, deleting the record first so
 * a host that fails while resuming does not resume them again.
 */
export function takeResumeRecord(
	directory: string = getAhpDir(),
	now: number = Date.now(),
	log?: (message: string) => void,
): string[] {
	let raw: string;
	try {
		raw = fs.readFileSync(resumePath(directory), "utf8");
	} catch {
		return [];
	}
	fs.rmSync(resumePath(directory), { force: true });
	try {
		const record = JSON.parse(raw) as Partial<ResumeRecord>;
		const writtenAt = Date.parse(String(record.writtenAt));
		if (!Number.isFinite(writtenAt) || now - writtenAt > RESUME_MAX_AGE_MS) {
			log?.("ignoring a resume record from an earlier restart");
			return [];
		}
		return Array.isArray(record.sessionIds) ? record.sessionIds.filter((id) => typeof id === "string") : [];
	} catch (error) {
		log?.(`ignoring an unreadable resume record: ${String(error)}`);
		return [];
	}
}

/**
 * Asks the running host to restart. Resolves once it has exited; the service
 * manager that keeps it running starts the next one.
 */
export async function requestRestart(
	directory: string = getAhpDir(),
	timeoutMs = 30_000,
): Promise<{ ok: true; pid: number } | { ok: false; reason: string }> {
	const pid = readHostPid(directory);
	if (pid === undefined) return { ok: false, reason: `no running host recorded in ${pidPath(directory)}` };
	try {
		process.kill(pid, RESTART_SIGNAL);
	} catch (error) {
		return { ok: false, reason: `cannot signal host ${pid}: ${String(error)}` };
	}
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		try {
			process.kill(pid, 0);
		} catch {
			return { ok: true, pid };
		}
		await new Promise((resolve) => setTimeout(resolve, 200));
	}
	return { ok: false, reason: `host ${pid} did not exit within ${timeoutMs / 1000} s` };
}

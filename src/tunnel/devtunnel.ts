/**
 * Driving the `devtunnel` CLI.
 *
 * Not bundled: it is a separate .NET CLI that only tunnel users need, and it
 * must be installed and logged in before these operations can run.
 *
 * The CLI's JSON is decoded at this boundary. Decoders accept additive fields
 * but reject missing or malformed fields that the host relies on.
 */

import { spawn } from "node:child_process";
import { displayLabel, IDENTITY_LABEL, LAUNCHER_LABEL, PROTOCOL_LABEL, TUNNEL_PORT } from "./discovery.ts";

export class TunnelError extends Error {}

/** The account `devtunnel` acts for is logged out, which only its user can fix. */
export class NotLoggedInError extends TunnelError {}

export interface CommandResult {
	readonly status: number | null;
	readonly signal: NodeJS.Signals | null;
	readonly stdout: string;
	readonly stderr: string;
	/** How long the command had when it was ended for not finishing. */
	readonly timedOutAfterMs?: number;
}

export type DevTunnelRunner = (args: readonly string[]) => Promise<CommandResult>;

export interface Tunnel {
	readonly tunnelId: string;
	readonly labels: readonly string[];
}

// Process boundary ----------------------------------------------------------

function missingCliError(): TunnelError {
	return new TunnelError(
		[
			"`devtunnel` not found on PATH.",
			"",
			"Install it from https://aka.ms/devtunnels/download, then log in:",
			"",
			"    devtunnel user login -g      GitHub account",
			"    devtunnel user login         Microsoft account (the default)",
		].join("\n"),
	);
}

/**
 * How long a `devtunnel` command may take. One answers in a few seconds; one
 * that takes far longer is stuck, as on a system prompt nobody answers, and
 * would otherwise hold up the tunnel's start or its hosting again for good.
 */
const COMMAND_TIMEOUT_MS = 30_000;

/** Runs a `devtunnel` command without blocking the host, which may be serving clients meanwhile. */
const runDevtunnel: DevTunnelRunner = (args) =>
	runCommand("devtunnel", args, COMMAND_TIMEOUT_MS).catch((error: NodeJS.ErrnoException) => {
		throw error.code === "ENOENT" ? missingCliError() : new TunnelError(`failed to start devtunnel:\n${error.message}`);
	});

/** Runs a command, ending it if it takes longer than `timeoutMs`; rejects only if it cannot start. */
export function runCommand(file: string, args: readonly string[], timeoutMs: number): Promise<CommandResult> {
	return new Promise((resolve, reject) => {
		const child = spawn(file, [...args], { stdio: ["ignore", "pipe", "pipe"] });
		let timedOut = false;
		const timer = setTimeout(() => {
			timedOut = true;
			child.kill("SIGKILL");
		}, timeoutMs);
		let stdout = "";
		let stderr = "";
		child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
			stdout += chunk;
		});
		child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
			stderr += chunk;
		});
		child.once("error", (error) => {
			clearTimeout(timer);
			reject(error);
		});
		child.once("close", (status, signal) => {
			clearTimeout(timer);
			resolve({ status, signal, stdout, stderr, ...(timedOut ? { timedOutAfterMs: timeoutMs } : {}) });
		});
	});
}

function failureDetail(result: CommandResult): string {
	const termination = result.signal
		? `signal ${result.signal}`
		: result.status === null
			? "no exit status"
			: `exit status ${result.status}`;
	const output = [result.stderr.trim(), result.stdout.trim()].filter(Boolean);
	return [termination, ...output].join("\n");
}

function payload(stdout: string): string {
	return stdout.trim() || "<empty output>";
}

function parseObject(command: string, stdout: string): Record<string, unknown> {
	let value: unknown;
	try {
		value = JSON.parse(stdout);
	} catch {
		throw new TunnelError(`devtunnel ${command} returned invalid JSON:\n${payload(stdout)}`);
	}
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		throw new TunnelError(`devtunnel ${command} returned an unexpected JSON value:\n${payload(stdout)}`);
	}
	return value as Record<string, unknown>;
}

// Command-specific JSON decoders -------------------------------------------

function unexpectedResponse(command: string, stdout: string): TunnelError {
	return new TunnelError(`devtunnel ${command} returned an unexpected response:\n${payload(stdout)}`);
}

function decodeLoginStatus(value: Record<string, unknown>, stdout: string): "logged-in" | "logged-out" {
	if (typeof value.status !== "string") {
		throw unexpectedResponse("user show", stdout);
	}
	switch (value.status.trim().toLowerCase()) {
		case "logged in":
			return "logged-in";
		case "not logged in":
			return "logged-out";
		default:
			throw unexpectedResponse("user show", stdout);
	}
}

function decodeTunnels(value: Record<string, unknown>, stdout: string): Tunnel[] {
	if (Array.isArray(value.tunnels)) {
		return value.tunnels.map((item) => {
			if (typeof item !== "object" || item === null || Array.isArray(item)) {
				throw unexpectedResponse("list", stdout);
			}
			const tunnel = item as Record<string, unknown>;
			if (
				typeof tunnel.tunnelId !== "string" ||
				tunnel.tunnelId.length === 0 ||
				!Array.isArray(tunnel.labels) ||
				!tunnel.labels.every((label) => typeof label === "string")
			) {
				throw unexpectedResponse("list", stdout);
			}
			return { tunnelId: tunnel.tunnelId, labels: tunnel.labels };
		});
	}
	if (typeof value.warning === "string" && /\bno tunnels? found\b/i.test(value.warning)) {
		return [];
	}
	throw unexpectedResponse("list", stdout);
}

function decodeCreatedTunnelId(value: Record<string, unknown>, stdout: string): string {
	if (typeof value.tunnel !== "object" || value.tunnel === null || Array.isArray(value.tunnel)) {
		throw unexpectedResponse("create", stdout);
	}
	const id = (value.tunnel as Record<string, unknown>).tunnelId;
	if (typeof id !== "string" || id.length === 0) {
		throw unexpectedResponse("create", stdout);
	}
	return id;
}

function decodePortNumber(value: unknown, stdout: string): number {
	const portNumber =
		typeof value === "object" && value !== null && !Array.isArray(value)
			? (value as Record<string, unknown>).portNumber
			: undefined;
	if (typeof portNumber !== "number" || !Number.isSafeInteger(portNumber) || portNumber < 1 || portNumber > 65_535) {
		throw unexpectedResponse("port list", stdout);
	}
	return portNumber;
}

function decodePortNumbers(value: Record<string, unknown>, stdout: string): number[] {
	if (Array.isArray(value.ports)) {
		return value.ports.map((port) => decodePortNumber(port, stdout));
	}
	if (typeof value.warning === "string" && /\bno (?:tunnel )?ports? found\b/i.test(value.warning)) {
		return [];
	}
	throw unexpectedResponse("port list", stdout);
}

// Domain adapter ------------------------------------------------------------

export class DevTunnelCli {
	readonly #runner: DevTunnelRunner;

	constructor(runner: DevTunnelRunner = runDevtunnel) {
		this.#runner = runner;
	}

	async #run(command: string, args: readonly string[]): Promise<CommandResult> {
		const result = await this.#runner(args);
		if (result.timedOutAfterMs !== undefined) {
			throw new TunnelError(
				`devtunnel ${command} did not finish within ${result.timedOutAfterMs / 1000}s; check for a system prompt waiting for an answer`,
			);
		}
		if (result.status !== 0) {
			throw new TunnelError(`devtunnel ${command} failed:\n${failureDetail(result)}`);
		}
		return result;
	}

	async #runJson(
		command: string,
		args: readonly string[],
	): Promise<{ value: Record<string, unknown>; stdout: string }> {
		const result = await this.#run(command, args);
		return { value: parseObject(command, result.stdout), stdout: result.stdout };
	}

	async requireLogin(): Promise<void> {
		const { value, stdout } = await this.#runJson("user show", ["user", "show", "--json"]);
		if (decodeLoginStatus(value, stdout) === "logged-out") {
			throw new NotLoggedInError(
				[
					"`devtunnel` is not logged in. Run one of:",
					"",
					"    devtunnel user login -g      GitHub account",
					"    devtunnel user login         Microsoft account (the default)",
					"",
					"Add -d for device-code auth when there is no browser.",
				].join("\n"),
			);
		}
	}

	/** Returns this host's first labelled tunnel, if a previous run made one. */
	async findTunnel(): Promise<Tunnel | undefined> {
		const { value, stdout } = await this.#runJson("list", [
			"list",
			"--all-labels",
			IDENTITY_LABEL,
			"--all-labels",
			LAUNCHER_LABEL,
			"--json",
		]);
		const found = decodeTunnels(value, stdout)[0];
		if (found && (!found.labels.includes(IDENTITY_LABEL) || !found.labels.includes(LAUNCHER_LABEL))) {
			throw unexpectedResponse("list", stdout);
		}
		return found;
	}

	async createTunnel(name: string | undefined): Promise<string> {
		const labels = [LAUNCHER_LABEL, PROTOCOL_LABEL, IDENTITY_LABEL, ...(name ? [name] : [])];
		const { value, stdout } = await this.#runJson("create", [
			"create",
			"--json",
			...labels.flatMap((label) => ["-l", label]),
		]);
		return decodeCreatedTunnelId(value, stdout);
	}

	/**
	 * Ensures the fixed port exists. It forwards to an HTTP origin: the relay
	 * terminates TLS, while pi-ahp's local listener speaks HTTP/WebSocket.
	 */
	async ensurePort(id: string): Promise<void> {
		const listed = await this.#runJson("port list", ["port", "list", id, "--json"]);
		if (decodePortNumbers(listed.value, listed.stdout).includes(TUNNEL_PORT)) return;
		await this.#run("port create", ["port", "create", id, "-p", String(TUNNEL_PORT), "--protocol", "http", "--json"]);
	}

	/** Swaps the display label, leaving the identity and protocol labels alone. */
	async rename(id: string, from: string | undefined, to: string): Promise<void> {
		const args = ["update", id, "--add-labels", to];
		if (from) args.push("--remove-labels", from);
		await this.#run("update", args);
	}

	/**
	 * Readies this host's tunnel to be hosted, as on every start: the account
	 * is logged in, the tunnel is found or created, named `name` if given, and
	 * has its port. Returns the tunnel's id.
	 */
	async prepare(name: string | undefined, log: (message: string) => void): Promise<string> {
		await this.requireLogin();
		const existing = await this.findTunnel();
		if (!existing) {
			const id = await this.createTunnel(name);
			log(`tunnel: ${id} (new${name ? `, named ${name}` : ""})`);
			await this.ensurePort(id);
			return id;
		}
		const current = displayLabel(existing.labels);
		const renamed = name !== undefined && name !== current;
		if (renamed) await this.rename(existing.tunnelId, current, name);
		log(`tunnel: ${existing.tunnelId} (reused${renamed ? `, renamed to ${name}` : ""})`);
		await this.ensurePort(existing.tunnelId);
		return existing.tunnelId;
	}
}

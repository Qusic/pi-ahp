/**
 * Runs a session's pi in another process, usually inside a sandbox, through
 * pi's RPC mode (`pi --mode rpc`).
 *
 * The in-process backend shares one `AgentSession` with the host. Here pi
 * owns its session and the host only talks to it:
 *
 * - **Events.** pi's RPC event stream carries the in-process events, minus
 *   each streaming delta's `partial` message, so the same turn mapper reads
 *   them.
 * - **The session file.** pi in the sandbox writes it, at the same path as on
 *   the host: the launcher has to mount pi's session directory at its own path.
 *   The host keeps its `SessionManager` for reading and reloads it from the
 *   file after every turn. It never appends while pi runs: a second writer
 *   would build on a stale leaf and fork the conversation. A rename goes to pi
 *   as `set_session_name`.
 * - **Client tools.** pi loads a small extension that connects it to the
 *   host's MCP endpoint with a token for this session; see
 *   client-tool-endpoint.ts.
 *
 * Not supported here: truncation, which RPC has no command for, and extension
 * dialogs, which are answered as cancelled.
 *
 * @see https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/rpc.md
 */

import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { isDeepStrictEqual } from "node:util";
import type { ImageContent } from "@earendil-works/pi-ai";
import { type AgentSessionEvent, SessionManager } from "@earendil-works/pi-coding-agent";
import type { ModelSelection, ToolCallResult } from "@microsoft/agent-host-protocol";
import type { PiBackend } from "./chat-driver.ts";
import type { ClientToolEndpoint } from "./client-tool-endpoint.ts";
import { type ClientTools, REMOTE_PREFIX, REMOTE_SERVER } from "./client-tools.ts";
import { prepareImagesForPi } from "./image-input.ts";
import { THINKING_CONFIG_KEY } from "./models.ts";
import type { ExtensionCommand } from "./slash-commands.ts";

/** The command the bridge extension registers to reconnect the endpoint after the tools change. */
const REFRESH_COMMAND = "pi-ahp-refresh-client-tools";

/** Loaded by the sandboxed pi: connects it to the host's client tool endpoint. Plain JS, so any pi loads it. */
const BRIDGE_EXTENSION = `// Written by pi-ahp. Connects pi to the client tools of its AHP session.
export default function (pi) {
	const url = process.env.PI_AHP_MCP_URL;
	const token = process.env.PI_AHP_MCP_TOKEN;
	if (!url || !token) return;
	const config = {
		url,
		headers: { Authorization: "Bearer " + token },
		exposure: "direct",
		description: "Tools that the clients connected to this session provide.",
	};
	pi.registerMcpServer(${JSON.stringify(REMOTE_SERVER)}, config);
	let generation = 0;
	pi.registerCommand(${JSON.stringify(REFRESH_COMMAND)}, {
		description: "Reconnect the session's client tools",
		// pi reconnects a registered server only when its config text changes, so each refresh is numbered.
		handler: async () => {
			generation += 1;
			const headers = { ...config.headers, "X-Pi-Ahp-Generation": String(generation) };
			pi.registerMcpServer(${JSON.stringify(REMOTE_SERVER)}, { ...config, headers });
		},
	});
}
`;

const START_TIMEOUT_MS = 180_000;
const CLAIM_TIMEOUT_MS = 15_000;
const LIST_TIMEOUT_MS = 10_000;
const EXIT_GRACE_MS = 5_000;

export interface RpcBackendOptions {
	/** argv that runs `pi` in the sandbox; `--mode rpc` and the session flags are appended. */
	readonly argv: readonly string[];
	/** Variables for the launcher's environment; the launcher passes them into the sandbox. */
	readonly env: Readonly<Record<string, string>>;
	readonly cwd: string;
	readonly sessionId: string;
	/** The host's reader of the session file, reloaded after each turn. */
	readonly sessionManager: SessionManager;
	readonly clientTools?: ClientTools;
	/** The endpoint and how the sandbox reaches it; absent serves no client tools. */
	readonly endpoint?: { readonly server: ClientToolEndpoint; readonly url: string };
	readonly log?: (message: string) => void;
}

interface Pending {
	readonly resolve: (data: unknown) => void;
	readonly reject: (error: Error) => void;
}

interface StartedCall {
	readonly toolCallId: string;
	readonly toolName: string;
	readonly args: unknown;
	claimed: boolean;
}

interface ClaimWaiter {
	readonly toolName: string;
	readonly args: unknown;
	readonly resolve: (toolCallId: string | undefined) => void;
}

export class RpcPiBackend implements PiBackend {
	readonly #options: RpcBackendOptions;
	readonly #listeners = new Set<(event: AgentSessionEvent) => void>();
	readonly #pending = new Map<string, Pending>();
	readonly #settleWaiters = new Set<{ resolve: () => void; reject: (error: Error) => void }>();
	readonly #started: StartedCall[] = [];
	readonly #claimWaiters = new Set<ClaimWaiter>();
	#child: ChildProcessWithoutNullStreams | undefined;
	#exited: Error | undefined;
	#nextId = 0;
	#selection: ModelSelection | undefined;
	#commands: ExtensionCommand[] = [];
	#revoke: (() => void) | undefined;
	#unwatchTools: (() => void) | undefined;
	#refreshTimer: NodeJS.Timeout | undefined;
	/** The clients' tools changed since pi last listed them. */
	#toolsChanged = false;
	/** Waiting for pi to list the endpoint's tools again after a reconnect. */
	readonly #listWaiters = new Set<() => void>();
	#stderr = "";

	constructor(options: RpcBackendOptions) {
		this.#options = options;
	}

	/** The variables pi in the sandbox reads: the session, its context and the endpoint. */
	static contextEnvironment(sessionId: string, context: Readonly<Record<string, string>>): Record<string, string> {
		const env: Record<string, string> = { PI_AHP_SESSION_ID: sessionId };
		for (const [key, value] of Object.entries(context)) {
			env[`PI_AHP_CTX_${key.toUpperCase().replace(/[^A-Z0-9]+/gu, "_")}`] = value;
		}
		return env;
	}

	async start(): Promise<void> {
		const { sessionManager, sessionId, cwd } = this.#options;
		const sessionDir = sessionManager.getSessionDir();
		mkdirSync(sessionDir, { recursive: true });
		const bridge = join(sessionDir, ".pi-ahp-client-tools.js");
		if (this.#options.endpoint && this.#options.clientTools) writeFileSync(bridge, BRIDGE_EXTENSION);

		const env: Record<string, string> = { ...this.#options.env };
		const tools = this.#options.clientTools;
		if (this.#options.endpoint && tools) {
			const registration = this.#options.endpoint.server.register({
				listTools: () => {
					for (const resolve of this.#listWaiters) resolve();
					this.#listWaiters.clear();
					return tools.remoteTools();
				},
				callTool: (name, input, signal) => this.#callTool(tools, name, input, signal),
			});
			this.#revoke = registration.revoke;
			env.PI_AHP_MCP_URL = this.#options.endpoint.url;
			env.PI_AHP_MCP_TOKEN = registration.token;
			this.#unwatchTools = tools.onChange(() => this.#scheduleToolRefresh());
		}

		const [command, ...args] = this.#options.argv;
		if (!command) throw new Error("The sandbox launcher has no command");
		// The file by path, so pi writes exactly the one the host reads. pi gives a
		// missing file a random id, so a new session's header is written first:
		// before pi runs, the host is the only writer.
		const file = sessionManager.getSessionFile();
		const header = sessionManager.getHeader();
		if (!file || !header || header.id !== sessionId) throw new Error(`Session ${sessionId} has no file to run in`);
		if (!existsSync(file)) writeFileSync(file, `${JSON.stringify(header)}\n`, { flag: "wx" });
		const piArgs = ["--mode", "rpc", "--session-dir", sessionDir, "--session", file];
		if (this.#options.endpoint && tools) piArgs.push("-e", bridge);
		const child = spawn(command, [...args, ...piArgs], {
			cwd: existsSync(cwd) ? cwd : undefined,
			env: { ...process.env, ...env },
			stdio: ["pipe", "pipe", "pipe"],
		});
		this.#child = child;
		this.#readLines(child);
		child.stderr.setEncoding("utf8");
		child.stderr.on("data", (chunk: string) => {
			this.#stderr = (this.#stderr + chunk).slice(-4000);
		});
		child.stdin.on("error", () => {});
		child.on("error", (error) => this.#onExit(error));
		child.on("exit", (code, signal) => {
			const tail = this.#stderr.trim().split("\n").slice(-5).join("\n");
			this.#onExit(new Error(`pi exited (${signal ?? `code ${code}`})${tail ? `: ${tail}` : ""}`));
		});

		const state = (await this.#request({ type: "get_state" }, START_TIMEOUT_MS)) as {
			model?: { provider: string; id: string };
			thinkingLevel?: string;
		};
		this.#rememberSelection(state.model, state.thinkingLevel);
		await this.#refreshCommands();
	}

	subscribe(listener: (event: AgentSessionEvent) => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	async prompt(text: string, images?: ImageContent[], signal?: AbortSignal): Promise<void> {
		if (signal?.aborted) return;
		const prepared = await prepareImagesForPi(images, true);
		if (signal?.aborted) return;
		// pi lists the endpoint's tools when it connects; a client that joined since must be seen by this turn.
		if (this.#toolsChanged) await this.#refreshTools();
		// Waiting starts before the prompt goes out: a fast run can settle before its response arrives.
		const settled = this.#nextSettle();
		let disposition: string | undefined;
		try {
			const data = (await this.#request({
				type: "prompt",
				message: text,
				...(prepared ? { images: prepared } : {}),
			})) as { disposition?: string } | undefined;
			disposition = data?.disposition;
		} catch (error) {
			settled.cancel();
			throw error;
		}
		if (disposition === "handled") settled.cancel();
		else await settled.promise;
		this.#reloadSession();
	}

	async compact(instructions: string | undefined): Promise<void> {
		await this.#request({ type: "compact", ...(instructions ? { customInstructions: instructions } : {}) }, 0);
		this.#reloadSession();
	}

	async steer(text: string, images?: ImageContent[], signal?: AbortSignal): Promise<"queued" | "handled"> {
		signal?.throwIfAborted();
		const prepared = await prepareImagesForPi(images, true);
		signal?.throwIfAborted();
		const data = (await this.#request({ type: "steer", message: text, ...(prepared ? { images: prepared } : {}) })) as
			| { disposition?: string }
			| undefined;
		return data?.disposition === "handled" ? "handled" : "queued";
	}

	clearQueue(): void {
		void this.#request({ type: "clear_queue" }).catch(() => {});
	}

	async abort(): Promise<void> {
		if (this.#exited) return;
		await this.#request({ type: "abort" });
	}

	async selectModel(selection: ModelSelection): Promise<void> {
		const slash = selection.id.indexOf("/");
		if (slash > 0) {
			const provider = selection.id.slice(0, slash);
			const modelId = selection.id.slice(slash + 1);
			const current = this.#selection?.id;
			if (current !== selection.id) {
				try {
					await this.#request({ type: "set_model", provider, modelId });
				} catch (error) {
					// As in-process: a model this pi lacks leaves the current one.
					this.#options.log?.(`set_model ${selection.id}: ${String(error)}`);
				}
			}
		}
		const level = selection.config?.[THINKING_CONFIG_KEY];
		if (typeof level === "string") {
			await this.#request({ type: "set_thinking_level", level }).catch(() => {});
		}
		const state = (await this.#request({ type: "get_state" })) as {
			model?: { provider: string; id: string };
			thinkingLevel?: string;
		};
		this.#rememberSelection(state.model, state.thinkingLevel);
	}

	currentSelection(): ModelSelection | undefined {
		return this.#selection;
	}

	extensionCommands(): ExtensionCommand[] {
		return this.#commands;
	}

	/** Renames the session; pi writes the entry, since pi owns the file while it runs. */
	async setSessionName(name: string): Promise<void> {
		await this.#request({ type: "set_session_name", name });
	}

	async dispose(): Promise<void> {
		this.#unwatchTools?.();
		clearTimeout(this.#refreshTimer);
		this.#revoke?.();
		for (const waiter of this.#claimWaiters) waiter.resolve(undefined);
		this.#claimWaiters.clear();
		const child = this.#child;
		if (!child || this.#exited) return;
		const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
		// Closing stdin asks pi to shut down in order; it disposes its extensions first.
		child.stdin.end();
		const timer = setTimeout(() => child.kill("SIGTERM"), EXIT_GRACE_MS);
		const killer = setTimeout(() => child.kill("SIGKILL"), EXIT_GRACE_MS * 2);
		await exited;
		clearTimeout(timer);
		clearTimeout(killer);
	}

	// ── Client tools ──────────────────────────────────────────────────────────

	async #callTool(tools: ClientTools, name: string, input: unknown, signal: AbortSignal): Promise<ToolCallResult> {
		const toolCallId = await this.#claim(`${REMOTE_PREFIX}${name}`, input, signal);
		if (!toolCallId) {
			const message = `No tool call of ${name} is running in this session.`;
			return { success: false, pastTenseMessage: message, error: { message } };
		}
		return tools.runRemote(name, input, toolCallId, signal, () => {
			// What the in-process tool's first update does: the mapper hands the call to its client.
			this.#emit({
				type: "tool_execution_update",
				toolCallId,
				toolName: `${REMOTE_PREFIX}${name}`,
				args: input,
				partialResult: { content: [], details: undefined },
			} as AgentSessionEvent);
		});
	}

	/**
	 * pi's id for the call the endpoint just received. MCP carries none, so the
	 * call is matched to an unclaimed `tool_execution_start` of the same tool,
	 * preferring identical arguments. The request can beat the event across
	 * the sandbox boundary, so it waits for one.
	 */
	#claim(toolName: string, args: unknown, signal: AbortSignal): Promise<string | undefined> {
		const found = this.#findStarted(toolName, args);
		if (found) {
			found.claimed = true;
			return Promise.resolve(found.toolCallId);
		}
		return new Promise((resolve) => {
			const waiter: ClaimWaiter = {
				toolName,
				args,
				resolve: (id) => {
					clearTimeout(timer);
					this.#claimWaiters.delete(waiter);
					resolve(id);
				},
			};
			const timer = setTimeout(() => waiter.resolve(undefined), CLAIM_TIMEOUT_MS);
			signal.addEventListener("abort", () => waiter.resolve(undefined), { once: true });
			this.#claimWaiters.add(waiter);
		});
	}

	#findStarted(toolName: string, args: unknown): StartedCall | undefined {
		const open = this.#started.filter((call) => !call.claimed && call.toolName === toolName);
		return open.find((call) => isDeepStrictEqual(call.args, args)) ?? open[0];
	}

	#onToolStarted(event: { toolCallId: string; toolName: string; args?: unknown }): void {
		if (!event.toolName.startsWith(REMOTE_PREFIX)) return;
		const call: StartedCall = {
			toolCallId: event.toolCallId,
			toolName: event.toolName,
			args: event.args,
			claimed: false,
		};
		this.#started.push(call);
		const waiters = [...this.#claimWaiters].filter((waiter) => waiter.toolName === event.toolName);
		const waiter = waiters.find((candidate) => isDeepStrictEqual(candidate.args, event.args)) ?? waiters[0];
		if (waiter) {
			call.claimed = true;
			waiter.resolve(call.toolCallId);
		}
	}

	#onToolEnded(toolCallId: string): void {
		const index = this.#started.findIndex((call) => call.toolCallId === toolCallId);
		if (index >= 0) this.#started.splice(index, 1);
	}

	/** Reconnects pi to the endpoint once the clients' tools settle, so it lists them again. */
	#scheduleToolRefresh(): void {
		this.#toolsChanged = true;
		clearTimeout(this.#refreshTimer);
		this.#refreshTimer = setTimeout(() => void this.#refreshTools(), 250);
	}

	/**
	 * Runs the bridge's reconnect command. pi handles a command at once, even
	 * mid-run; its next model call then waits for the reconnected server.
	 */
	async #refreshTools(): Promise<void> {
		clearTimeout(this.#refreshTimer);
		if (!this.#toolsChanged || this.#exited || !this.#child) return;
		this.#toolsChanged = false;
		// pi connects a re-registered server in the background and only waits for
		// servers before its first prompt, so wait until it has listed the tools.
		const { promise: listed, resolve } = Promise.withResolvers<void>();
		this.#listWaiters.add(resolve);
		const timer = setTimeout(resolve, LIST_TIMEOUT_MS);
		try {
			await this.#request({ type: "prompt", message: `/${REFRESH_COMMAND}` });
			await listed;
		} catch (error) {
			this.#options.log?.(`client tool refresh failed: ${String(error)}`);
		} finally {
			clearTimeout(timer);
			this.#listWaiters.delete(resolve);
		}
	}

	// ── Process and protocol ────────────────────────────────────────────────

	#readLines(child: ChildProcessWithoutNullStreams): void {
		// Split on LF only: JSON strings may hold U+2028, which readline treats as a line break.
		const decoder = new StringDecoder("utf8");
		let buffer = "";
		child.stdout.on("data", (chunk: Buffer) => {
			buffer += decoder.write(chunk);
			let newline = buffer.indexOf("\n");
			while (newline >= 0) {
				const line = buffer.slice(0, newline).replace(/\r$/u, "");
				buffer = buffer.slice(newline + 1);
				if (line.trim()) this.#onLine(line);
				newline = buffer.indexOf("\n");
			}
		});
	}

	#onLine(line: string): void {
		let record: Record<string, unknown>;
		try {
			record = JSON.parse(line) as Record<string, unknown>;
		} catch {
			this.#options.log?.(`unparsable line from pi: ${line.slice(0, 200)}`);
			return;
		}
		if (record.type === "response") {
			const pending = typeof record.id === "string" ? this.#pending.get(record.id) : undefined;
			if (!pending) return;
			this.#pending.delete(record.id as string);
			if (record.success === false) pending.reject(new Error(String(record.error ?? "pi refused the command")));
			else pending.resolve(record.data);
			return;
		}
		if (record.type === "extension_ui_request") {
			this.#answerDialog(record);
			return;
		}
		const event = record as unknown as AgentSessionEvent;
		if (event.type === "tool_execution_start") this.#onToolStarted(event);
		this.#emit(event);
		if (event.type === "tool_execution_end") this.#onToolEnded(event.toolCallId);
		if (event.type === "agent_settled") {
			for (const waiter of this.#settleWaiters) waiter.resolve();
			this.#settleWaiters.clear();
		}
	}

	/** This host has no UI for extension dialogs; it declines them so pi does not wait forever. */
	#answerDialog(request: Record<string, unknown>): void {
		const method = request.method;
		if (method === "select" || method === "confirm" || method === "input" || method === "editor") {
			this.#write({ type: "extension_ui_response", id: request.id, cancelled: true });
		}
	}

	#emit(event: AgentSessionEvent): void {
		for (const listener of this.#listeners) {
			try {
				listener(event);
			} catch (error) {
				this.#options.log?.(`event listener failed: ${String(error)}`);
			}
		}
	}

	#nextSettle(): { promise: Promise<void>; cancel: () => void } {
		if (this.#exited) {
			return { promise: Promise.reject(this.#exited), cancel: () => {} };
		}
		const { promise, resolve, reject } = Promise.withResolvers<void>();
		const waiter = { resolve, reject };
		this.#settleWaiters.add(waiter);
		return { promise, cancel: () => this.#settleWaiters.delete(waiter) };
	}

	#request(command: Record<string, unknown>, timeoutMs = 60_000): Promise<unknown> {
		if (this.#exited) return Promise.reject(this.#exited);
		const id = `ahp-${++this.#nextId}`;
		return new Promise((resolve, reject) => {
			const timer =
				timeoutMs > 0
					? setTimeout(() => {
							this.#pending.delete(id);
							reject(new Error(`pi did not answer ${String(command.type)} within ${timeoutMs / 1000} s`));
						}, timeoutMs)
					: undefined;
			this.#pending.set(id, {
				resolve: (data) => {
					clearTimeout(timer);
					resolve(data);
				},
				reject: (error) => {
					clearTimeout(timer);
					reject(error);
				},
			});
			this.#write({ id, ...command });
		});
	}

	#write(record: Record<string, unknown>): void {
		this.#child?.stdin.write(`${JSON.stringify(record)}\n`);
	}

	#onExit(error: Error): void {
		if (this.#exited) return;
		this.#exited = error;
		this.#options.log?.(error.message);
		for (const pending of this.#pending.values()) pending.reject(error);
		this.#pending.clear();
		for (const waiter of this.#settleWaiters) waiter.reject(error);
		this.#settleWaiters.clear();
		for (const waiter of this.#claimWaiters) waiter.resolve(undefined);
	}

	#rememberSelection(model: { provider: string; id: string } | undefined, thinkingLevel: string | undefined): void {
		this.#selection = model
			? {
					id: `${model.provider}/${model.id}`,
					...(thinkingLevel ? { config: { [THINKING_CONFIG_KEY]: thinkingLevel } } : {}),
				}
			: undefined;
	}

	async #refreshCommands(): Promise<void> {
		const data = (await this.#request({ type: "get_commands" })) as {
			commands?: { name: string; description?: string; source?: string }[];
		};
		this.#commands = (data.commands ?? [])
			.filter((command) => command.source === "extension" && command.name !== REFRESH_COMMAND)
			.map((command) => ({ name: command.name, ...(command.description ? { description: command.description } : {}) }));
	}

	/**
	 * Re-reads the file pi wrote. pi names a new file itself, so the first
	 * reload finds it by the session id.
	 */
	#reloadSession(): void {
		const { sessionManager, sessionId, cwd } = this.#options;
		const current = sessionManager.getSessionFile();
		const file =
			current && existsSync(current)
				? current
				: SessionManager.findById(cwd, sessionId, sessionManager.getSessionDir());
		if (!file) return;
		try {
			sessionManager.setSessionFile(file);
		} catch (error) {
			this.#options.log?.(`could not reload ${file}: ${String(error)}`);
		}
	}
}

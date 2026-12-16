/**
 * Tools an active client provides, run by that client.
 *
 * A client joins a session with `session/activeClientSet` and lists its tools.
 * Each one becomes a pi tool named `<client>_<tool>` with the client's own
 * description and input schema. When the model calls it, the turn shows the
 * call with a client `contributor`, and the call waits until the owning client
 * dispatches `chat/toolCallComplete` with the result.
 *
 * pi cannot unregister a tool, so a tool a client stops offering is
 * re-registered as hidden: the model no longer sees it and a call to it fails.
 *
 * @see https://microsoft.github.io/agent-host-protocol/guide/customizations#client-provided-tools
 */

import { createHash } from "node:crypto";
import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ToolDefinition as PiToolDefinition } from "@earendil-works/pi-coding-agent";
import {
	type SessionActiveClient,
	type ToolCallContributor,
	ToolCallContributorKind,
	type ToolCallResult,
	type ToolDefinition,
	type ToolResultContent,
	ToolResultContentType,
} from "@microsoft/agent-host-protocol";
import type { McpTool } from "./client-tool-endpoint.ts";
import { type ToolPolicy, toolAllowed, toolCallRefusal } from "./sandbox-config.ts";

/** What the model is told when a client is gone before its call returns. */
export const CLIENT_LEFT_MESSAGE = "The client that provides this tool left the session before it finished.";

/**
 * A client tool name as pi shows it to the model: the client's id, then the tool's.
 *
 * The limit is 50 characters of `[A-Za-z0-9_-]`, the strictest pi provider's:
 * pi-claude-code rejects the whole tool list otherwise. A name that does not fit,
 * such as one with a UUID client id, keeps the tool's name readable behind a
 * hash of both original fields, so shortening or punctuation cannot merge tools.
 */
export function clientToolName(clientId: string, toolName: string): string {
	const name = `${clientId}_${toolName}`;
	if (name.length <= 50 && /^[A-Za-z0-9-]+$/.test(clientId) && /^[A-Za-z0-9_-]+$/.test(toolName)) {
		return name;
	}
	// Keep the tool readable even with UUID clients. Hash both original fields
	// so truncation, punctuation and ambiguous separators don't merge tools.
	const hash = createHash("sha256")
		.update(JSON.stringify([clientId, toolName]))
		.digest("hex")
		.slice(0, 12);
	const safeTool = toolName.replace(/[^A-Za-z0-9_-]/gu, "_");
	return `_${hash}_${safeTool.slice(0, 50 - hash.length - 2)}`;
}

/** The MCP server name a sandboxed pi gives the host's client tool endpoint. */
export const REMOTE_SERVER = "ahp";
/** pi names an MCP tool `mcp__<server>__<tool>`; pi-claude-code caps the whole name at 50 characters. */
export const REMOTE_PREFIX = `mcp__${REMOTE_SERVER}__`;

/**
 * A client tool's name on the MCP endpoint. pi replaces every character other
 * than letters, digits and `_` in MCP tool names, and its prefix takes 10 of
 * the 50 characters, so the name is already safe and at most 40 long.
 */
export function remoteToolName(clientId: string, toolName: string): string {
	const name = `${clientId}_${toolName}`;
	if (/^[A-Za-z0-9_]{1,40}$/u.test(name)) return name;
	const hash = createHash("sha256")
		.update(JSON.stringify([clientId, toolName]))
		.digest("hex")
		.slice(0, 10);
	const safeTool = toolName.replace(/[^A-Za-z0-9_]/gu, "_");
	return `c${hash}_${safeTool.slice(0, 40 - hash.length - 2)}`;
}

interface Offered {
	readonly clientId: string;
	readonly tool: ToolDefinition;
}

interface Registration {
	readonly clientId: string;
	readonly tool: ToolDefinition;
	readonly definition: PiToolDefinition;
}

interface PendingCall {
	readonly clientId: string;
	readonly resolve: (result: ToolCallResult) => void;
}

/**
 * One session's client tools.
 *
 * The session registry hands it the session's active clients, and the chat
 * driver routes each client's `chat/toolCallComplete` to it.
 */
export class ClientTools {
	readonly #policy: ToolPolicy | undefined;
	#pi: ExtensionAPI | undefined;
	readonly #registered = new Map<string, Registration>();
	readonly #pending = new Map<string, PendingCall>();
	/** Calls their client completed itself, so the host does not report them again. */
	readonly #completedByClient = new Set<string>();
	#clients: readonly SessionActiveClient[] = [];
	readonly #listeners = new Set<() => void>();

	/** `policy` limits which tools the session is offered and how it may call them. */
	constructor(policy?: ToolPolicy) {
		this.#policy = policy;
	}

	/** Calls `listener` whenever the set of offered tools may have changed. */
	onChange(listener: () => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	/** The pi extension that registers the tools. Inline, so it loads with the session's own extensions. */
	readonly extension = (pi: ExtensionAPI): void => {
		// A restarted agent is a new pi session that has none of the tools yet.
		this.#pi = pi;
		this.#registered.clear();
		// Clients may have joined while the agent was starting.
		pi.on("session_start", () => this.#sync());
	};

	/**
	 * How a call to a pi tool appears in the chat, if it is a client tool: the
	 * owning client, and the tool's own name, which is how the client recognises
	 * the call. pi's name for it carries the client prefix.
	 */
	clientCall(
		toolName: string,
	):
		| { readonly contributor: ToolCallContributor; readonly toolName: string; readonly displayName: string }
		| undefined {
		const offered = toolName.startsWith(REMOTE_PREFIX)
			? this.#remote(toolName.slice(REMOTE_PREFIX.length))
			: this.#registered.get(toolName);
		if (!offered || !this.#offers(offered)) return undefined;
		const { tool } = offered;
		return {
			contributor: { kind: ToolCallContributorKind.Client, clientId: offered.clientId },
			toolName: tool.name,
			displayName: tool.title ?? tool.name,
		};
	}

	/** Replaces the session's active clients, adding, updating and withdrawing tools to match. */
	setClients(clients: readonly SessionActiveClient[]): void {
		this.#clients = clients;
		// A client that left can no longer finish a call it was running.
		for (const [toolCallId, call] of this.#pending) {
			if (!clients.some((client) => client.clientId === call.clientId)) this.#fail(toolCallId, CLIENT_LEFT_MESSAGE);
		}
		this.#sync();
		for (const listener of this.#listeners) listener();
	}

	/** The tools a sandboxed pi sees on the host's MCP endpoint, named as {@link remoteToolName} does. */
	remoteTools(): McpTool[] {
		return this.#available().map(({ clientId, tool }) => ({
			name: remoteToolName(clientId, tool.name),
			...(tool.title ? { title: tool.title } : {}),
			description: tool.description?.trim() || `${tool.title ?? tool.name}, provided by ${this.#owner(clientId)}`,
			inputSchema: (tool.inputSchema ?? { type: "object", properties: {} }) as Record<string, unknown>,
			...(tool.annotations ? { annotations: annotationsOf(tool.annotations) } : {}),
		}));
	}

	/**
	 * Runs a call that arrived on the MCP endpoint as pi's tool call
	 * `toolCallId`. `release` lets the chat hand the call to its client; it
	 * runs once the call can take the client's result.
	 */
	async runRemote(
		name: string,
		input: unknown,
		toolCallId: string,
		signal: AbortSignal,
		release: () => void,
	): Promise<ToolCallResult> {
		const offered = this.#remote(name);
		if (!offered || !this.#offers(offered)) return failed(`${name} is not offered to this session.`);
		const refusal = toolCallRefusal(this.#policy, offered.tool.name, input);
		if (refusal) return failed(refusal);
		return this.#wait(toolCallId, offered.clientId, signal, release);
	}

	#remote(name: string): Offered | undefined {
		return this.#available().find(({ clientId, tool }) => remoteToolName(clientId, tool.name) === name);
	}

	/** Every tool the clients offer that the session's policy allows. */
	#available(): Offered[] {
		return this.#clients.flatMap((client) =>
			client.tools
				.filter((tool) => toolAllowed(this.#policy, tool.name))
				.map((tool) => ({ clientId: client.clientId, tool })),
		);
	}

	#owner(clientId: string): string {
		const client = this.#clients.find((candidate) => candidate.clientId === clientId);
		return client?.displayName ?? clientId;
	}

	#wait(
		toolCallId: string,
		clientId: string,
		signal: AbortSignal | undefined,
		release: () => void,
	): Promise<ToolCallResult> {
		if (signal?.aborted) return Promise.resolve(failed("The tool call was cancelled."));
		return new Promise<ToolCallResult>((resolve) => {
			this.#pending.set(toolCallId, { clientId, resolve });
			signal?.addEventListener("abort", () => this.#fail(toolCallId, "The tool call was cancelled."), {
				once: true,
			});
			// The mapper releases the call to the client on this signal. Even an
			// immediate reply now has a pending owner and resolver.
			release();
		});
	}

	/** The client running `toolCallId`, while the call waits for its result. */
	ownerOf(toolCallId: string): string | undefined {
		return this.#pending.get(toolCallId)?.clientId;
	}

	/** Delivers the result the owning client dispatched. */
	complete(toolCallId: string, result: ToolCallResult): void {
		if (this.#settle(toolCallId, result)) this.#completedByClient.add(toolCallId);
	}

	/**
	 * Whether the client already reported this call's result, which the protocol
	 * accepts once. A call that failed because its client left is the host's to
	 * report. Asking forgets the call.
	 */
	takeClientCompletion(toolCallId: string): boolean {
		return this.#completedByClient.delete(toolCallId);
	}

	#settle(toolCallId: string, result: ToolCallResult): boolean {
		const call = this.#pending.get(toolCallId);
		if (!call) return false;
		this.#pending.delete(toolCallId);
		call.resolve(result);
		return true;
	}

	/** Ends every waiting call, for example when the session is disposed. */
	failAll(message: string): void {
		for (const toolCallId of [...this.#pending.keys()]) this.#fail(toolCallId, message);
	}

	#fail(toolCallId: string, message: string): void {
		this.#settle(toolCallId, { success: false, pastTenseMessage: message, error: { message } });
	}

	#offers(offered: Offered): boolean {
		return (
			toolAllowed(this.#policy, offered.tool.name) &&
			this.#clients.some(
				(client) =>
					client.clientId === offered.clientId && client.tools.some((tool) => tool.name === offered.tool.name),
			)
		);
	}

	#sync(): void {
		const pi = this.#pi;
		if (!pi) return;
		const offered = new Set<string>();
		for (const client of this.#clients) {
			for (const tool of client.tools) {
				if (!toolAllowed(this.#policy, tool.name)) continue;
				const name = clientToolName(client.clientId, tool.name);
				offered.add(name);
				const previous = this.#registered.get(name);
				if (
					previous &&
					previous.clientId === client.clientId &&
					sameTool(previous.tool, tool) &&
					previous.definition.exposure !== "hidden"
				) {
					continue;
				}
				const definition = this.#definition(name, client, tool);
				this.#registered.set(name, { clientId: client.clientId, tool, definition });
				pi.registerTool(definition);
			}
		}
		for (const [name, registration] of this.#registered) {
			if (offered.has(name) || registration.definition.exposure === "hidden") continue;
			const hidden = { ...registration.definition, exposure: "hidden" as const };
			this.#registered.set(name, { ...registration, definition: hidden });
			pi.registerTool(hidden);
		}
	}

	#definition(name: string, client: SessionActiveClient, tool: ToolDefinition): PiToolDefinition {
		const owner = client.displayName ?? client.clientId;
		return {
			name,
			label: tool.title ?? tool.name,
			description: tool.description?.trim() || `${tool.title ?? tool.name}, provided by ${owner}`,
			parameters: (tool.inputSchema ?? { type: "object", properties: {} }) as never,
			...(tool.annotations ? { annotations: annotationsOf(tool.annotations) } : {}),
			execute: async (toolCallId, params, signal, onUpdate) => {
				const registration = this.#registered.get(name);
				if (!registration || !this.#offers(registration)) {
					return failure(`${tool.title ?? tool.name} is no longer available from ${owner}.`);
				}
				const refusal = toolCallRefusal(this.#policy, tool.name, params);
				if (refusal) return failure(refusal);
				if (signal?.aborted) return failure("The tool call was cancelled.");
				// The mapper releases the call to the client on this first update.
				const result = await this.#wait(toolCallId, client.clientId, signal, () =>
					onUpdate?.({ content: [], details: undefined }),
				);
				return piResult(result);
			},
		};
	}
}

function sameTool(left: ToolDefinition, right: ToolDefinition): boolean {
	return JSON.stringify(left) === JSON.stringify(right);
}

function annotationsOf(annotations: NonNullable<ToolDefinition["annotations"]>) {
	const hints: Record<string, boolean> = {};
	for (const key of ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"] as const) {
		if (typeof annotations[key] === "boolean") hints[key] = annotations[key];
	}
	return hints;
}

function failed(message: string): ToolCallResult {
	return { success: false, pastTenseMessage: message, error: { message } };
}

function failure(message: string) {
	return { content: [{ type: "text" as const, text: message }], details: undefined, isError: true };
}

/** A client's result as pi gives it to the model. */
function piResult(result: ToolCallResult) {
	const content: (TextContent | ImageContent)[] = [];
	for (const block of result.content ?? []) content.push(...piContent(block));
	if (content.length === 0) {
		const text = result.success
			? textOf(result.pastTenseMessage)
			: (result.error?.message ?? textOf(result.pastTenseMessage));
		content.push({ type: "text", text });
	}
	return {
		content,
		details: undefined,
		...(result.structuredContent ? { structuredContent: result.structuredContent as never } : {}),
		...(result.success ? {} : { isError: true }),
	};
}

function piContent(block: ToolResultContent): (TextContent | ImageContent)[] {
	switch (block.type) {
		case ToolResultContentType.Text:
			return [{ type: "text", text: block.text }];
		case ToolResultContentType.EmbeddedResource:
			return block.contentType.startsWith("image/")
				? [{ type: "image", data: block.data, mimeType: block.contentType }]
				: [{ type: "text", text: `[${block.contentType} attachment, not shown]` }];
		case ToolResultContentType.Resource:
			return [{ type: "text", text: block.uri }];
		default:
			return [];
	}
}

function textOf(value: string | { markdown: string }): string {
	return typeof value === "string" ? value : value.markdown;
}

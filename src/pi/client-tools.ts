/**
 * Tools an active client provides, run by that client.
 *
 * A client joins a session with `session/activeClientSet` and lists its tools.
 * Each one becomes a pi tool named `<client>_<tool>` with the client's own
 * description and input schema, where `<client>` is the name the client gives
 * itself (`displayName`), so the names stay the same when it reconnects with a
 * new id. When the model calls it, the turn shows the call with a client
 * `contributor`, and the call waits until the owning client dispatches
 * `chat/toolCallComplete` with the result.
 *
 * By default the tools are reached through codemode, as pi reaches MCP tools:
 * each client is a namespace that the prompt lists in the `codemode` section,
 * and scripts call its tools; `tool_search` can still load one to call it
 * directly. A session created with `clientToolExposure: "direct"` declares them
 * to the model instead.
 *
 * Several clients can offer the same tool under the same name, such as two
 * windows of one editor. The session then has one tool, run by the client that
 * started the turn if it offers it, else by the first that does.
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

/** How the model reaches client tools: from codemode scripts, or declared to it. */
export type ClientToolExposure = "codemode" | "direct";

export const CLIENT_TOOL_EXPOSURES: readonly ClientToolExposure[] = ["codemode", "direct"];

/** pi's codemode tool, which scripts use to call tools that are not declared. */
const CODEMODE_TOOL = "codemode";

/** What the model is told when a client is gone before its call returns. */
export const CLIENT_LEFT_MESSAGE = "The client that provides this tool left the session before it finished.";

/**
 * What a client's tools are named after: the name it gives itself, else its id.
 */
export function clientLabel(client: Pick<SessionActiveClient, "clientId" | "displayName">): string {
	return client.displayName?.trim() || client.clientId;
}

/**
 * A client tool name as pi shows it to the model: the client's label, then the tool's.
 *
 * The limit is 50 characters of `[A-Za-z0-9_-]`, the strictest pi provider's:
 * pi-claude-code rejects the whole tool list otherwise. A name that does not fit,
 * such as one with a UUID client id, keeps the tool's name readable behind a
 * hash of both original fields, so shortening or punctuation cannot merge tools.
 */
export function clientToolName(label: string, toolName: string): string {
	const name = `${label}_${toolName}`;
	if (name.length <= 50 && /^[A-Za-z0-9-]+$/.test(label) && /^[A-Za-z0-9_-]+$/.test(toolName)) {
		return name;
	}
	// Keep the tool readable even with labels such as UUIDs. Hash both original fields
	// so truncation, punctuation and ambiguous separators don't merge tools.
	const hash = createHash("sha256")
		.update(JSON.stringify([label, toolName]))
		.digest("hex")
		.slice(0, 12);
	const safeTool = toolName.replace(/[^A-Za-z0-9_-]/gu, "_");
	return `_${hash}_${safeTool.slice(0, 50 - hash.length - 2)}`;
}

/** One pi tool: every active client offering a tool of this name under the same label. */
interface Registration {
	readonly label: string;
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
	readonly #exposure: ClientToolExposure;
	#pi: ExtensionAPI | undefined;
	readonly #registered = new Map<string, Registration>();
	readonly #pending = new Map<string, PendingCall>();
	/** Calls their client completed itself, so the host does not report them again. */
	readonly #completedByClient = new Set<string>();
	#clients: readonly SessionActiveClient[] = [];
	/** The client that started the current turn, which runs a tool several clients offer. */
	#turnClient: string | undefined;

	constructor(exposure: ClientToolExposure = "codemode") {
		this.#exposure = exposure;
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
		const registration = this.#registered.get(toolName);
		const owner = registration && this.#owner(registration);
		if (!registration || !owner) return undefined;
		const { tool } = registration;
		return {
			contributor: { kind: ToolCallContributorKind.Client, clientId: owner },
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
	}

	/** Notes who started the turn: of the clients offering a tool, that one runs it. */
	setTurnClient(clientId: string | undefined): void {
		this.#turnClient = clientId;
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

	/** The clients offering this tool, in the session's order. */
	#offering(registration: Registration): SessionActiveClient[] {
		return this.#clients.filter(
			(client) =>
				clientLabel(client) === registration.label && client.tools.some((tool) => tool.name === registration.tool.name),
		);
	}

	/** The client that runs this tool now: the one that started the turn if it offers it, else the first. */
	#owner(registration: Registration): string | undefined {
		const offering = this.#offering(registration);
		return (offering.find((client) => client.clientId === this.#turnClient) ?? offering[0])?.clientId;
	}

	#sync(): void {
		const pi = this.#pi;
		if (!pi) return;
		// One tool per name; the first client offering it supplies its declaration.
		const offered = new Map<string, { label: string; client: SessionActiveClient; tool: ToolDefinition }>();
		for (const client of this.#clients) {
			for (const tool of client.tools) {
				const label = clientLabel(client);
				const name = clientToolName(label, tool.name);
				if (!offered.has(name)) offered.set(name, { label, client, tool });
			}
		}
		for (const [name, { label, client, tool }] of offered) {
			const previous = this.#registered.get(name);
			if (
				previous &&
				previous.label === label &&
				sameTool(previous.tool, tool) &&
				previous.definition.exposure !== "hidden"
			) {
				continue;
			}
			const definition = this.#definition(name, label, client, tool);
			this.#registered.set(name, { label, tool, definition });
			pi.registerTool(definition);
		}
		for (const [name, registration] of this.#registered) {
			if (offered.has(name) || registration.definition.exposure === "hidden") continue;
			const hidden = { ...registration.definition, exposure: "hidden" as const };
			this.#registered.set(name, { ...registration, definition: hidden });
			pi.registerTool(hidden);
		}
		if (this.#exposure === "codemode" && offered.size > 0) this.#activateCodemode(pi);
	}

	/**
	 * Codemode tools are reached through pi's codemode tool, which is inactive
	 * until something needs it; pi's MCP extension activates it the same way.
	 */
	#activateCodemode(pi: ExtensionAPI): void {
		const active = pi.getActiveTools();
		if (active.includes(CODEMODE_TOOL)) return;
		if (!pi.getAllTools().some((tool) => tool.name === CODEMODE_TOOL)) return;
		pi.setActiveTools([...active, CODEMODE_TOOL]);
	}

	#definition(name: string, label: string, client: SessionActiveClient, tool: ToolDefinition): PiToolDefinition {
		const owner = client.displayName ?? client.clientId;
		return {
			name,
			label: tool.title ?? tool.name,
			description: tool.description?.trim() || `${tool.title ?? tool.name}, provided by ${owner}`,
			parameters: (tool.inputSchema ?? { type: "object", properties: {} }) as never,
			...(tool.annotations ? { annotations: annotationsOf(tool.annotations) } : {}),
			exposure: this.#exposure,
			namespace: {
				name: clientNamespace(label),
				aliases: [label],
				description: `Tools that ${owner} provides; they run in ${owner}.`,
			},
			execute: async (toolCallId, _params, signal, onUpdate) => {
				const registration = this.#registered.get(name);
				const runner = registration && this.#owner(registration);
				if (!registration || !runner) {
					return failure(`${tool.title ?? tool.name} is no longer available from ${owner}.`);
				}
				if (signal?.aborted) return failure("The tool call was cancelled.");
				const result = await new Promise<ToolCallResult>((resolve) => {
					this.#pending.set(toolCallId, { clientId: runner, resolve });
					signal?.addEventListener("abort", () => this.#fail(toolCallId, "The tool call was cancelled."), {
						once: true,
					});
					// The mapper releases the call to the client on this first update.
					// Even an immediate reply now has a pending owner and resolver.
					onUpdate?.({ content: [], details: undefined });
				});
				return piResult(result);
			},
		};
	}
}

/** The codemode namespace of a client's tools, as `mcp__<server>` is for an MCP server's. */
export function clientNamespace(label: string): string {
	return `client__${label.replace(/[^A-Za-z0-9_-]/gu, "_")}`;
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

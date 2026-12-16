/**
 * Serves each sandboxed session's client tools over MCP.
 *
 * A session that runs in-process gets its client tools from an inline pi
 * extension (client-tools.ts). A sandboxed pi cannot load that extension: it
 * runs in another machine. Instead it connects to this endpoint, a streamable
 * HTTP MCP server on the host, with a bearer token the host made for that
 * session alone. The token names the session; nothing the sandbox sends can
 * choose another one, and nothing it sends changes the session's tool rules.
 *
 * Calls still run on the clients, as before: the endpoint hands each call to
 * the session's {@link ClientTools}, which waits for the owning client's
 * result. MCP gives the call no id the chat knows, so the endpoint matches it
 * to the tool call pi just reported starting, by name and arguments; see
 * `claimToolCall` in rpc-backend.ts.
 *
 * Stateless JSON responses only: no sessions, no server-sent events. Tool
 * list changes reach pi through the backend, which reconnects the server.
 */

import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { ToolCallResult } from "@microsoft/agent-host-protocol";

/** What the endpoint needs from one session. */
export interface EndpointSession {
	/** The tools pi may see, under the names the model uses. */
	listTools(): readonly McpTool[];
	/** Runs one call; resolves with the client's result, or a refusal. */
	callTool(name: string, input: unknown, signal: AbortSignal): Promise<ToolCallResult>;
}

export interface McpTool {
	readonly name: string;
	readonly title?: string;
	readonly description?: string;
	readonly inputSchema: Record<string, unknown>;
	readonly annotations?: Record<string, unknown>;
}

const PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const MAX_BODY = 4 * 1024 * 1024;

export class ClientToolEndpoint {
	readonly #server: Server;
	readonly #sessions = new Map<string, EndpointSession>();
	readonly #log: ((message: string) => void) | undefined;
	#port = 0;

	private constructor(log?: (message: string) => void) {
		this.#log = log;
		this.#server = createServer((request, response) => {
			void this.#handle(request, response).catch((error: unknown) => {
				this.#log?.(`client tool endpoint: ${String(error)}`);
				if (!response.headersSent) response.writeHead(500).end();
			});
		});
	}

	static async start(options: {
		host?: string;
		port?: number;
		log?: (message: string) => void;
	}): Promise<ClientToolEndpoint> {
		const endpoint = new ClientToolEndpoint(options.log);
		await new Promise<void>((resolve, reject) => {
			endpoint.#server.once("error", reject);
			endpoint.#server.listen(options.port ?? 0, options.host ?? "127.0.0.1", () => {
				endpoint.#server.removeListener("error", reject);
				resolve();
			});
		});
		const address = endpoint.#server.address();
		endpoint.#port = typeof address === "object" && address ? address.port : 0;
		return endpoint;
	}

	get port(): number {
		return this.#port;
	}

	/** Opens the endpoint to one session; the token is the session's only credential. Returns a revoke function. */
	register(session: EndpointSession): { readonly token: string; readonly revoke: () => void } {
		const token = randomBytes(32).toString("base64url");
		this.#sessions.set(token, session);
		return { token, revoke: () => this.#sessions.delete(token) };
	}

	async close(): Promise<void> {
		this.#sessions.clear();
		this.#server.closeAllConnections();
		await new Promise<void>((resolve) => this.#server.close(() => resolve()));
	}

	#session(request: IncomingMessage): EndpointSession | undefined {
		const header = request.headers.authorization ?? "";
		const presented = header.startsWith("Bearer ") ? header.slice("Bearer ".length) : "";
		for (const [token, session] of this.#sessions) {
			const a = Buffer.from(presented);
			const b = Buffer.from(token);
			if (a.length === b.length && timingSafeEqual(a, b)) return session;
		}
		return undefined;
	}

	async #handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
		const session = this.#session(request);
		if (!session) {
			response.writeHead(401, { "content-type": "text/plain" }).end("Unauthorized");
			return;
		}
		if (request.method !== "POST") {
			// No server-sent event stream: pi then polls nothing and simply posts.
			response.writeHead(405, { allow: "POST" }).end();
			return;
		}
		const body = await readBody(request);
		if (body === undefined) {
			response.writeHead(413).end();
			return;
		}
		let message: unknown;
		try {
			message = JSON.parse(body);
		} catch {
			sendJson(response, 400, rpcError(null, -32700, "Parse error"));
			return;
		}
		if (Array.isArray(message)) {
			sendJson(response, 400, rpcError(null, -32600, "Batches are not supported"));
			return;
		}
		const { id, method, params } = message as { id?: string | number; method?: string; params?: unknown };
		if (id === undefined) {
			// A notification, such as notifications/initialized or a cancellation.
			response.writeHead(202).end();
			return;
		}
		const abort = new AbortController();
		response.on("close", () => {
			if (!response.writableFinished) abort.abort();
		});
		sendJson(response, 200, await this.#dispatch(session, id, method, params, abort.signal));
	}

	async #dispatch(
		session: EndpointSession,
		id: string | number,
		method: string | undefined,
		params: unknown,
		signal: AbortSignal,
	): Promise<unknown> {
		switch (method) {
			case "initialize": {
				const requested = (params as { protocolVersion?: string } | undefined)?.protocolVersion;
				const protocolVersion = requested && PROTOCOL_VERSIONS.includes(requested) ? requested : PROTOCOL_VERSIONS[0];
				return rpcResult(id, {
					protocolVersion,
					capabilities: { tools: { listChanged: false } },
					serverInfo: { name: "pi-ahp-client-tools", version: "1" },
					instructions: "Tools that the clients connected to this session provide.",
				});
			}
			case "ping":
				return rpcResult(id, {});
			case "tools/list":
				return rpcResult(id, { tools: session.listTools() });
			case "tools/call": {
				const { name, arguments: input } = (params ?? {}) as { name?: string; arguments?: unknown };
				if (typeof name !== "string") return rpcError(id, -32602, "tools/call needs a name");
				const result = await session.callTool(name, input ?? {}, signal);
				return rpcResult(id, mcpResult(result));
			}
			default:
				return rpcError(id, -32601, `Method not found: ${method}`);
		}
	}
}

function readBody(request: IncomingMessage): Promise<string | undefined> {
	return new Promise((resolve, reject) => {
		const chunks: Buffer[] = [];
		let size = 0;
		request.on("data", (chunk: Buffer) => {
			size += chunk.length;
			if (size > MAX_BODY) {
				request.destroy();
				resolve(undefined);
				return;
			}
			chunks.push(chunk);
		});
		request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
		request.on("error", reject);
	});
}

function sendJson(response: ServerResponse, status: number, body: unknown): void {
	response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
}

function rpcResult(id: string | number, result: unknown) {
	return { jsonrpc: "2.0", id, result };
}

function rpcError(id: string | number | null, code: number, message: string) {
	return { jsonrpc: "2.0", id, error: { code, message } };
}

/** A client's AHP result as an MCP `CallToolResult`. */
export function mcpResult(result: ToolCallResult): Record<string, unknown> {
	const content: Record<string, unknown>[] = [];
	for (const block of result.content ?? []) {
		switch (block.type) {
			case "text":
				content.push({ type: "text", text: block.text });
				break;
			case "embeddedResource":
				content.push(
					block.contentType.startsWith("image/")
						? { type: "image", data: block.data, mimeType: block.contentType }
						: { type: "text", text: `[${block.contentType} attachment, not shown]` },
				);
				break;
			case "resource":
				content.push({ type: "text", text: block.uri });
				break;
			default:
				break;
		}
	}
	if (content.length === 0) {
		const message = result.success ? result.pastTenseMessage : (result.error?.message ?? result.pastTenseMessage);
		content.push({ type: "text", text: typeof message === "string" ? message : message.markdown });
	}
	return {
		content,
		...(result.structuredContent ? { structuredContent: result.structuredContent } : {}),
		...(result.success ? {} : { isError: true }),
	};
}

// A stdio MCP server with one tool, `echo`. It writes its pid to the file named by its argument.

import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

writeFileSync(process.argv[2], String(process.pid));

const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);

for await (const line of createInterface({ input: process.stdin })) {
	const { id, method, params } = JSON.parse(line);
	if (method === "initialize") {
		const serverInfo = { name: "echo", version: "1.0.0" };
		send({ id, result: { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo } });
	} else if (method === "tools/list") {
		const inputSchema = { type: "object", properties: { text: { type: "string" } } };
		send({ id, result: { tools: [{ name: "echo", inputSchema }] } });
	} else if (method === "tools/call") {
		send({ id, result: { content: [{ type: "text", text: `echo: ${params.arguments.text}` }] } });
	} else if (id !== undefined) {
		send({ id, error: { code: -32601, message: "Method not found" } });
	}
}

// Loaded into a `pi --mode rpc` child: a scripted model, so RPC tests need no network.
//
// PI_AHP_FAUX_SCRIPT names a JSON file of steps. A step is either a reply text,
// or `{ "call": <tool name substring>, "args": {...} }` for a call to the first
// tool whose name contains it.

import { readFileSync } from "node:fs";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, type Message } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

type Step = string | { readonly call: string; readonly args: Record<string, unknown> };

function tools(messages: readonly Message[]): string[] {
	const names = new Set<string>();
	for (const message of messages) {
		if (message.role !== "system") continue;
		for (const tool of message.toolsAdded ?? []) names.add(tool.name);
		for (const tool of message.toolsRemoved ?? []) names.delete(tool.name);
	}
	return [...names];
}

export default function (pi: ExtensionAPI): void {
	const path = process.env.PI_AHP_FAUX_SCRIPT;
	if (!path) return;
	const steps = JSON.parse(readFileSync(path, "utf8")) as Step[];
	const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1", name: "Faux" }] });
	faux.setResponses(
		steps.map((step) => (context) => {
			if (typeof step === "string") return fauxAssistantMessage(step);
			const name = tools(context.messages).find((tool) => tool.includes(step.call)) ?? `missing_${step.call}`;
			return fauxAssistantMessage(fauxToolCall(name, step.args as never), { stopReason: "toolUse" });
		}),
	);
	pi.registerProvider(faux.provider);
}

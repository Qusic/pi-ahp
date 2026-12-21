/**
 * The terminals pi's shell commands run in, live while their turn runs.
 *
 * pi runs a command without a pty. As the command writes, pi reports all its
 * output again, up to a limit past which it keeps only the end, and the
 * terminal shows what pi reports. Once the command has finished, its tool
 * result carries the outcome, and the terminal goes when its turn does.
 */

import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import {
	ActionType,
	TerminalClaimKind,
	TerminalLifecycleStatus,
	type TerminalState,
	type URI,
} from "@microsoft/agent-host-protocol";
import { sessionUri, toolTerminalUri } from "../core/channels.ts";
import type { AhpHost } from "../core/host.ts";
import { reportedText } from "./pi-output.ts";
import { runsInTerminal, shellOutcome } from "./shell-tools.ts";

interface ShellTerminal {
	readonly uri: URI;
	/** The output the terminal shows. */
	shown: string;
	exited: boolean;
}

/** One chat's shell terminals, for the turn it is running. */
export class ShellTerminals {
	readonly #host: AhpHost;
	readonly #sessionId: string;
	readonly #chat: URI;
	readonly #terminals = new Map<string, ShellTerminal>();

	constructor(host: AhpHost, sessionId: string, chat: URI) {
		this.#host = host;
		this.#sessionId = sessionId;
		this.#chat = chat;
	}

	/** Follows a pi event of the running turn. */
	handle(event: AgentSessionEvent): void {
		switch (event.type) {
			case "tool_execution_start":
				if (runsInTerminal(event)) this.#start(event.toolCallId, event.toolName);
				return;
			case "tool_execution_update":
				this.#show(event.toolCallId, reportedText(event.partialResult) ?? "");
				return;
			case "tool_execution_end":
				this.#exit(event.toolCallId, shellOutcome(reportedText(event.result) ?? "", event.isError).exitCode);
				return;
		}
	}

	/** Ends the turn's terminals: a command still running stopped with it. */
	close(): void {
		for (const [toolCallId, terminal] of this.#terminals) {
			this.#exit(toolCallId, undefined);
			this.#host.deleteChannel(terminal.uri);
		}
		this.#terminals.clear();
	}

	#start(toolCallId: string, toolName: string): void {
		const uri = toolTerminalUri(this.#sessionId, toolCallId);
		const state: TerminalState = {
			title: toolName,
			content: [],
			lifecycle: { status: TerminalLifecycleStatus.Running },
			claim: { kind: TerminalClaimKind.Session, session: sessionUri(this.#sessionId), chat: this.#chat, toolCallId },
			isPty: false,
		};
		this.#host.store.create(uri, state, "terminal");
		this.#terminals.set(toolCallId, { uri, shown: "", exited: false });
	}

	/**
	 * Brings the terminal to the output pi reports. Output that carries on
	 * from what the terminal shows is added to it; once pi keeps only the end,
	 * the terminal shows that instead.
	 */
	#show(toolCallId: string, output: string): void {
		const terminal = this.#terminals.get(toolCallId);
		if (!terminal) return;
		if (!output.startsWith(terminal.shown)) {
			this.#host.dispatchServerAction(terminal.uri, { type: ActionType.TerminalCleared });
			terminal.shown = "";
		}
		this.#write(terminal, output.slice(terminal.shown.length));
		terminal.shown = output;
	}

	#write(terminal: ShellTerminal, data: string): void {
		if (data) this.#host.dispatchServerAction(terminal.uri, { type: ActionType.TerminalData, data });
	}

	#exit(toolCallId: string, exitCode: number | undefined): void {
		const terminal = this.#terminals.get(toolCallId);
		if (!terminal || terminal.exited) return;
		terminal.exited = true;
		this.#host.dispatchServerAction(terminal.uri, {
			type: ActionType.TerminalExited,
			...(exitCode === undefined ? {} : { exitCode }),
		});
	}
}

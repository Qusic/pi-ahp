/**
 * pi's built-in tools that run a shell command.
 *
 * `bash` is the default; a setup can replace it with `powershell`, as on
 * Windows. Both take a `command` and report their output the same way, so
 * they read alike in AHP.
 */

import { ToolResultContentType, type ToolResultTerminalContent } from "@microsoft/agent-host-protocol";
import { toolTerminalUri } from "../core/channels.ts";

const SHELL_TOOLS: ReadonlySet<string> = new Set(["bash", "powershell"]);

export function isShellTool(toolName: string): boolean {
	return SHELL_TOOLS.has(toolName);
}

/**
 * Whether a tool execution runs in a terminal of its own: a shell command the
 * model called, not one a codemode script ran inside its own call.
 */
export function runsInTerminal(execution: {
	readonly toolName: string;
	readonly parentToolCallId?: string | undefined;
}): boolean {
	return isShellTool(execution.toolName) && !execution.parentToolCallId;
}

/** How pi ends the result of a command that exited with a non-zero code. */
const NON_ZERO_EXIT = /(?:^|\n\n)Command exited with code (\d+)$/;

/** What pi tells the model in place of a command's empty output. */
const NO_OUTPUT = "(no output)";

/** What a shell command printed, and the code it exited with if it exited. */
export interface ShellOutcome {
	readonly output: string;
	readonly exitCode?: number;
}

/** A finished shell command's output and exit code, read from the text pi reports for it. */
export function shellOutcome(text: string, isError: boolean): ShellOutcome {
	// A command that was aborted, timed out or never exited ends in another
	// line and has no exit code.
	const exit = isError ? NON_ZERO_EXIT.exec(text) : null;
	const output = exit ? text.slice(0, exit.index) : text;
	const exitCode = isError ? (exit ? Number(exit[1]) : undefined) : 0;
	return { output: output === NO_OUTPUT ? "" : output, ...(exitCode === undefined ? {} : { exitCode }) };
}

/**
 * The terminal a shell tool call runs in: while it runs, live; once it has
 * finished, with its outcome.
 *
 * pi runs the command without a pty and keeps no terminal, so the outcome
 * carries everything pi kept. It is never marked truncated: whatever pi cut
 * before keeping the output is pi's to say, and the output says so itself.
 */
export function shellTerminal(
	call: { readonly sessionId: string; readonly toolCallId: string; readonly toolName: string },
	outcome?: ShellOutcome,
): ToolResultTerminalContent {
	return {
		type: ToolResultContentType.Terminal,
		resource: toolTerminalUri(call.sessionId, call.toolCallId),
		title: call.toolName,
		isPty: false,
		...(outcome
			? {
					result: {
						...(outcome.exitCode === undefined ? {} : { exitCode: outcome.exitCode }),
						preview: outcome.output,
					},
				}
			: {}),
	};
}

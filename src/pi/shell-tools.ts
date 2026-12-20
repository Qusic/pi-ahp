/**
 * pi's built-in tools that run a shell command.
 *
 * `bash` is the default; a setup can replace it with `powershell`, as on
 * Windows. Both take a `command` and report their output the same way, so
 * they read alike in AHP.
 */

const SHELL_TOOLS: ReadonlySet<string> = new Set(["bash", "powershell"]);

export function isShellTool(toolName: string): boolean {
	return SHELL_TOOLS.has(toolName);
}

/**
 * Sandboxes a session can run in, and the tool rules a session can be held to.
 *
 * Both are read from `sandboxes.json` in the AHP directory (`~/.pi/ahp`). The
 * file is optional: without it no session is sandboxed and every client tool
 * is offered as before.
 *
 * ```json
 * {
 *   "endpoint": { "port": 55370 },
 *   "sandboxes": { "work": { "sbx": "pi-work" } },
 *   "toolPolicies": {
 *     "review": {
 *       "allow": ["*"],
 *       "deny": ["*create_agent"],
 *       "arguments": { "*send_agent_prompt": { "agentId": ["Reviewer", "Planner"] } }
 *     }
 *   }
 * }
 * ```
 *
 * A sandboxed session runs `pi --mode rpc` inside the sandbox; see
 * rpc-backend.ts. Its client tools reach it through the host's MCP endpoint;
 * see client-tool-endpoint.ts. Tool rules bind tightly only there: a session
 * that is not sandboxed runs on this machine and can reach whatever the host
 * can, so for it the rules only decide what the model is offered.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { getAhpDir } from "../core/ahp-dir.ts";

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u;

const toolPolicySchema = z.strictObject({
	/** Tool name patterns a session may use; `*` matches any run of characters. Absent allows all. */
	allow: z.array(z.string()).optional(),
	/** Patterns refused even when `allow` matches. */
	deny: z.array(z.string()).optional(),
	/**
	 * Per tool pattern, the values each named argument may take. A call whose
	 * argument is missing or holds another value is refused.
	 */
	arguments: z
		.record(z.string(), z.record(z.string(), z.array(z.union([z.string(), z.number(), z.boolean()]))))
		.optional(),
});

const sandboxSchema = z.union([
	z.strictObject({
		/** A Docker Sandbox (`sbx`) by name. */
		sbx: z.string().regex(NAME),
		/** How the sandbox reaches this host's MCP endpoint. */
		hostAddress: z.string().optional(),
	}),
	z.strictObject({
		/**
		 * Any launcher: the command that runs pi inside the sandbox, as an argv
		 * prefix. `{cwd}` becomes the session's working directory and `{env}`
		 * one `envFlag NAME` pair per variable, whose values the launcher reads
		 * from its own environment.
		 */
		command: z.array(z.string()).min(1),
		envFlag: z.string().optional(),
		hostAddress: z.string().optional(),
	}),
]);

const configSchema = z.strictObject({
	/** Where the MCP endpoint for sandboxed sessions listens. Port 0, the default, picks a free one. */
	endpoint: z
		.strictObject({ host: z.string().optional(), port: z.number().int().min(0).max(65535).optional() })
		.optional(),
	sandboxes: z.record(z.string().regex(NAME), sandboxSchema).optional(),
	toolPolicies: z.record(z.string().regex(NAME), toolPolicySchema).optional(),
});

export type ToolPolicy = z.infer<typeof toolPolicySchema>;
export type SandboxDefinition = z.infer<typeof sandboxSchema>;
export type SandboxConfig = z.infer<typeof configSchema>;

export const EMPTY_SANDBOX_CONFIG: SandboxConfig = {};

export function sandboxConfigPath(): string {
	return join(getAhpDir(), "sandboxes.json");
}

/** Reads the config; a missing file is an empty one, a malformed file an error. */
export function loadSandboxConfig(path: string = sandboxConfigPath()): SandboxConfig {
	let raw: string;
	try {
		raw = readFileSync(path, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return EMPTY_SANDBOX_CONFIG;
		throw error;
	}
	const parsed = configSchema.safeParse(JSON.parse(raw));
	if (!parsed.success) throw new Error(`${path}: ${z.prettifyError(parsed.error)}`);
	return parsed.data;
}

/** The argv that runs `pi` in `sandbox`, and the environment the launcher needs. */
export function sandboxLaunch(
	sandbox: SandboxDefinition,
	workingDirectory: string,
	variables: Readonly<Record<string, string>>,
): { readonly argv: string[] } {
	if ("sbx" in sandbox) {
		const env = Object.keys(variables).flatMap((name) => ["-e", name]);
		return { argv: ["sbx", "exec", "-i", "-w", workingDirectory, ...env, sandbox.sbx, "--", "pi"] };
	}
	const argv = sandbox.command.flatMap((part) => {
		if (part === "{env}") return Object.keys(variables).flatMap((name) => [sandbox.envFlag ?? "-e", name]);
		return [part.replaceAll("{cwd}", workingDirectory)];
	});
	return { argv };
}

/** The address a sandbox uses for this host. Docker Sandboxes name it `host.docker.internal`. */
export function sandboxHostAddress(sandbox: SandboxDefinition): string {
	return sandbox.hostAddress ?? ("sbx" in sandbox ? "host.docker.internal" : "127.0.0.1");
}

// ── Tool rules ────────────────────────────────────────────────────────────

function matches(pattern: string, name: string): boolean {
	const source = pattern
		.split("*")
		.map((part) => part.replace(/[.+?^${}()|[\]\\]/gu, "\\$&"))
		.join(".*");
	return new RegExp(`^${source}$`, "u").test(name);
}

/** Whether a session held to `policy` is offered the tool at all. */
export function toolAllowed(policy: ToolPolicy | undefined, toolName: string): boolean {
	if (!policy) return true;
	if (policy.allow && !policy.allow.some((pattern) => matches(pattern, toolName))) return false;
	return !policy.deny?.some((pattern) => matches(pattern, toolName));
}

/** Why a call breaks `policy`, or undefined when it may run. */
export function toolCallRefusal(policy: ToolPolicy | undefined, toolName: string, input: unknown): string | undefined {
	if (!policy) return undefined;
	if (!toolAllowed(policy, toolName)) return `This session may not use ${toolName}.`;
	const args = (typeof input === "object" && input !== null ? input : {}) as Record<string, unknown>;
	for (const [pattern, limits] of Object.entries(policy.arguments ?? {})) {
		if (!matches(pattern, toolName)) continue;
		for (const [argument, allowed] of Object.entries(limits)) {
			const value = args[argument];
			if (!allowed.some((candidate) => candidate === value)) {
				const shown = allowed.map((candidate) => JSON.stringify(candidate)).join(", ");
				return `This session may call ${toolName} only with ${argument} set to one of: ${shown}.`;
			}
		}
	}
	return undefined;
}

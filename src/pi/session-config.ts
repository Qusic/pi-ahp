/**
 * Pre-creation session configuration.
 *
 * Before `createSession`, a client asks the host what a new session needs to be
 * configured with. The exchange is iterative: the client sends the working
 * directory and whatever the user has filled in so far, and the host returns the
 * *full* current property set plus resolved values — never a delta — so options
 * can appear and disappear as earlier choices are made.
 *
 * Model selection stays out of this schema: models are advertised on
 * `AgentInfo.models` and chosen per message via `Message.model`. The schema here
 * covers only what pi must decide before creating the session.
 *
 * @see https://microsoft.github.io/agent-host-protocol/specification/root-channel
 */

import {
	JsonRpcErrorCodes,
	type ResolveSessionConfigParams,
	type ResolveSessionConfigResult,
	type SessionConfigCompletionsParams,
	type SessionConfigCompletionsResult,
	type SessionConfigPropertySchema,
} from "@microsoft/agent-host-protocol";
import { fileUriToPath } from "../core/uri.ts";
import { ProtocolError } from "../protocol/errors.ts";
import { chooseProjectTrust, type ProjectTrust, readProjectTrust } from "./project-trust.ts";
import type { SandboxConfig } from "./sandbox-config.ts";
import type { SessionPlacement } from "./session-registry.ts";

/** Config key for whether the session's folder is trusted; see project-trust.ts. */
export const PROJECT_TRUST_KEY = "projectTrust";
/** Config key for the sandbox a session runs in; see sandbox-config.ts. */
export const SANDBOX_KEY = "sandbox";
/** Config key for the rule set that limits a session's client tools. */
export const TOOL_POLICY_KEY = "toolPolicy";
/** Config key for values a client attaches to the session, passed into its sandbox. */
export const CONTEXT_KEY = "context";

/** What runs a session on this machine; the sandbox picker's first choice. */
const NO_SANDBOX = "";
const MAX_CONTEXT_VALUE = 4096;

export interface SessionConfigOptions {
	readonly defaultWorkingDirectory: string;
	/** Sandboxes and tool rule sets; absent or empty offers neither property. */
	readonly sandboxes?: SandboxConfig;
}

export class SessionConfigService {
	readonly #options: SessionConfigOptions;

	constructor(options: SessionConfigOptions) {
		this.#options = options;
	}

	/**
	 * Describes what a new session in this directory would do.
	 *
	 * One property: whether the folder is trusted, which decides whether its
	 * trust-gated resources load. As AHP asks, the user's answer is echoed back
	 * where the folder has a choice to make; otherwise the folder's own answer
	 * stands.
	 */
	resolve(params: ResolveSessionConfigParams): ResolveSessionConfigResult {
		const workingDirectory = params.workingDirectory
			? fileUriToPath(params.workingDirectory)
			: this.#options.defaultWorkingDirectory;
		const trust = readProjectTrust(workingDirectory);
		const answer = params.config?.[PROJECT_TRUST_KEY];
		const properties: Record<string, SessionConfigPropertySchema> = {
			[PROJECT_TRUST_KEY]: projectTrustProperty(trust),
		};
		const values: Record<string, unknown> = {
			[PROJECT_TRUST_KEY]: trust.gated && typeof answer === "boolean" ? answer : trust.trusted,
		};
		const sandboxes = Object.keys(this.#options.sandboxes?.sandboxes ?? {});
		if (sandboxes.length > 0) {
			properties[SANDBOX_KEY] = {
				type: "string",
				title: "Sandbox",
				description: "Run pi in a sandbox instead of on this machine. Fixed once the session exists.",
				enum: [NO_SANDBOX, ...sandboxes],
				enumLabels: ["None", ...sandboxes],
			};
			const chosen = params.config?.[SANDBOX_KEY];
			values[SANDBOX_KEY] = typeof chosen === "string" && sandboxes.includes(chosen) ? chosen : NO_SANDBOX;
		}
		const policies = Object.keys(this.#options.sandboxes?.toolPolicies ?? {});
		if (policies.length > 0) {
			properties[TOOL_POLICY_KEY] = {
				type: "string",
				title: "Client tool rules",
				description:
					"Limits which of the clients' tools the session may call. Binding only in a sandbox: on this machine pi can reach what the host can.",
				enum: ["", ...policies],
				enumLabels: ["All tools", ...policies],
			};
			const chosen = params.config?.[TOOL_POLICY_KEY];
			values[TOOL_POLICY_KEY] = typeof chosen === "string" && policies.includes(chosen) ? chosen : "";
		}
		return { schema: { type: "object", properties }, values };
	}

	/**
	 * Where a new session runs, from the answers a client sent with
	 * `createSession`. Refuses an unknown sandbox or rule set rather than
	 * quietly running the session unsandboxed or unrestricted.
	 */
	placementOf(config: Readonly<Record<string, unknown>> | undefined): SessionPlacement | undefined {
		const sandbox = config?.[SANDBOX_KEY];
		const toolPolicy = config?.[TOOL_POLICY_KEY];
		const context = config?.[CONTEXT_KEY];
		const placement: { sandbox?: string; toolPolicy?: string; context?: Record<string, string> } = {};
		if (sandbox !== undefined && sandbox !== NO_SANDBOX) {
			if (typeof sandbox !== "string" || !this.#options.sandboxes?.sandboxes?.[sandbox]) {
				throw ProtocolError.invalidParams(`${SANDBOX_KEY} names no configured sandbox: ${String(sandbox)}`);
			}
			placement.sandbox = sandbox;
		}
		if (toolPolicy !== undefined && toolPolicy !== "") {
			if (typeof toolPolicy !== "string" || !this.#options.sandboxes?.toolPolicies?.[toolPolicy]) {
				throw ProtocolError.invalidParams(`${TOOL_POLICY_KEY} names no configured rule set: ${String(toolPolicy)}`);
			}
			placement.toolPolicy = toolPolicy;
		}
		if (context !== undefined) {
			if (typeof context !== "object" || context === null || Array.isArray(context)) {
				throw ProtocolError.invalidParams(`${CONTEXT_KEY} must map names to strings`);
			}
			const values: Record<string, string> = {};
			for (const [key, value] of Object.entries(context)) {
				if (
					!/^[A-Za-z][A-Za-z0-9_]{0,63}$/u.test(key) ||
					typeof value !== "string" ||
					value.length > MAX_CONTEXT_VALUE
				) {
					throw ProtocolError.invalidParams(
						`${CONTEXT_KEY} keys are identifiers and values strings of at most ${MAX_CONTEXT_VALUE} characters`,
					);
				}
				values[key] = value;
			}
			placement.context = values;
		}
		return Object.keys(placement).length > 0 ? placement : undefined;
	}

	/**
	 * Applies the answers a client sent with `createSession`.
	 *
	 * Runs before the session exists, so a refusal leaves nothing behind.
	 */
	applyAtCreation(workingDirectory: string, config: Readonly<Record<string, unknown>> | undefined): void {
		const trusted = config?.[PROJECT_TRUST_KEY];
		if (trusted === undefined) {
			return;
		}
		if (typeof trusted !== "boolean") {
			throw ProtocolError.invalidParams(`${PROJECT_TRUST_KEY} must be true or false.`);
		}
		try {
			chooseProjectTrust(workingDirectory, trusted);
		} catch (error) {
			const cause = error instanceof Error ? error.message : String(error);
			throw new ProtocolError(
				JsonRpcErrorCodes.InternalError,
				`Could not save the project trust decision for ${workingDirectory}: ${cause}`,
			);
		}
	}

	/**
	 * No dynamic values to enumerate.
	 *
	 * Every property this host exposes has a static domain, so the completions
	 * endpoint exists only to keep a client that probes it from erroring.
	 */
	completions(_params: SessionConfigCompletionsParams): SessionConfigCompletionsResult {
		return { items: [] };
	}
}

function projectTrustProperty(trust: ProjectTrust): SessionConfigPropertySchema {
	const title = "Trust project folder";
	if (!trust.gated) {
		return {
			type: "boolean",
			title,
			description: "This folder has no trust-gated project resources.",
			readOnly: true,
		};
	}
	const source = trust.saved
		? `Saved decision for ${trust.saved.path}.`
		: `No saved decision; pi's defaultProjectTrust is "${trust.defaultProjectTrust}".`;
	// Not `sessionMutable`: resources load when the session is created.
	return {
		type: "boolean",
		title,
		description: `${source} Trust lets pi load this folder's .pi settings, extensions and skills. Changing it saves a decision for this folder in pi's trust store, which pi also uses.`,
	};
}

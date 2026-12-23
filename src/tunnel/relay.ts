/**
 * Keeps this host's tunnel hosted.
 *
 * `devtunnel host` holds the tunnel's connection to the relay service. When it
 * stops on its own, the host and its sessions stay up while the tunnel is
 * prepared again and `devtunnel host` restarted, after a wait that grows while
 * attempts fail. Only a logged-out account, which its user has to fix, ends it.
 *
 * Nothing `devtunnel host` prints is read: what counts is that it exited, and
 * what the `devtunnel` commands that prepare the tunnel answer.
 */

import { NotLoggedInError } from "./devtunnel.ts";

/** The part of a `devtunnel host` process the relay drives. */
export interface HostProcess {
	once(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
	once(event: "error", listener: (error: Error) => void): unknown;
	kill(signal?: NodeJS.Signals): unknown;
}

export interface TunnelRelayOptions {
	/** Prepares the tunnel to be hosted, and returns its id. */
	readonly prepare: () => Promise<string>;
	/** Starts `devtunnel host` for the tunnel. */
	readonly spawnHost: (tunnelId: string) => HostProcess;
	readonly log: (message: string) => void;
}

/** The first wait before restarting `devtunnel host`; each failed attempt in a row doubles it. */
const FIRST_WAIT_MS = 1_000;
const LONGEST_WAIT_MS = 60_000;
/** How long `devtunnel host` must run before the wait starts again from the first. */
const STEADY_MS = 60_000;
/** How long `devtunnel host` has to exit once asked, before it is killed. */
const KILL_GRACE_MS = 5_000;

type Phase =
	| { readonly kind: "hosting"; readonly child: HostProcess }
	| { readonly kind: "waiting"; readonly timer: NodeJS.Timeout }
	| { readonly kind: "preparing" }
	| { readonly kind: "ended" };

export class TunnelRelay {
	readonly #options: TunnelRelayOptions;
	#phase: Phase = { kind: "ended" };
	#wait = FIRST_WAIT_MS;
	readonly #gaveUp = Promise.withResolvers<string>();
	#stopping: PromiseWithResolvers<void> | undefined;

	constructor(options: TunnelRelayOptions) {
		this.#options = options;
	}

	/** Settles with why the relay gave up hosting the tunnel. */
	get gaveUp(): Promise<string> {
		return this.#gaveUp.promise;
	}

	/** Hosts the tunnel `prepare` prepared. */
	start(tunnelId: string): void {
		this.#host(tunnelId);
	}

	/** Stops hosting the tunnel, settling once `devtunnel host` has exited. */
	stop(): Promise<void> {
		if (this.#stopping) return this.#stopping.promise;
		this.#stopping = Promise.withResolvers();
		const phase = this.#phase;
		switch (phase.kind) {
			case "hosting": {
				phase.child.kill();
				// One that will not exit should not keep the host from exiting.
				const killing = setTimeout(() => phase.child.kill("SIGKILL"), KILL_GRACE_MS);
				killing.unref();
				phase.child.once("exit", () => clearTimeout(killing));
				break;
			}
			case "waiting":
				clearTimeout(phase.timer);
				this.#end();
				break;
			case "preparing":
				// It ends once the commands preparing the tunnel answer.
				break;
			case "ended":
				this.#end();
		}
		return this.#stopping.promise;
	}

	#host(tunnelId: string): void {
		const child = this.#options.spawnHost(tunnelId);
		const since = Date.now();
		this.#phase = { kind: "hosting", child };
		let exited = false;
		const onExit = (reason: string): void => {
			if (exited) return;
			exited = true;
			this.#onExit(reason, Date.now() - since);
		};
		child.once("exit", (code, signal) =>
			onExit(signal ? `devtunnel host was stopped by ${signal}` : `devtunnel host exited with code ${code}`),
		);
		child.once("error", (error) => onExit(`devtunnel host failed: ${error.message}`));
	}

	#onExit(reason: string, ranMs: number): void {
		if (this.#stopping) {
			this.#end();
			return;
		}
		if (ranMs >= STEADY_MS) this.#wait = FIRST_WAIT_MS;
		this.#retry(reason);
	}

	#retry(reason: string): void {
		this.#options.log(reason);
		this.#options.log(`restarting devtunnel host in ${this.#wait / 1000}s`);
		const timer = setTimeout(() => void this.#prepareAndHost(), this.#wait);
		this.#phase = { kind: "waiting", timer };
		this.#wait = Math.min(this.#wait * 2, LONGEST_WAIT_MS);
	}

	async #prepareAndHost(): Promise<void> {
		this.#phase = { kind: "preparing" };
		let tunnelId: string;
		try {
			tunnelId = await this.#options.prepare();
		} catch (error) {
			if (this.#stopping) {
				this.#end();
			} else if (error instanceof NotLoggedInError) {
				this.#end();
				this.#gaveUp.resolve(error.message);
			} else {
				this.#retry((error as Error).message);
			}
			return;
		}
		if (this.#stopping) {
			this.#end();
			return;
		}
		this.#host(tunnelId);
	}

	#end(): void {
		this.#phase = { kind: "ended" };
		this.#stopping?.resolve();
	}
}

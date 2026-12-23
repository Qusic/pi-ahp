#!/usr/bin/env node
/**
 * Serves pi-ahp in the fixed Dev Tunnel shape VS Code discovers. Dev Tunnels
 * controls remote access; the forwarded loopback listener has no URL token.
 */

import { spawn } from "node:child_process";
import { startHost, VERSION } from "../host/serve.ts";
import { DevTunnelCli, TunnelError } from "../tunnel/devtunnel.ts";
import { nameLabel, TUNNEL_PORT } from "../tunnel/discovery.ts";
import { TunnelRelay } from "../tunnel/relay.ts";

function log(message: string): void {
	process.stderr.write(`${message}\n`);
}

async function main(): Promise<void> {
	const args = process.argv.slice(2);
	if (args.includes("--help") || args.includes("-h")) {
		log(
			[
				`pi-ahp-tunnel v${VERSION}`,
				"",
				"Usage: pi-ahp-tunnel [--name <label>] [--cwd <path>] [--verbose]",
				"",
				"Reuses this host's tunnel, creating one on the first run. `--name`",
				"sets the display label shown by clients; without it, an existing",
				"label is left alone.",
				"",
				"Serves the host over a dev tunnel that compatible AHP clients can",
				"discover. It requires `devtunnel` on PATH and an existing login:",
				"",
				"    devtunnel user login -g      GitHub account",
				"    devtunnel user login         Microsoft account (the default)",
				"",
				"Add -d for device-code auth when there is no browser. See",
				"`devtunnel user login --help` for the rest.",
				"",
				"Does not read or modify pi-ahp's direct-listener settings. The",
				`discovery port is fixed at ${TUNNEL_PORT}; remote access is controlled`,
				"by Microsoft Dev Tunnels rather than an additional URL token.",
				"",
				"If `devtunnel host` stops, pi-ahp keeps its sessions and restarts it,",
				"waiting longer between attempts while they fail. It stops trying only",
				"when devtunnel is logged out.",
			].join("\n"),
		);
		return;
	}

	const flag = (name: string): string | undefined => {
		const index = args.indexOf(name);
		return index >= 0 ? args[index + 1] : undefined;
	};
	const verbose = args.includes("--verbose");
	const workingDirectory = flag("--cwd") ?? process.cwd();

	const devtunnel = new DevTunnelCli();
	const requested = flag("--name");
	const name = requested ? nameLabel(requested) : undefined;
	if (requested && !name) {
		log(`ignoring --name ${requested}: nothing left after removing characters a label cannot hold`);
	}
	const prepare = () => devtunnel.prepare(name, log);
	const tunnelId = await prepare();

	// The host must be up before the tunnel forwards to it, or the first client
	// through the relay hits a closed port.
	const server = await startHost({
		host: "127.0.0.1",
		port: TUNNEL_PORT,
		workingDirectory,
		...(verbose ? { log } : {}),
	});
	log(`listening on 127.0.0.1:${server.port}, working directory: ${workingDirectory}`);
	log("remote access control: Microsoft Dev Tunnels; local listener: no URL token");

	const relay = new TunnelRelay({
		prepare,
		spawnHost: (id) => spawn("devtunnel", ["host", id], { stdio: "inherit" }),
		log,
	});
	relay.start(tunnelId);

	const shutdown = async (code: number): Promise<never> => {
		await server.close();
		process.exit(code);
	};
	// Shutting down goes through `devtunnel host`, not alongside it. Exiting
	// while it still ran raced: it outlived us, kept the relay connection, and
	// the tunnel looked hosted by a process that was gone.
	let stopping = false;
	const stop = (): void => {
		if (stopping) {
			// A second Ctrl-C means the wait itself is the problem.
			process.exit(1);
		}
		stopping = true;
		void relay.stop().then(() => shutdown(0));
	};
	process.on("SIGINT", stop);
	process.on("SIGTERM", stop);
	void relay.gaveUp.then((reason) => {
		log(reason);
		return shutdown(1);
	});
	log("");
	log("Connect from a Dev Tunnel-capable AHP client signed in to the same account.");
}

try {
	await main();
} catch (error) {
	if (error instanceof TunnelError) {
		process.stderr.write(`pi-ahp-tunnel: ${error.message}\n`);
		process.exit(1);
	}
	throw error;
}

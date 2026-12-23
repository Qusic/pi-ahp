/** Dev Tunnel command handling and compatible-client discovery metadata. */

import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
	DevTunnelCli,
	type DevTunnelCommandResult,
	devtunnelRunner,
	NotLoggedInError,
	TunnelError,
} from "../src/tunnel/devtunnel.ts";
import {
	displayLabel,
	IDENTITY_LABEL,
	LAUNCHER_LABEL,
	nameLabel,
	PROTOCOL_LABEL,
	TUNNEL_PORT,
} from "../src/tunnel/discovery.ts";
import { useEnvironmentVariable } from "./support/environment.ts";

interface FakeResponse {
	readonly status?: number | null;
	readonly signal?: NodeJS.Signals | null;
	readonly stdout?: string;
	readonly stderr?: string;
}

async function withFakeDevtunnel(
	responses: readonly FakeResponse[],
	run: (cli: DevTunnelCli) => Promise<unknown>,
): Promise<string[][]> {
	const calls: string[][] = [];
	let index = 0;
	const cli = new DevTunnelCli(async (args): Promise<DevTunnelCommandResult> => {
		const response = responses[index++];
		if (!response) throw new Error(`unexpected devtunnel call: ${args.join(" ")}`);
		calls.push([...args]);
		return {
			status: response.status === undefined ? 0 : response.status,
			signal: response.signal ?? null,
			stdout: response.stdout ?? "",
			stderr: response.stderr ?? "",
		};
	});
	await run(cli);
	assert.equal(index, responses.length, "every fake devtunnel response should be consumed");
	return calls;
}

const tunnelListCall = ["list", "--all-labels", IDENTITY_LABEL, "--all-labels", LAUNCHER_LABEL, "--json"];
const createPortCall = ["port", "create", "sample.usw2", "-p", "31546", "--protocol", "http", "--json"];
const listPortsCall = ["port", "list", "sample.usw2", "--json"];

describe("tunnel discovery contract", () => {
	it("uses the shared discovery labels and port", () => {
		assert.equal(LAUNCHER_LABEL, "vscode-server-launcher");
		assert.equal(PROTOCOL_LABEL, "protocolv5");
		assert.equal(TUNNEL_PORT, 31546);
	});

	it("keeps the identity label out of the display name", () => {
		assert.ok(IDENTITY_LABEL.startsWith("_"));
		assert.equal(displayLabel([LAUNCHER_LABEL, PROTOCOL_LABEL, IDENTITY_LABEL]), undefined);
		assert.equal(displayLabel([LAUNCHER_LABEL, PROTOCOL_LABEL, IDENTITY_LABEL, "devbox"]), "devbox");
		assert.equal(displayLabel(["banl", "protocolv5", LAUNCHER_LABEL, "_flag3"]), "banl");
	});

	it("folds a name the way VS Code does", () => {
		assert.equal(nameLabel("my box"), "mybox");
		assert.equal(nameLabel("--weird--"), "weird--");
		assert.equal(nameLabel("a".repeat(40)), "a".repeat(20));
		assert.equal(nameLabel(".."), undefined);
	});
});

describe("devtunnel account and catalogue", () => {
	it("reports when the CLI is not installed", async (t) => {
		const root = mkdtempSync(join(tmpdir(), "pi-ahp-no-devtunnel-"));
		t.after(() => rmSync(root, { recursive: true, force: true }));
		useEnvironmentVariable(t, "PATH", root);
		await assert.rejects(
			new DevTunnelCli().requireLogin(),
			(error: unknown) => error instanceof TunnelError && /not found on PATH/u.test(error.message),
		);
	});

	it("ends a command that does not finish in time", async (t) => {
		const root = mkdtempSync(join(tmpdir(), "pi-ahp-stuck-devtunnel-"));
		t.after(() => rmSync(root, { recursive: true, force: true }));
		writeFileSync(join(root, "devtunnel"), "#!/bin/sh\nexec /bin/sleep 30\n");
		chmodSync(join(root, "devtunnel"), 0o755);
		useEnvironmentVariable(t, "PATH", root);
		await assert.rejects(
			new DevTunnelCli(devtunnelRunner(200)).requireLogin(),
			(error: unknown) =>
				error instanceof TunnelError &&
				error.message ===
					"devtunnel user show did not finish within 0.2s; check for a system prompt waiting for an answer",
		);
	});

	it("requires a logged-in account", async () => {
		assert.deepEqual(await withFakeDevtunnel([{ stdout: '{"status":"Logged in"}' }], (cli) => cli.requireLogin()), [
			["user", "show", "--json"],
		]);
		await withFakeDevtunnel([{ stdout: '{"status":"Not logged in"}' }], (cli) =>
			assert.rejects(
				cli.requireLogin(),
				(error: unknown) => error instanceof NotLoggedInError && /not logged in/i.test(error.message),
			),
		);
	});

	it("reports account inspection failures", async () => {
		for (const [response, message] of [
			[{ status: 2, stderr: "credential store failed" }, /user show failed.*credential store failed/su],
			[{ stdout: "not json" }, /user show returned invalid JSON/su],
			[{ stdout: "{}" }, /user show returned an unexpected response/su],
		] as const) {
			await withFakeDevtunnel([response], (cli) => assert.rejects(cli.requireLogin(), message));
		}
	});

	it("finds this host's first labelled tunnel", async () => {
		const tunnel = { tunnelId: "sample.usw2", labels: [IDENTITY_LABEL, LAUNCHER_LABEL, "sample"] };
		const calls = await withFakeDevtunnel([{ stdout: JSON.stringify({ tunnels: [tunnel] }) }], async (cli) => {
			assert.deepEqual(await cli.findTunnel(), tunnel);
		});
		assert.deepEqual(calls, [tunnelListCall]);
	});

	it("returns no tunnel for a successful empty listing", async () => {
		for (const stdout of ['{"warning":"No tunnels found."}', '{"tunnels":[]}']) {
			await withFakeDevtunnel([{ stdout }], async (cli) => assert.equal(await cli.findTunnel(), undefined));
		}
	});

	it("reports tunnel listing failures and malformed responses", async () => {
		for (const [response, message] of [
			[{ status: 2, stderr: "listing failed" }, /list failed.*listing failed/su],
			[{ stdout: "not json" }, /list returned invalid JSON/su],
			[{ stdout: '{"warning":"partial results"}' }, /list returned an unexpected response/su],
			[{ stdout: '{"tunnels":[{"tunnelId":42,"labels":[]}]}' }, /list returned an unexpected response/su],
			[
				{ stdout: '{"tunnels":[{"tunnelId":"other.usw2","labels":["unrelated"]}]}' },
				/list returned an unexpected response/su,
			],
		] as const) {
			await withFakeDevtunnel([response], (cli) => assert.rejects(cli.findTunnel(), message));
		}
	});

	it("creates a tunnel with identity, protocol, launcher, and display labels", async () => {
		const calls = await withFakeDevtunnel([{ stdout: '{"tunnel":{"tunnelId":"sample.usw2"}}' }], async (cli) =>
			assert.equal(await cli.createTunnel("devbox"), "sample.usw2"),
		);
		assert.deepEqual(calls, [
			["create", "--json", "-l", LAUNCHER_LABEL, "-l", PROTOCOL_LABEL, "-l", IDENTITY_LABEL, "-l", "devbox"],
		]);
	});

	it("rejects failed or malformed tunnel creation", async () => {
		for (const [response, message] of [
			[{ status: 1, stderr: "denied" }, /create failed.*denied/su],
			[{ stdout: "not json" }, /create returned invalid JSON/su],
			[{ stdout: "{}" }, /create returned an unexpected response/su],
		] as const) {
			await withFakeDevtunnel([response], (cli) => assert.rejects(cli.createTunnel(undefined), message));
		}
	});

	it("renames a tunnel without disturbing reserved labels", async () => {
		const calls = await withFakeDevtunnel([{}, {}], async (cli) => {
			await cli.rename("sample.usw2", "old", "new");
			await cli.rename("sample.usw2", undefined, "first");
		});
		assert.deepEqual(calls, [
			["update", "sample.usw2", "--add-labels", "new", "--remove-labels", "old"],
			["update", "sample.usw2", "--add-labels", "first"],
		]);
	});

	it("reports a failed rename", async () => {
		await withFakeDevtunnel([{ status: 1, stderr: "denied" }], (cli) =>
			assert.rejects(cli.rename("sample.usw2", "old", "new"), /update failed.*denied/su),
		);
	});
});

describe("devtunnel port", () => {
	it("creates port 31546 when a successful listing lacks it", async () => {
		for (const stdout of ['{"ports":[]}', '{"warning":"No ports found."}', '{"ports":[{"portNumber":8080}]}']) {
			const calls = await withFakeDevtunnel([{ stdout }, {}], (cli) => cli.ensurePort("sample.usw2"));
			assert.deepEqual(calls, [listPortsCall, createPortCall]);
		}
	});

	it("keeps an existing port 31546", async () => {
		const calls = await withFakeDevtunnel(
			[{ stdout: JSON.stringify({ ports: [{ portNumber: TUNNEL_PORT, protocol: "http" }] }) }],
			(cli) => cli.ensurePort("sample.usw2"),
		);
		assert.deepEqual(calls, [listPortsCall]);
	});

	it("rejects malformed port listings", async () => {
		for (const stdout of ["not json", '{"ports":[{"portNumber":"31546"}]}', '{"ports":[{}]}']) {
			await withFakeDevtunnel([{ stdout }], (cli) => assert.rejects(cli.ensurePort("sample.usw2"), TunnelError));
		}
	});

	it("reports listing and creation failures", async () => {
		const cases: Array<[FakeResponse[], RegExp]> = [
			[[{ status: 1, stderr: "list failed" }], /port list failed/],
			[[{ stdout: '{"ports":[]}' }, { status: 1, stderr: "create failed" }], /port create failed/],
		];
		for (const [responses, message] of cases) {
			await withFakeDevtunnel(responses, (cli) => assert.rejects(cli.ensurePort("sample.usw2"), message));
		}
	});
});

describe("preparing the tunnel", () => {
	const loggedIn = { stdout: '{"status":"Logged in"}' };
	const withPort = { stdout: JSON.stringify({ ports: [{ portNumber: TUNNEL_PORT }] }) };

	it("creates this host's tunnel on its first run, named if asked, with its port", async () => {
		const logs: string[] = [];
		const calls = await withFakeDevtunnel(
			[loggedIn, { stdout: '{"tunnels":[]}' }, { stdout: '{"tunnel":{"tunnelId":"sample.usw2"}}' }, withPort],
			async (cli) => assert.equal(await cli.prepare("devbox", (message) => logs.push(message)), "sample.usw2"),
		);
		assert.deepEqual(calls, [
			["user", "show", "--json"],
			tunnelListCall,
			["create", "--json", "-l", LAUNCHER_LABEL, "-l", PROTOCOL_LABEL, "-l", IDENTITY_LABEL, "-l", "devbox"],
			listPortsCall,
		]);
		assert.deepEqual(logs, ["tunnel: sample.usw2 (new, named devbox)"]);
	});

	it("reuses this host's tunnel, renaming it only to a name it does not have", async () => {
		const listed = {
			stdout: JSON.stringify({
				tunnels: [{ tunnelId: "sample.usw2", labels: [IDENTITY_LABEL, LAUNCHER_LABEL, PROTOCOL_LABEL, "devbox"] }],
			}),
		};
		const cases = [
			{ name: undefined, renames: [], log: "tunnel: sample.usw2 (reused)" },
			{ name: "devbox", renames: [], log: "tunnel: sample.usw2 (reused)" },
			{
				name: "laptop",
				renames: [["update", "sample.usw2", "--add-labels", "laptop", "--remove-labels", "devbox"]],
				log: "tunnel: sample.usw2 (reused, renamed to laptop)",
			},
		];
		for (const { name, renames, log } of cases) {
			const logs: string[] = [];
			const calls = await withFakeDevtunnel([loggedIn, listed, ...renames.map(() => ({})), withPort], async (cli) =>
				assert.equal(await cli.prepare(name, (message) => logs.push(message)), "sample.usw2"),
			);
			assert.deepEqual(
				{ calls, logs },
				{ calls: [["user", "show", "--json"], tunnelListCall, ...renames, listPortsCall], logs: [log] },
				`named ${name}`,
			);
		}
	});
});

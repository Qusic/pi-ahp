/** Keeping the tunnel hosted while `devtunnel host` comes and goes. */

import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { it, type TestContext } from "node:test";
import { NotLoggedInError, TunnelError } from "../src/tunnel/devtunnel.ts";
import { type HostProcess, TunnelRelay } from "../src/tunnel/relay.ts";

/** A `devtunnel host` process that exits when the test says. */
class FakeHost extends EventEmitter implements HostProcess {
	readonly #events: string[];

	constructor(events: string[]) {
		super();
		this.#events = events;
	}

	kill(signal: NodeJS.Signals = "SIGTERM"): boolean {
		this.#events.push(`kill ${signal} at ${Date.now()}`);
		return true;
	}
}

/**
 * A relay on mocked time, starting at 0, whose `prepare` answers each call
 * with the next of `prepared`; and everything it did, in order, with when it
 * prepared the tunnel and killed `devtunnel host`.
 */
function fakeRelay(t: TestContext, prepared: Array<() => Promise<string>> = []) {
	t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
	const events: string[] = [];
	let host: FakeHost | undefined;
	const relay = new TunnelRelay({
		prepare: () => {
			events.push(`prepare at ${Date.now()}`);
			const next = prepared.shift();
			if (!next) throw new Error("unexpected prepare");
			return next();
		},
		spawnHost: (tunnelId) => {
			events.push(`host ${tunnelId}`);
			host = new FakeHost(events);
			return host;
		},
		log: (message) => events.push(message),
	});
	/**
	 * Lets `ms` pass, and what it set going settle. Mocked time stamps all it
	 * fires with when the tick ends, so it passes in two ticks: what is due at
	 * the end is stamped then, and what came early a moment before.
	 */
	const pass = async (ms: number) => {
		for (const tick of [ms - 1, 1]) {
			t.mock.timers.tick(tick);
			await new Promise((resolve) => setImmediate(resolve));
		}
	};
	return { relay, events, pass, host: () => host as FakeHost };
}

/** What `promise` settled with, once it has, as of the last time the test let time pass. */
function track<T>(promise: Promise<T>): { settled?: { value: T } } {
	const tracked: { settled?: { value: T } } = {};
	void promise.then((value) => {
		tracked.settled = { value };
	});
	return tracked;
}

const prepares = (id: string) => async () => id;
const fails = (error: Error) => async () => Promise.reject(error);

it("restarts devtunnel host when it stops, waiting longer in a row and afresh after a steady run", async (t) => {
	const { relay, events, pass, host } = fakeRelay(t, [prepares("t1"), prepares("t1"), prepares("t1"), prepares("t2")]);
	relay.start("t1");
	host().emit("exit", 1, null);
	await pass(1_000);
	host().emit("error", new Error("spawn failed"));
	// Node may report the exit of a process that failed, too: it is one stop.
	host().emit("exit", 1, null);
	await pass(2_000);
	// Just short of a steady run, then a steady one.
	await pass(59_999);
	host().emit("exit", 1, null);
	await pass(4_000);
	await pass(60_000);
	host().emit("exit", null, "SIGHUP");
	await pass(1_000);

	assert.deepEqual(events, [
		"host t1",
		"devtunnel host exited with code 1",
		"restarting devtunnel host in 1s",
		"prepare at 1000",
		"host t1",
		"devtunnel host failed: spawn failed",
		"restarting devtunnel host in 2s",
		"prepare at 3000",
		"host t1",
		"devtunnel host exited with code 1",
		"restarting devtunnel host in 4s",
		"prepare at 66999",
		"host t1",
		"devtunnel host was stopped by SIGHUP",
		"restarting devtunnel host in 1s",
		"prepare at 127999",
		"host t2",
	]);
});

it("keeps trying while the tunnel cannot be prepared, up to a minute apart, and gives up once logged out", async (t) => {
	const failures = Array.from({ length: 7 }, () => fails(new TunnelError("devtunnel list failed")));
	const { relay, events, pass, host } = fakeRelay(t, [...failures, fails(new NotLoggedInError("log in"))]);
	const gaveUp = track(relay.gaveUp);
	relay.start("t1");
	host().emit("exit", 1, null);
	for (const wait of [1, 2, 4, 8, 16, 32, 60, 60]) await pass(wait * 1_000);
	// Having given up, it prepares nothing more.
	await pass(60_000);

	assert.deepEqual(gaveUp.settled, { value: "log in" });
	const failed = [
		[1_000, 2],
		[3_000, 4],
		[7_000, 8],
		[15_000, 16],
		[31_000, 32],
		[63_000, 60],
		[123_000, 60],
	];
	assert.deepEqual(events, [
		"host t1",
		"devtunnel host exited with code 1",
		"restarting devtunnel host in 1s",
		...failed.flatMap(([at, wait]) => [
			`prepare at ${at}`,
			"devtunnel list failed",
			`restarting devtunnel host in ${wait}s`,
		]),
		"prepare at 183000",
	]);
});

it("stops devtunnel host, killing it if it does not exit, and does not restart it", async (t) => {
	for (const [name, exits] of [
		["exits when asked", true],
		["has to be killed", false],
	] as const) {
		await t.test(name, async (t) => {
			const { relay, events, pass, host } = fakeRelay(t);
			relay.start("t1");
			const stopped = track(relay.stop());
			if (!exits) await pass(5_000);
			host().emit("exit", null, exits ? "SIGTERM" : "SIGKILL");
			await pass(60_000);

			assert.deepEqual(
				{ events, stopped: stopped.settled !== undefined },
				{ events: ["host t1", "kill SIGTERM at 0", ...(exits ? [] : ["kill SIGKILL at 5000"])], stopped: true },
			);
		});
	}
});

it("stops while waiting to restart devtunnel host or preparing the tunnel, without restarting it", async (t) => {
	await t.test("waiting", async (t) => {
		const { relay, events, pass, host } = fakeRelay(t);
		relay.start("t1");
		host().emit("exit", 1, null);
		const stopped = track(relay.stop());
		await pass(60_000);

		assert.deepEqual(
			{ events, stopped: stopped.settled !== undefined },
			{
				events: ["host t1", "devtunnel host exited with code 1", "restarting devtunnel host in 1s"],
				stopped: true,
			},
		);
	});

	for (const [name, succeeds] of [
		["preparing, which then succeeds", true],
		["preparing, which then fails", false],
	] as const) {
		await t.test(name, async (t) => {
			let prepared!: PromiseWithResolvers<string>;
			const { relay, events, pass, host } = fakeRelay(t, [
				() => {
					prepared = Promise.withResolvers();
					return prepared.promise;
				},
			]);
			relay.start("t1");
			host().emit("exit", 1, null);
			await pass(1_000);
			const stopped = track(relay.stop());
			if (succeeds) prepared.resolve("t1");
			else prepared.reject(new TunnelError("devtunnel list failed"));
			await pass(60_000);

			assert.deepEqual(
				{ events, stopped: stopped.settled !== undefined },
				{
					events: [
						"host t1",
						"devtunnel host exited with code 1",
						"restarting devtunnel host in 1s",
						"prepare at 1000",
					],
					stopped: true,
				},
			);
		});
	}
});

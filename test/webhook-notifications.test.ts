/** Committed Pi-host turn outcomes drive offline client webhooks, not subscriptions. */

import assert from "node:assert/strict";
import { basename } from "node:path";
import { it } from "node:test";
import { ActionType, type ChatState, MessageKind, ResponsePartKind, TurnState } from "@microsoft/agent-host-protocol";
import { WebhookNotifications } from "../src/host/webhook-notifications.ts";
import { WebhookRegistrationService } from "../src/host/webhook-registration.ts";
import { archiveSessionFixture } from "./support/archive-session.ts";
import { eventually } from "./support/async.ts";

it("delivers each effective ready/error outcome to an offline client, but not cancelled or duplicate turns", async (t) => {
	const f = await archiveSessionFixture(t);
	const registrations = new WebhookRegistrationService(f.metadata);
	const notifications = new WebhookNotifications(f.sessions, registrations);
	t.after(() => notifications.dispose());
	registrations.set("offline-client", {
		url: "https://example.test/push",
		body: { session: "$session", event: "$event", workspace: "$workspace", detail: "$detail" },
	});
	const post = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 204 }));
	const start = (turnId: string, text: string) =>
		f.initialHost.dispatchServerAction(f.chat, {
			type: ActionType.ChatTurnStarted,
			turnId,
			startedAt: f.timestamp.toISOString(),
			message: { text, origin: { kind: MessageKind.User } },
		});
	const complete = (turnId: string) =>
		f.initialHost.dispatchServerAction(f.chat, { type: ActionType.ChatTurnComplete, turnId, duration: 1000 });
	const bodyAt = (index: number) => {
		const call = post.mock.calls[index];
		assert.ok(call);
		const init = call.arguments[1];
		assert.ok(init);
		return JSON.parse(String(init.body));
	};

	start("first", 'Fix "quotes"\nand the next line');
	complete("first");
	await eventually("ready webhook to start", () => post.mock.callCount() > 0);
	assert.equal(post.mock.callCount(), 1);
	assert.deepEqual(bodyAt(0), {
		session: f.session,
		event: "ready",
		workspace: basename(f.workspace),
		detail: 'Fix "quotes"\nand the next line',
	});
	complete("first");
	await f.client.ping();
	assert.equal(post.mock.callCount(), 1, "a repeated terminal action is not another outcome");

	start("cancelled", "do not notify");
	f.initialHost.dispatchServerAction(f.chat, {
		type: ActionType.ChatTurnCancelled,
		turnId: "cancelled",
		duration: 1000,
	});
	await f.client.ping();
	assert.equal(post.mock.callCount(), 1);

	start("failed", "Newest user request");
	f.initialHost.dispatchServerAction(f.chat, {
		type: ActionType.ChatError,
		turnId: "failed",
		duration: 1000,
		part: { kind: ResponsePartKind.Error, error: { errorType: "test", message: "failed" } },
	});
	await eventually("error webhook to start", () => post.mock.callCount() > 1);
	assert.equal(post.mock.callCount(), 2);
	assert.deepEqual(bodyAt(1), {
		session: f.session,
		event: "error",
		workspace: basename(f.workspace),
		detail: "Newest user request",
	});

	registrations.set("offline-client", null);
	start("after-clear", "not delivered");
	complete("after-clear");
	await f.client.ping();
	assert.equal(post.mock.callCount(), 2);
});

it("limits workspace and detail lengths without splitting a surrogate pair", async (t) => {
	const workspacePrefix = "w".repeat(39);
	const f = await archiveSessionFixture(t, { workspaceName: `${workspacePrefix}😄z` });
	const registrations = new WebhookRegistrationService(f.metadata);
	const notifications = new WebhookNotifications(f.sessions, registrations);
	t.after(() => notifications.dispose());
	registrations.set("screen", {
		url: "https://example.test/push",
		body: { workspace: "$workspace", detail: "$detail" },
	});
	const post = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 204 }));
	const send = (turnId: string, text: string) => {
		f.initialHost.dispatchServerAction(f.chat, {
			type: ActionType.ChatTurnStarted,
			turnId,
			startedAt: f.timestamp.toISOString(),
			message: { text, origin: { kind: MessageKind.User } },
		});
		f.initialHost.dispatchServerAction(f.chat, { type: ActionType.ChatTurnComplete, turnId, duration: 1000 });
	};
	const detailAt = (index: number): string => {
		const init = post.mock.calls[index]?.arguments[1];
		assert.ok(init);
		const body = JSON.parse(String(init.body)) as { workspace: string; detail: string };
		assert.equal(body.workspace, `${workspacePrefix}…`);
		return body.detail;
	};

	const exact = "x".repeat(80);
	send("exact", exact);
	await eventually("exact-length detail to start", () => post.mock.callCount() > 0);
	assert.equal(detailAt(0), exact);

	const beforeEmoji = "x".repeat(78);
	const emoji = "👩🏽‍💻";
	send("long", `${beforeEmoji}${emoji}yz`);
	await eventually("truncated detail to start", () => post.mock.callCount() > 1);
	assert.equal(detailAt(1), `${beforeEmoji}…`);
});

it("puts the turn's message in the detail whatever its origin", async (t) => {
	const f = await archiveSessionFixture(t);
	const registrations = new WebhookRegistrationService(f.metadata);
	const notifications = new WebhookNotifications(f.sessions, registrations);
	t.after(() => notifications.dispose());
	registrations.set("offline-client", { url: "https://example.test/push", body: { detail: "$detail" } });
	const post = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 204 }));
	f.initialHost.dispatchServerAction(f.chat, {
		type: ActionType.ChatTurnStarted,
		turnId: "delegated",
		startedAt: f.timestamp.toISOString(),
		message: { text: "Review the change", origin: { kind: MessageKind.Agent } },
	});
	f.initialHost.dispatchServerAction(f.chat, {
		type: ActionType.ChatTurnComplete,
		turnId: "delegated",
		duration: 1000,
	});
	await eventually("the webhook to start", () => post.mock.callCount() > 0);
	assert.deepEqual(JSON.parse(String(post.mock.calls[0]?.arguments[1]?.body)), { detail: "Review the change" });
});

it("loads and fans out persisted registrations without their clients reconnecting", async (t) => {
	const f = await archiveSessionFixture(t);
	for (const [id, url] of [
		["first-client", "https://example.test/first"],
		["second-client", "https://example.test/second"],
	] as const) {
		f.metadata.clients.set(id, "webhook", {
			registration: { url, body: { event: "$event" } },
			setAt: Date.now(),
		});
	}
	const registrations = new WebhookRegistrationService(f.metadata);
	const notifications = new WebhookNotifications(f.sessions, registrations);
	t.after(() => notifications.dispose());
	const post = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 204 }));
	f.initialHost.dispatchServerAction(f.chat, {
		type: ActionType.ChatTurnStarted,
		turnId: "persisted",
		startedAt: f.timestamp.toISOString(),
		message: { text: "hello", origin: { kind: MessageKind.User } },
	});
	f.initialHost.dispatchServerAction(f.chat, {
		type: ActionType.ChatTurnComplete,
		turnId: "persisted",
		duration: 1000,
	});
	await eventually("both persisted webhooks to start", () => post.mock.callCount() >= 2);
	assert.deepEqual(post.mock.calls.map((call) => call.arguments[0]).sort(), [
		"https://example.test/first",
		"https://example.test/second",
	]);
});

it("stops posting at lease expiry and resumes after another set", async (t) => {
	const f = await archiveSessionFixture(t);
	const registrations = new WebhookRegistrationService(f.metadata);
	const notifications = new WebhookNotifications(f.sessions, registrations);
	t.after(() => notifications.dispose());
	const webhook = { url: "https://example.test/push", body: { event: "$event" } };
	let now = Date.now();
	const clock = t.mock.method(Date, "now", () => now);
	const post = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 204 }));
	const finish = (turnId: string) => {
		f.initialHost.dispatchServerAction(f.chat, {
			type: ActionType.ChatTurnStarted,
			turnId,
			startedAt: new Date().toISOString(),
			message: { text: "hello", origin: { kind: MessageKind.User } },
		});
		f.initialHost.dispatchServerAction(f.chat, { type: ActionType.ChatTurnComplete, turnId, duration: 1000 });
	};
	try {
		registrations.set("offline-client", webhook);
		now += 24 * 60 * 60 * 1000;
		finish("expired");
		await f.client.ping();
		assert.equal(post.mock.callCount(), 0);
		registrations.set("offline-client", webhook);
		finish("renewed");
		await eventually("renewed webhook to start", () => post.mock.callCount() > 0);
		assert.equal(post.mock.callCount(), 1);
	} finally {
		clock.mock.restore();
	}
});

it("does not wait for a webhook or let delivery failure undo a completed turn", async (t) => {
	const f = await archiveSessionFixture(t);
	const registrations = new WebhookRegistrationService(f.metadata);
	registrations.set("offline-client", { url: "https://example.test/push", body: { event: "$event" } });
	const logs: string[] = [];
	const notifications = new WebhookNotifications(f.sessions, registrations, (message) => logs.push(message));
	t.after(() => notifications.dispose());
	const pending = Promise.withResolvers<Response>();
	const post = t.mock.method(globalThis, "fetch", () => pending.promise);
	try {
		f.initialHost.dispatchServerAction(f.chat, {
			type: ActionType.ChatTurnStarted,
			turnId: "slow-webhook",
			startedAt: f.timestamp.toISOString(),
			message: { text: "hello", origin: { kind: MessageKind.User } },
		});
		f.initialHost.dispatchServerAction(f.chat, {
			type: ActionType.ChatTurnComplete,
			turnId: "slow-webhook",
			duration: 1000,
		});
		assert.equal((f.initialHost.store.get(f.chat) as ChatState).activeTurn, undefined);
		await eventually("slow webhook to start", () => post.mock.callCount() > 0);
		assert.equal(post.mock.callCount(), 1);
		pending.reject(new Error("delivery unavailable"));
		await eventually("webhook failure to be logged", () => logs.length === 1);
		assert.match(logs[0] ?? "", /Webhook request failed/u);
		assert.equal((f.initialHost.store.get(f.chat) as ChatState).turns.at(-1)?.state, TurnState.Complete);
		assert.equal(post.mock.callCount(), 1);
	} finally {
		pending.resolve(new Response(null, { status: 204 }));
	}
});

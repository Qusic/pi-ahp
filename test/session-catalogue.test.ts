/**
 * The session catalogue: ordering, pagination, and title derivation.
 *
 * Runs against a synthetic sessions directory so the tests never depend on
 * whatever the developer happens to have in `~/.pi/agent/sessions`.
 */

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import {
	type ListSessionsResult,
	SessionStatus,
	type SessionSummary,
	SUPPORTED_PROTOCOL_VERSIONS,
} from "@microsoft/agent-host-protocol";
import { chatUri, sessionUri } from "../src/core/channels.ts";
import { pathToFileUri } from "../src/core/uri.ts";
import { MetadataStore } from "../src/pi/metadata-store.ts";
import { PiSessionCatalogue } from "../src/pi/session-catalogue.ts";
import { type Harness, nextClientId, startHarness } from "./harness.ts";
import { must } from "./support/assertions.ts";
import { assertValid } from "./support/schema.ts";
import { fixtureSessionDirectory } from "./support/session-files.ts";

interface FakeSessionOptions {
	readonly cwd: string;
	readonly firstUserMessage?: string;
	readonly name?: string;
	/** Seconds since the epoch; controls catalogue ordering. */
	readonly mtimeSeconds: number;
}

/**
 * Writes a minimal but genuine pi session file: a `session` header followed by
 * entries linked through `id`/`parentId`.
 */
function writeFakeSession(root: string, id: string, options: FakeSessionOptions): string {
	const directory = fixtureSessionDirectory(root, options.cwd);

	const timestamp = new Date(options.mtimeSeconds * 1000).toISOString();
	const lines: string[] = [
		JSON.stringify({
			type: "session",
			id,
			parentId: null,
			timestamp,
			version: 3,
			cwd: options.cwd,
		}),
	];

	let parentId: string | null = null;
	const push = (entry: Record<string, unknown>): void => {
		const entryId = randomUUID();
		lines.push(JSON.stringify({ ...entry, id: entryId, parentId, timestamp }));
		parentId = entryId;
	};

	if (options.firstUserMessage) {
		push({ type: "message", message: { role: "user", content: options.firstUserMessage, timestamp: 0 } });
	}
	if (options.name) {
		push({ type: "session_info", name: options.name });
	}

	const path = join(directory, `${options.mtimeSeconds}_${id}.jsonl`);
	writeFileSync(path, `${lines.join("\n")}\n`);
	utimesSync(path, options.mtimeSeconds, options.mtimeSeconds);
	return path;
}

describe("session catalogue", () => {
	let root: string;
	let metadata: MetadataStore;
	let catalogue: PiSessionCatalogue;
	const ids: string[] = [];

	before(() => {
		root = mkdtempSync(join(tmpdir(), "pi-ahp-catalogue-"));
		metadata = new MetadataStore(join(root, "ahp"));
		// Interleave two working directories so the walk covers >1 session dir.
		for (let i = 0; i < 5; i++) {
			const id = randomUUID();
			ids.push(id);
			writeFakeSession(root, id, {
				cwd: i % 2 === 0 ? "/tmp/project a" : "/tmp/project-b",
				firstUserMessage: `Message number ${i}`,
				mtimeSeconds: 1_700_000_000 + i,
			});
		}
		catalogue = new PiSessionCatalogue(root, metadata);
	});

	after(() => {
		rmSync(root, { recursive: true, force: true });
	});

	it("returns most-recently-modified first, across working directories", async () => {
		const result = await catalogue.list(undefined, undefined);

		assert.equal(result.items.length, 5);
		assert.deepEqual(
			result.items.map((item) => item.resource),
			[...ids].reverse().map(sessionUri),
		);
		assert.deepEqual(result.items[0]?.workingDirectories, [pathToFileUri("/tmp/project a")]);
	});

	it("paginates with an opaque cursor and stops at the end", async () => {
		const first: ListSessionsResult = await catalogue.list(2, undefined);
		assert.equal(first.items.length, 2);
		assert.ok(first.nextCursor);

		const second = await catalogue.list(2, first.nextCursor);
		assert.equal(second.items.length, 2);
		assert.ok(second.nextCursor);

		const third = await catalogue.list(2, second.nextCursor);
		assert.equal(third.items.length, 1);
		// A missing nextCursor is what signals the end of the catalogue.
		assert.equal(third.nextCursor, undefined);

		const seen = [...first.items, ...second.items, ...third.items].map((item) => item.resource);
		assert.equal(new Set(seen).size, 5, "pages must not overlap");
	});

	it("rejects a malformed cursor with InvalidParams", async () => {
		await assert.rejects(
			() => catalogue.list(2, "not-a-cursor"),
			(error: { code?: number }) => error.code === -32602,
		);
	});

	it("titles a session by its name, falling back to the first user message", async () => {
		const named = randomUUID();
		writeFakeSession(root, named, {
			cwd: "/tmp/project-c",
			firstUserMessage: "This should lose to the explicit name",
			name: "Nightly refactor",
			mtimeSeconds: 1_700_001_000,
		});

		const result = await catalogue.list(1, undefined);
		// Same rule pi's own /resume picker uses: `name ?? firstMessage`.
		const namedSummary = must(result.items[0]);
		assert.equal(namedSummary.title, "Nightly refactor");
		assert.equal(namedSummary.defaultChat, chatUri(named));
		assert.deepEqual(namedSummary.chats, [{ resource: chatUri(named), title: "Nightly refactor" }]);

		const unnamed = must((await catalogue.list(2, undefined)).items[1]);
		assert.equal(unnamed.title, "Message number 4");
		assert.equal(unnamed.defaultChat, chatUri(must(ids[4])));
		assert.deepEqual(unnamed.chats, [{ resource: unnamed.defaultChat, title: unnamed.title }]);
	});

	it("skips files that are not readable pi sessions", async () => {
		const before = await catalogue.list(undefined, undefined);
		const directory = join(root, "--tmp-project-broken--");
		mkdirSync(directory, { recursive: true });
		writeFileSync(join(directory, "1700002000_broken.jsonl"), "not json at all\n");

		// One corrupt file must neither appear nor take down the catalogue.
		assert.deepEqual(await catalogue.list(undefined, undefined), before);
	});

	it("returns an empty catalogue when nothing exists yet", async () => {
		const empty = new PiSessionCatalogue(join(root, "does-not-exist"), metadata);
		assert.deepEqual(await empty.list(undefined, undefined), { items: [] });
	});

	it("reports the Git project of a session's working directory", async () => {
		const isolatedRoot = mkdtempSync(join(tmpdir(), "pi-ahp-catalogue-project-"));
		try {
			const repository = join(isolatedRoot, "repo");
			mkdirSync(join(repository, ".git"), { recursive: true });
			writeFakeSession(isolatedRoot, randomUUID(), { cwd: repository, mtimeSeconds: 1_700_004_000 });
			const isolated = new PiSessionCatalogue(isolatedRoot, new MetadataStore(join(isolatedRoot, "ahp")));

			const { items } = await isolated.list(undefined, undefined);

			assert.deepEqual(items[0]?.project, { uri: pathToFileUri(repository), displayName: "repo" });
		} finally {
			rmSync(isolatedRoot, { recursive: true, force: true });
		}
	});

	it("does not return a cached path after its session file is removed", async () => {
		const isolatedRoot = mkdtempSync(join(tmpdir(), "pi-ahp-catalogue-cache-"));
		try {
			const id = randomUUID();
			const file = writeFakeSession(isolatedRoot, id, {
				cwd: "/tmp/cached",
				firstUserMessage: "cache me",
				mtimeSeconds: 1_700_003_000,
			});
			const isolated = new PiSessionCatalogue(isolatedRoot, new MetadataStore(join(isolatedRoot, "ahp")));
			await isolated.list(undefined, undefined);
			assert.equal(await isolated.findSessionFile(id), file);

			rmSync(file);

			assert.equal(await isolated.findSessionFile(id), undefined);
		} finally {
			rmSync(isolatedRoot, { recursive: true, force: true });
		}
	});
});

it("projects archive only for the requested page without changing ordering or timestamps", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "pi-ahp-catalogue-archive-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const metadata = new MetadataStore(join(root, "ahp"));
	const catalogue = new PiSessionCatalogue(root, metadata);
	writeFakeSession(root, "newer", { cwd: "/tmp/archive", firstUserMessage: "newer", mtimeSeconds: 200 });
	writeFakeSession(root, "older", { cwd: "/tmp/archive", firstUserMessage: "older", mtimeSeconds: 100 });
	const before = await catalogue.list(1, undefined);
	const first = must(before.items[0]);
	metadata.sessions.set("newer", "archive", true);
	const reads = t.mock.method(metadata.sessions, "get");

	const page = await catalogue.list(1, undefined);
	assert.deepEqual(page, {
		items: [{ ...first, status: first.status | SessionStatus.IsArchived }],
		nextCursor: before.nextCursor,
	});
	assert.deepEqual(
		reads.mock.calls.map((call) => call.arguments),
		[
			["newer", "read"],
			["newer", "archive"],
		],
	);

	const next = await catalogue.list(1, must(page.nextCursor));
	assert.equal(next.items.length, 1);
	assert.equal(next.items[0]?.resource, sessionUri("older"));
	assert.equal(next.items[0]?.status, SessionStatus.Idle);
	assert.equal(next.items[0]?.modifiedAt, new Date(100_000).toISOString());
	assert.equal(next.nextCursor, undefined);
	assert.deepEqual(
		reads.mock.calls.map((call) => call.arguments),
		[
			["newer", "read"],
			["newer", "archive"],
			["older", "read"],
			["older", "archive"],
		],
	);
});

describe("live session catalogue overlays", () => {
	it("reads live status after disk discovery rather than freezing request-start state", async (t) => {
		const root = mkdtempSync(join(tmpdir(), "pi-ahp-summary-race-"));
		t.after(() => rmSync(root, { recursive: true, force: true }));
		let current: SessionSummary = {
			resource: sessionUri(randomUUID()),
			provider: "pi",
			title: "Live",
			status: SessionStatus.InProgress,
			createdAt: new Date(0).toISOString(),
			modifiedAt: new Date(1000).toISOString(),
		};
		let reads = 0;
		const pending = new PiSessionCatalogue(root, new MetadataStore(join(root, "ahp"))).list(1, undefined, () => {
			reads++;
			return [{ summary: current }];
		});
		assert.equal(reads, 0, "live state must not be captured before the scan");
		current = { ...current, status: SessionStatus.Idle, modifiedAt: new Date(2000).toISOString() };
		assert.deepEqual(await pending, { items: [current] });
		assert.equal(reads, 1);
	});

	it("keeps a live entry stable as its file appears, without caching a nonexistent file", async (t) => {
		const root = mkdtempSync(join(tmpdir(), "pi-ahp-summary-materialize-"));
		t.after(() => rmSync(root, { recursive: true, force: true }));
		const id = randomUUID();
		const options = { cwd: "/tmp/live", firstUserMessage: "disk", mtimeSeconds: 100 };
		const file = writeFakeSession(root, id, options);
		rmSync(file);
		const live: SessionSummary = {
			resource: sessionUri(id),
			provider: "pi",
			title: "Live",
			status: SessionStatus.InProgress | SessionStatus.IsArchived,
			createdAt: new Date(0).toISOString(),
			modifiedAt: new Date(200000).toISOString(),
		};
		const metadata = new MetadataStore(join(root, "ahp"));
		const reads = t.mock.method(metadata.sessions, "get");
		const catalogue = new PiSessionCatalogue(root, metadata);
		const source = () => [{ file, summary: live }];
		assert.deepEqual(await catalogue.list(1, undefined, source), { items: [live] });
		assert.equal(catalogue.fileFor(live.resource), undefined);
		writeFakeSession(root, id, options);
		assert.deepEqual(await catalogue.list(1, undefined, source), { items: [live] });
		assert.equal(catalogue.fileFor(live.resource), file);
		assert.equal(reads.mock.callCount(), 0, "live state must not be replaced by disk metadata");
	});

	it("orders and paginates live summaries without duplicating their files", async () => {
		const root = mkdtempSync(join(tmpdir(), "pi-ahp-live-catalogue-"));
		try {
			const replacedId = randomUUID();
			const olderId = randomUUID();
			const liveOnlyId = randomUUID();
			const replacedFile = writeFakeSession(root, replacedId, {
				cwd: "/tmp/replaced",
				firstUserMessage: "stale disk title",
				mtimeSeconds: 100,
			});
			writeFakeSession(root, olderId, {
				cwd: "/tmp/older",
				firstUserMessage: "older",
				mtimeSeconds: 200,
			});
			const summary = (id: string, title: string, modifiedSeconds: number): SessionSummary => ({
				resource: sessionUri(id),
				provider: "pi",
				title,
				status: SessionStatus.InProgress,
				createdAt: new Date(0).toISOString(),
				modifiedAt: new Date(modifiedSeconds * 1000).toISOString(),
			});
			const live = [
				{ file: replacedFile, summary: summary(replacedId, "live replacement", 400) },
				{ summary: summary(liveOnlyId, "not on disk", 300) },
			];
			const catalogue = new PiSessionCatalogue(root, new MetadataStore(join(root, "ahp")));

			const first = await catalogue.list(2, undefined, () => live);
			assert.equal(first.items.length, 2);
			assert.ok(first.nextCursor);
			const second = await catalogue.list(2, first.nextCursor, () => live);
			const items = [...first.items, ...second.items];

			assert.deepEqual(
				items.map((item) => item.resource),
				[sessionUri(replacedId), sessionUri(liveOnlyId), sessionUri(olderId)],
			);
			assert.equal(items[0]?.title, "live replacement");
			assert.equal(items[0]?.status, SessionStatus.InProgress);
			assert.equal(new Set(items.map((item) => item.resource)).size, 3);
			assert.equal(second.nextCursor, undefined);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("listSessions over the wire", () => {
	let harness: Harness;
	let root: string;

	before(async () => {
		root = mkdtempSync(join(tmpdir(), "pi-ahp-catalogue-wire-"));
		writeFakeSession(root, randomUUID(), {
			cwd: "/tmp/wire",
			firstUserMessage: "Explain this repository",
			mtimeSeconds: 1_700_100_000,
		});
		harness = await startHarness({ sessions: true, sessionRoot: root });
	});

	after(async () => {
		await harness.dispose();
		rmSync(root, { recursive: true, force: true });
	});

	it("serves a schema-conforming page", async () => {
		const client = await harness.connect();
		await client.initialize({ clientId: nextClientId(), protocolVersions: SUPPORTED_PROTOCOL_VERSIONS });

		const result = await client.request("listSessions", { channel: "ahp-root://" });

		assert.equal(result.items.length, 1);
		assert.equal(result.items[0]?.title, "Explain this repository");
		assertValid("commands", "ListSessionsResult", result);
	});
});

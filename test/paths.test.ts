/** Where a path sits within a directory, by the host's own path rules. */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { relativePathWithin } from "../src/core/paths.ts";

describe("relative paths within a directory on POSIX", () => {
	it("gives the normalized path, empty for the directory itself", (t) => {
		t.mock.property(process, "platform", "linux");
		assert.equal(relativePathWithin("/ws", "/ws/src/a.ts"), "src/a.ts");
		assert.equal(relativePathWithin("/ws", "/ws/src/../a.ts"), "a.ts");
		assert.equal(relativePathWithin("/ws", "/ws/..cache/a.ts"), "..cache/a.ts");
		assert.equal(relativePathWithin("/ws", "/ws"), "");
	});

	it("rejects parents, siblings and prefix lookalikes", (t) => {
		t.mock.property(process, "platform", "linux");
		for (const path of ["/", "/elsewhere/a.ts", "/ws-other/a.ts", "/ws/../a.ts"]) {
			assert.equal(relativePathWithin("/ws", path), undefined, path);
		}
	});

	it("takes a relative path from the directory, not the host's own", (t) => {
		t.mock.property(process, "platform", "linux");
		t.mock.method(process, "cwd", () => "/ws/packages/app");
		assert.equal(relativePathWithin("/ws", "src/a.ts"), "src/a.ts");
		assert.equal(relativePathWithin("/ws", "../a.ts"), undefined);
	});
});

describe("relative paths within a directory on Windows", () => {
	it("compares case-insensitively, with either separator", (t) => {
		t.mock.property(process, "platform", "win32");
		assert.equal(relativePathWithin("c:\\Users\\me\\ws", "C:\\Users\\me\\ws\\src\\a.ts"), "src\\a.ts");
		assert.equal(relativePathWithin("c:\\Users\\me\\ws", "C:/USERS/me/ws/src/a.ts"), "src\\a.ts");
	});

	it("rejects other directories and drives", (t) => {
		t.mock.property(process, "platform", "win32");
		for (const path of ["C:\\Users\\me\\other\\a.ts", "D:\\Users\\me\\ws\\a.ts"]) {
			assert.equal(relativePathWithin("c:\\Users\\me\\ws", path), undefined, path);
		}
	});
});

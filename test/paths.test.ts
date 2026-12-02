/** Paths by the host's own rules. */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { relativePathWithin, toPosixPath } from "../src/core/paths.ts";

describe("paths on POSIX", () => {
	it("gives the normalized path within a directory, empty for the directory itself", (t) => {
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

	it('leaves a backslash in a file name alone when writing with "/"', (t) => {
		t.mock.property(process, "platform", "linux");
		assert.equal(toPosixPath("src/a\\b.ts"), "src/a\\b.ts");
	});
});

describe("paths on Windows", () => {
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

	it('writes a path with "/" in place of backslashes', (t) => {
		t.mock.property(process, "platform", "win32");
		assert.equal(toPosixPath("src\\a.ts"), "src/a.ts");
	});
});

/** A session's project is the repository Git itself reports. */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { pathToFileUri } from "../src/core/uri.ts";
import { sessionLocation } from "../src/pi/session-location.ts";

const IDENTITY = ["-c", "user.name=pi-ahp test", "-c", "user.email=test@example.com"];

function git(cwd: string, ...args: string[]): void {
	execFileSync("git", [...IDENTITY, "-c", "protocol.file.allow=always", ...args], { cwd, stdio: "ignore" });
}

describe("sessionLocation", () => {
	let root: string;

	before(() => {
		// Git records worktree links by real path, as the expected roots must be.
		root = realpathSync(mkdtempSync(join(tmpdir(), "pi-ahp-location-")));
		for (const repository of ["main repo", "library"]) {
			mkdirSync(join(root, repository));
			git(join(root, repository), "init", "-q");
			git(join(root, repository), "commit", "-q", "--allow-empty", "-m", "base");
		}
		git(join(root, "main repo"), "worktree", "add", "-q", join(root, "worktrees", "task"));
		// Git writes a relative `gitdir:` only when asked; the default is absolute.
		git(join(root, "main repo"), "worktree", "add", "-q", "--relative-paths", join(root, "worktrees", "relative"));
		git(join(root, "main repo"), "submodule", "add", "-q", join(root, "library"), "vendor/library");
		git(root, "clone", "-q", "--bare", join(root, "library"), "bare.git");
		git(join(root, "bare.git"), "worktree", "add", "-q", join(root, "worktrees", "bare-task"));
		mkdirSync(join(root, "main repo", "src", "deep"), { recursive: true });
		mkdirSync(join(root, "plain"));
		symlinkSync(join(root, "main repo"), join(root, "plain", "link"));
	});

	after(() => {
		rmSync(root, { recursive: true, force: true });
	});

	// The working directory, and the project's root and name, with paths under `root`.
	const cases: [string, string, [string, string]?][] = [
		["repository top level", "main repo", ["main repo", "main repo"]],
		["repository subdirectory", "main repo/src/deep", ["main repo", "main repo"]],
		["linked worktree", "worktrees/task", ["main repo", "main repo"]],
		["linked worktree with relative paths", "worktrees/relative", ["main repo", "main repo"]],
		["submodule", "main repo/vendor/library", ["main repo/vendor/library", "library"]],
		["worktree of a bare repository", "worktrees/bare-task", ["bare.git", "bare.git"]],
		["symbolic link into a repository", "plain/link/src", ["plain/link", "link"]],
		["outside any repository", "plain"],
	];
	for (const [name, directory, project] of cases) {
		it(name, () => {
			const workingDirectory = join(root, directory);
			assert.deepEqual(
				sessionLocation(workingDirectory),
				{
					workingDirectories: [pathToFileUri(workingDirectory)],
					...(project && { project: { uri: pathToFileUri(join(root, project[0])), displayName: project[1] } }),
				},
				name,
			);
		});
	}
});

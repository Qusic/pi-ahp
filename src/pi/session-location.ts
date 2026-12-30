/** Where live, catalogued, and hydrated sessions work. */

import { readFileSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import type { ProjectInfo } from "@microsoft/agent-host-protocol";
import type { SessionLocation } from "../channels/session.ts";
import { pathToFileUri } from "../core/uri.ts";

/**
 * A session's one working directory and, inside a Git repository, its
 * project. Clients take a project to be a repository, so this reports it the
 * way VS Code's own agent host does and nothing elsewhere.
 */
export function sessionLocation(workingDirectory: string): SessionLocation {
	const project = gitProjectOf(workingDirectory);
	return { workingDirectories: [pathToFileUri(workingDirectory)], ...(project ? { project } : {}) };
}

/**
 * The repository containing `directory`, with a linked worktree counted as
 * its main worktree. It reads `.git` entries rather than running git because
 * the catalogue builds summaries synchronously.
 */
function gitProjectOf(directory: string): ProjectInfo | undefined {
	// Walks the path as given, without resolving symbolic links, so the project
	// stays a prefix of the working directory; VS Code shows a working directory
	// outside its project as a worktree.
	for (let current = resolve(directory); ; current = dirname(current)) {
		const root = repositoryRootAt(current);
		if (root) {
			return { uri: pathToFileUri(root), displayName: basename(root) };
		}
		if (dirname(current) === current) {
			return undefined;
		}
	}
}

function repositoryRootAt(directory: string): string | undefined {
	const dotGit = join(directory, ".git");
	const stats = orUndefined(() => statSync(dotGit));
	if (stats?.isDirectory()) {
		return directory;
	}
	if (!stats?.isFile()) {
		return undefined;
	}
	// A linked worktree's `.git` file names `<main>/.git/worktrees/<name>`,
	// whose `commondir` leads back to `<main>/.git`, or to the repository
	// itself when it is bare. A submodule's names no `commondir`.
	const gitDirectory = orUndefined(() => readFileSync(dotGit, "utf8"))?.match(/^gitdir: (.+)$/mu)?.[1];
	if (!gitDirectory) {
		return directory;
	}
	const absoluteGitDirectory = resolve(directory, gitDirectory);
	const commonDirectory = orUndefined(() => readFileSync(join(absoluteGitDirectory, "commondir"), "utf8"))?.trim();
	if (!commonDirectory) {
		return directory;
	}
	const common = resolve(absoluteGitDirectory, commonDirectory);
	return basename(common) === ".git" ? dirname(common) : common;
}

/** A folder the host cannot read has no project to report, and must not fail the session list. */
function orUndefined<T>(read: () => T): T | undefined {
	try {
		return read();
	} catch {
		return undefined;
	}
}

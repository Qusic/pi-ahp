/** Paths by the host's own rules. */

import { type PlatformPath, posix, win32 } from "node:path";

/**
 * The host's path rules. On Windows, paths compare case-insensitively and take
 * either separator. They are looked up per call, not imported, so tests can
 * apply Windows rules on any platform.
 */
function hostPaths(): PlatformPath {
	return process.platform === "win32" ? win32 : posix;
}

/**
 * `path` relative to `directory` when it is within it: "" for the directory
 * itself and undefined outside it. A relative `path` is taken from `directory`.
 */
export function relativePathWithin(directory: string, path: string): string | undefined {
	const paths = hostPaths();
	const relative = paths.relative(directory, paths.resolve(directory, path));
	const outside = relative === ".." || relative.startsWith(`..${paths.sep}`) || paths.isAbsolute(relative);
	return outside ? undefined : relative;
}

/** Whether `path` is `directory` itself or within it. */
export function isWithin(directory: string, path: string): boolean {
	return relativePathWithin(directory, path) !== undefined;
}

/** A relative path with "/" between its segments, whatever the host's separator. */
export function toPosixPath(relativePath: string): string {
	return relativePath.split(hostPaths().sep).join("/");
}

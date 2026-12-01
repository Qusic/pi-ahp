/** Whether and where a path sits within a directory, by the host's own path rules. */

import { posix, win32 } from "node:path";

/**
 * `path` relative to `directory` when it is within it: "" for the directory
 * itself and undefined outside it. A relative `path` is taken from `directory`.
 *
 * On Windows, paths compare case-insensitively and take either separator. The
 * rules are looked up per call, not imported, so tests can apply Windows rules
 * on any platform.
 */
export function relativePathWithin(directory: string, path: string): string | undefined {
	const paths = process.platform === "win32" ? win32 : posix;
	const relative = paths.relative(directory, paths.resolve(directory, path));
	const outside = relative === ".." || relative.startsWith(`..${paths.sep}`) || paths.isAbsolute(relative);
	return outside ? undefined : relative;
}

/** Whether `path` is `directory` itself or within it. */
export function isWithin(directory: string, path: string): boolean {
	return relativePathWithin(directory, path) !== undefined;
}

/**
 * URI helpers shared across channels and backends. Filesystem conversion uses
 * `node:url` consistently so platform and remote-authority semantics cannot
 * diverge between commands.
 */

import { fileURLToPath, pathToFileURL } from "node:url";
import { ProtocolError } from "../protocol/errors.ts";

/**
 * Converts a `file:` URI to a filesystem path.
 *
 * A value that is not a `file:` URI is returned unchanged: clients occasionally
 * send a bare path where the protocol asks for a URI, and treating that as a
 * path is friendlier than failing.
 *
 * @throws {TypeError} when the URI is malformed or names a remote host.
 */
export function fileUriToPath(uri: string): string {
	return uri.startsWith("file://") ? fileURLToPath(uri) : uri;
}

/**
 * Converts a resource's `file:` URI to a filesystem path.
 *
 * Unlike `fileUriToPath`, anything but a well-formed `file:` URI is invalid
 * params. Any path is allowed: a client that can reach this host can already
 * have pi run shell commands, so limiting resources to some directories would
 * not stop it from reaching anything.
 */
export function resourceUriToPath(uri: unknown): string {
	if (typeof uri !== "string" || !uri.startsWith("file://")) {
		throw ProtocolError.invalidParams(`Only file: URIs are supported, got: ${uri}`);
	}
	try {
		return fileURLToPath(uri);
	} catch {
		throw ProtocolError.invalidParams(`Malformed file URI: ${uri}`);
	}
}

/** Converts a filesystem path to a `file:` URI. */
export function pathToFileUri(path: string): string {
	return pathToFileURL(path).toString();
}

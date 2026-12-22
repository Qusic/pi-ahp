import assert from "node:assert/strict";
import { it } from "node:test";
import { toolTerminalUri } from "../src/core/channels.ts";

it("names a tool call's terminal with characters no URI library rewrites, apart from every other call's", () => {
	const session = "26575d9f-6da2-465c-8b3c-4d973cb5e133";
	const ids = ["call-1", "call_a|fc_b", "fc_x/Q6+L=", "call!(1)*'", "调用", "call-1/1"];
	const uris = ids.map((id) => toolTerminalUri(session, id));
	for (const [i, uri] of uris.entries()) {
		assert.match(uri, new RegExp(`^ahp-terminal:/${session}/[A-Za-z0-9_-]+$`), ids[i]);
	}
	assert.equal(new Set(uris).size, ids.length);
});

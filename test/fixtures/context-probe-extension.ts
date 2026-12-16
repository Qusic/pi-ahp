// Loaded into a `pi --mode rpc` child: records the pi-ahp variables it was given.

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (_pi: ExtensionAPI): void {
	const out = process.env.PI_AHP_TEST_OUT;
	if (!out) return;
	const seen: Record<string, string> = {};
	for (const [name, value] of Object.entries(process.env)) {
		if (value === undefined) continue;
		if (name === "PI_AHP_SESSION_ID" || name.startsWith("PI_AHP_CTX_")) seen[name] = value;
	}
	writeFileSync(join(out, "env.json"), JSON.stringify(seen));
}

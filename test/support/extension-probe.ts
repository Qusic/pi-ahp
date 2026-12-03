/** An extension that records the session events pi gives it. */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** Installs the probe in `agentDir`; the result reads what it has recorded, as `<event>:<reason>`. */
export function installSessionEventProbe(agentDir: string): () => string[] {
	const log = join(agentDir, "session-events.log");
	mkdirSync(join(agentDir, "extensions"), { recursive: true });
	writeFileSync(
		join(agentDir, "extensions", "probe.js"),
		`import { appendFileSync } from "node:fs";
export default function (pi) {
	for (const type of ["session_start", "session_shutdown"]) {
		pi.on(type, (event) => appendFileSync(${JSON.stringify(log)}, \`\${event.type}:\${event.reason}\\n\`));
	}
}
`,
	);
	return () => (existsSync(log) ? readFileSync(log, "utf8").trimEnd().split("\n") : []);
}

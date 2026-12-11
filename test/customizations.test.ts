/**
 * pi's skills and prompt templates, published as session customizations.
 *
 * @see https://microsoft.github.io/agent-host-protocol/guide/customizations
 */

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import {
	type Customization,
	CustomizationLoadStatus,
	CustomizationType,
	SessionLifecycle,
	type SessionState,
} from "@microsoft/agent-host-protocol";
import { installRootChannel } from "../src/channels/root.ts";
import { sessionUri } from "../src/core/channels.ts";
import { AhpHost } from "../src/core/host.ts";
import { pathToFileUri } from "../src/core/uri.ts";
import { piCustomizations } from "../src/pi/customizations.ts";
import { InProcessPiBackend } from "../src/pi/in-process-backend.ts";
import { MetadataStore } from "../src/pi/metadata-store.ts";
import { SessionRegistry } from "../src/pi/session-registry.ts";
import { eventually } from "./support/async.ts";
import { usePiEnvironment } from "./support/replay.ts";
import { assertValid } from "./support/schema.ts";
import { inMemorySessionManagerFactory } from "./support/session-storage.ts";
import { stubBackend } from "./support/stub-backend.ts";

it("groups skills and prompt templates under the directory each was loaded from", () => {
	const customizations = piCustomizations(
		[
			{
				name: "review",
				description: "Review a change",
				filePath: "/agent/skills/review/SKILL.md",
				disableModelInvocation: true,
			},
			{ name: "notes", description: "Take notes", filePath: "/agent/skills/notes.md", disableModelInvocation: false },
			{
				name: "deploy",
				description: "Deploy the project",
				filePath: "/work/.pi/skills/deploy/SKILL.md",
				disableModelInvocation: false,
			},
		],
		[{ name: "fix", description: "Fix an issue", filePath: "/agent/prompts/fix.md" }],
	);

	assert.deepEqual(customizations, [
		{
			type: CustomizationType.Directory,
			id: "directory:skill:file:///agent/skills",
			uri: "file:///agent/skills",
			name: "skills",
			enabled: true,
			contents: CustomizationType.Skill,
			writable: false,
			load: { kind: CustomizationLoadStatus.Loaded },
			children: [
				{
					type: CustomizationType.Skill,
					id: "skill:file:///agent/skills/review/SKILL.md",
					uri: "file:///agent/skills/review/SKILL.md",
					name: "review",
					description: "Review a change",
					disableModelInvocation: true,
				},
				{
					type: CustomizationType.Skill,
					id: "skill:file:///agent/skills/notes.md",
					uri: "file:///agent/skills/notes.md",
					name: "notes",
					description: "Take notes",
				},
			],
		},
		{
			type: CustomizationType.Directory,
			id: "directory:skill:file:///work/.pi/skills",
			uri: "file:///work/.pi/skills",
			name: "skills",
			enabled: true,
			contents: CustomizationType.Skill,
			writable: false,
			load: { kind: CustomizationLoadStatus.Loaded },
			children: [
				{
					type: CustomizationType.Skill,
					id: "skill:file:///work/.pi/skills/deploy/SKILL.md",
					uri: "file:///work/.pi/skills/deploy/SKILL.md",
					name: "deploy",
					description: "Deploy the project",
				},
			],
		},
		{
			type: CustomizationType.Directory,
			id: "directory:prompt:file:///agent/prompts",
			uri: "file:///agent/prompts",
			name: "prompts",
			enabled: true,
			contents: CustomizationType.Prompt,
			writable: false,
			load: { kind: CustomizationLoadStatus.Loaded },
			children: [
				{
					type: CustomizationType.Prompt,
					id: "prompt:file:///agent/prompts/fix.md",
					uri: "file:///agent/prompts/fix.md",
					name: "fix",
					description: "Fix an issue",
				},
			],
		},
	]);
	assert.deepEqual(piCustomizations([], []), []);
});

it("lists what pi loaded for the session", async (t) => {
	const { agentDir, workspace } = usePiEnvironment(t);
	const skill = join(agentDir, "skills", "review", "SKILL.md");
	mkdirSync(join(agentDir, "skills", "review"), { recursive: true });
	writeFileSync(
		skill,
		"---\nname: review\ndescription: Review a change\ndisable-model-invocation: true\n---\nRead the diff.\n",
	);
	const prompt = join(agentDir, "prompts", "fix.md");
	mkdirSync(join(agentDir, "prompts"));
	writeFileSync(prompt, "---\ndescription: Fix an issue\n---\nFix $1\n");

	const backend = await InProcessPiBackend.create({
		cwd: workspace,
		sessionManager: SessionManager.inMemory(workspace),
	});
	let customizations: Customization[];
	try {
		customizations = backend.customizations();
	} finally {
		await backend.dispose();
	}

	// pi also reads skills from the developer's own home, so look only at this test's directory.
	const own = customizations.filter((entry) => entry.uri.startsWith(pathToFileUri(agentDir)));
	assert.deepEqual(
		own.map((entry) => [entry.uri, entry.children]),
		[
			[
				pathToFileUri(join(agentDir, "skills")),
				[
					{
						type: CustomizationType.Skill,
						id: `skill:${pathToFileUri(skill)}`,
						uri: pathToFileUri(skill),
						name: "review",
						description: "Review a change",
						disableModelInvocation: true,
					},
				],
			],
			[
				pathToFileUri(join(agentDir, "prompts")),
				[
					{
						type: CustomizationType.Prompt,
						id: `prompt:${pathToFileUri(prompt)}`,
						uri: pathToFileUri(prompt),
						name: "fix",
						description: "Fix an issue",
					},
				],
			],
		],
	);
});

it("publishes the backend's customizations once the session is ready", async (t) => {
	const metadataDir = mkdtempSync(join(tmpdir(), "pi-ahp-customizations-metadata-"));
	t.after(() => rmSync(metadataDir, { recursive: true, force: true }));
	const customizations = piCustomizations(
		[
			{
				name: "review",
				description: "Review a change",
				filePath: "/agent/skills/review/SKILL.md",
				disableModelInvocation: false,
			},
		],
		[{ name: "fix", description: "Fix an issue", filePath: "/agent/prompts/fix.md" }],
	);
	const host = new AhpHost();
	installRootChannel(host, []);
	const sessions = new SessionRegistry({
		host,
		metadata: new MetadataStore(metadataDir),
		createSessionManager: inMemorySessionManagerFactory,
		createBackend: () => stubBackend({ customizations: () => customizations }),
	});

	const uri = sessionUri(randomUUID());
	await sessions.create({ channel: uri });
	await eventually(
		"the session to be ready",
		() => (host.store.get(uri) as SessionState).lifecycle === SessionLifecycle.Ready,
	);

	const state = host.store.get(uri) as SessionState;
	assert.deepEqual(state.customizations, customizations);
	assertValid("state", "SessionState", state);
});

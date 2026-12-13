import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { CustomizationLoadStatus, CustomizationType } from "@microsoft/agent-host-protocol";
import { customizationsOf, type PiResources } from "../src/pi/customizations.ts";
import { InProcessPiBackend } from "../src/pi/in-process-backend.ts";
import { loadPiResources } from "../src/pi/services.ts";
import { prompt, skill } from "./support/pi-resources.ts";
import { usePiEnvironment } from "./support/replay.ts";

const packaged = {
	source: "npm:demo",
	origin: "package",
	baseDir: "/home/me/.pi/agent/npm/node_modules/demo",
} as const;

describe("pi customizations", () => {
	it("groups each package into a plugin and everything else by its directory", () => {
		const resources: PiResources = {
			skills: [
				skill("/home/me/.pi/agent/skills/review/SKILL.md"),
				skill("/home/me/.pi/agent/skills/notes.md"),
				skill("/home/me/.pi/agent/npm/node_modules/demo/skills/lint/SKILL.md", packaged),
				skill("/home/me/.pi/agent/skills/test/SKILL.md", {}, { disableModelInvocation: true }),
			],
			prompts: [
				{ ...prompt("/home/me/.pi/agent/prompts/fix.md"), argumentHint: "<issue>" },
				prompt("/home/me/.pi/agent/npm/node_modules/demo/prompts/explain.md", packaged),
			],
		};

		assert.deepEqual(customizationsOf(resources), [
			{
				type: CustomizationType.Directory,
				id: "skill:file:///home/me/.pi/agent/skills",
				uri: "file:///home/me/.pi/agent/skills",
				name: "/home/me/.pi/agent/skills",
				enabled: true,
				contents: CustomizationType.Skill,
				writable: false,
				load: { kind: CustomizationLoadStatus.Loaded },
				children: [
					{
						type: CustomizationType.Skill,
						id: "file:///home/me/.pi/agent/skills/review/SKILL.md",
						uri: "file:///home/me/.pi/agent/skills/review/SKILL.md",
						name: "review",
						description: "The review skill",
					},
					{
						type: CustomizationType.Skill,
						id: "file:///home/me/.pi/agent/skills/notes.md",
						uri: "file:///home/me/.pi/agent/skills/notes.md",
						name: "notes",
						description: "The notes skill",
					},
					{
						type: CustomizationType.Skill,
						id: "file:///home/me/.pi/agent/skills/test/SKILL.md",
						uri: "file:///home/me/.pi/agent/skills/test/SKILL.md",
						name: "test",
						description: "The test skill",
						disableModelInvocation: true,
					},
				],
			},
			{
				type: CustomizationType.Plugin,
				id: "file:///home/me/.pi/agent/npm/node_modules/demo",
				uri: "file:///home/me/.pi/agent/npm/node_modules/demo",
				name: "npm:demo",
				load: { kind: CustomizationLoadStatus.Loaded },
				children: [
					{
						type: CustomizationType.Skill,
						id: "file:///home/me/.pi/agent/npm/node_modules/demo/skills/lint/SKILL.md",
						uri: "file:///home/me/.pi/agent/npm/node_modules/demo/skills/lint/SKILL.md",
						name: "lint",
						description: "The lint skill",
					},
					{
						type: CustomizationType.Prompt,
						id: "file:///home/me/.pi/agent/npm/node_modules/demo/prompts/explain.md",
						uri: "file:///home/me/.pi/agent/npm/node_modules/demo/prompts/explain.md",
						name: "explain",
						description: "The explain prompt",
					},
				],
			},
			{
				type: CustomizationType.Directory,
				id: "prompt:file:///home/me/.pi/agent/prompts",
				uri: "file:///home/me/.pi/agent/prompts",
				name: "/home/me/.pi/agent/prompts",
				enabled: true,
				contents: CustomizationType.Prompt,
				writable: false,
				load: { kind: CustomizationLoadStatus.Loaded },
				children: [
					{
						type: CustomizationType.Prompt,
						id: "file:///home/me/.pi/agent/prompts/fix.md",
						uri: "file:///home/me/.pi/agent/prompts/fix.md",
						name: "fix",
						description: "The fix prompt",
						_meta: { argumentHint: "<issue>" },
					},
				],
			},
		]);
	});

	it("loads what pi would for an untrusted folder, without running an extension", async (t) => {
		const { agentDir, workspace } = usePiEnvironment(t);
		const marker = join(agentDir, "extension-ran");
		mkdirSync(join(agentDir, "extensions"));
		writeFileSync(
			join(agentDir, "extensions", "marker.js"),
			`import { writeFileSync } from "node:fs";\nexport default function () { writeFileSync(${JSON.stringify(marker)}, ""); }\n`,
		);
		mkdirSync(join(agentDir, "skills", "review"), { recursive: true });
		writeFileSync(join(agentDir, "skills", "review", "SKILL.md"), "---\nname: review\ndescription: Review code\n---\n");
		mkdirSync(join(agentDir, "prompts"));
		writeFileSync(join(agentDir, "prompts", "fix.md"), "Fix an issue.\n");
		mkdirSync(join(workspace, ".pi", "skills", "deploy"), { recursive: true });
		writeFileSync(
			join(workspace, ".pi", "skills", "deploy", "SKILL.md"),
			"---\nname: deploy\ndescription: Deploy\n---\n",
		);

		const resources = await loadPiResources(workspace);

		assert.deepEqual(
			resources.skills.map((loaded) => loaded.name),
			["review"],
		);
		assert.deepEqual(
			resources.prompts.map((loaded) => loaded.name),
			["fix"],
		);
		assert.equal(existsSync(marker), false);
	});

	it("adds what the agent's extensions contribute once it starts", async (t) => {
		const { agentDir, workspace } = usePiEnvironment(t);
		const skills = join(agentDir, "discovered-skills");
		const prompts = join(agentDir, "discovered-prompts");
		mkdirSync(join(skills, "added"), { recursive: true });
		writeFileSync(join(skills, "added", "SKILL.md"), "---\nname: added\ndescription: Added by an extension\n---\n");
		mkdirSync(prompts);
		writeFileSync(join(prompts, "extra.md"), "Added by an extension.\n");
		mkdirSync(join(agentDir, "extensions"));
		writeFileSync(
			join(agentDir, "extensions", "discover.js"),
			`export default function (pi) { pi.on("resources_discover", () => ({ skillPaths: [${JSON.stringify(skills)}], promptPaths: [${JSON.stringify(prompts)}] })); }\n`,
		);
		const names = (resources: PiResources) => ({
			skills: resources.skills.map((loaded) => loaded.name),
			prompts: resources.prompts.map((loaded) => loaded.name),
		});
		let backend: InProcessPiBackend | undefined;
		try {
			backend = await InProcessPiBackend.create({ cwd: workspace, sessionManager: SessionManager.inMemory(workspace) });
			assert.deepEqual(names(backend.resources()), { skills: [], prompts: [] });

			await backend.start();

			assert.deepEqual(names(backend.resources()), { skills: ["added"], prompts: ["extra"] });
		} finally {
			await backend?.dispose();
		}
	});
});

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { type Customization, CustomizationType, MessageAttachmentKind } from "@microsoft/agent-host-protocol";
import { type ExtensionCommand, findSlashCommand, slashCommandItems } from "../src/pi/slash-commands.ts";
import { assertValid } from "./support/schema.ts";

/** A package with a skill and two prompt templates, one named so pi cannot run it. */
const CUSTOMIZATIONS: Customization[] = [
	{
		type: CustomizationType.Plugin,
		id: "file:///demo",
		uri: "file:///demo",
		name: "demo",
		children: [
			{
				type: CustomizationType.Skill,
				id: "file:///demo/skills/review/SKILL.md",
				uri: "file:///demo/skills/review/SKILL.md",
				name: "review",
				description: "Review code",
			},
			{
				type: CustomizationType.Prompt,
				id: "file:///demo/prompts/fix.md",
				uri: "file:///demo/prompts/fix.md",
				name: "fix",
				description: "Fix an issue",
				_meta: { argumentHint: "<issue>" },
			},
			{
				type: CustomizationType.Prompt,
				id: "file:///demo/prompts/my%20notes.md",
				uri: "file:///demo/prompts/my%20notes.md",
				name: "my notes",
			},
		],
	},
];

describe("slash commands", () => {
	it("finds a command only while the cursor is in the word that opens the message", () => {
		assert.deepEqual(findSlashCommand("/rev", 4), { end: 4, query: "rev" });
		assert.deepEqual(findSlashCommand("/", 1), { end: 1, query: "" });
		assert.equal(findSlashCommand("/fix now", 8), undefined);
		assert.equal(findSlashCommand("then /fix", 9), undefined);
		assert.equal(findSlashCommand("/fix", 0), undefined);
	});

	it("offers each skill and prompt template pi can run, as the command that runs it", () => {
		// pi's own /compact has a test of its own.
		const items = slashCommandItems({ end: 1, query: "" }, CUSTOMIZATIONS, []).filter(
			(item) => item.insertText !== "/compact ",
		);

		assert.deepEqual(items, [
			{
				insertText: "/fix ",
				rangeStart: 0,
				rangeEnd: 1,
				attachment: {
					type: MessageAttachmentKind.Resource,
					label: "/fix",
					displayKind: "skill",
					uri: "file:///demo/prompts/fix.md",
					_meta: { description: "Fix an issue", argumentHint: "<issue>" },
				},
			},
			{
				insertText: "/skill:review ",
				rangeStart: 0,
				rangeEnd: 1,
				attachment: {
					type: MessageAttachmentKind.Resource,
					label: "/skill:review",
					displayKind: "skill",
					uri: "file:///demo/skills/review/SKILL.md",
					_meta: { description: "Review code" },
				},
			},
		]);
		for (const item of items) assertValid("commands", "CompletionItem", item);
	});

	it("offers the commands pi's extensions registered, over templates of the same name", () => {
		const extensions: ExtensionCommand[] = [
			{ name: "rename", description: "Set the session name", path: "/ext/rename.ts" },
			// pi runs this rather than the prompt template of the same name.
			{ name: "fix", description: "Fix it the extension's way", path: "/ext/fix.ts" },
			// pi's built-in extensions have no file.
			{ name: "mcp", description: "Manage MCP servers" },
			{ name: "two words", path: "/ext/bad.ts" },
		];
		const items = slashCommandItems({ end: 1, query: "" }, CUSTOMIZATIONS, extensions);
		const chip = (insertText: string) => items.find((item) => item.insertText === insertText)?.attachment;

		assert.deepEqual(
			items.map((item) => item.insertText),
			["/compact ", "/fix ", "/mcp ", "/rename ", "/skill:review "],
		);
		assert.deepEqual(chip("/fix "), {
			type: MessageAttachmentKind.Resource,
			label: "/fix",
			displayKind: "skill",
			uri: "file:///ext/fix.ts",
			_meta: { description: "Fix it the extension's way" },
		});
		assert.deepEqual(chip("/mcp "), {
			type: MessageAttachmentKind.Simple,
			label: "/mcp",
			displayKind: "skill",
			modelRepresentation: "",
			_meta: { description: "Manage MCP servers" },
		});
		assert.deepEqual(
			slashCommandItems({ end: 3, query: "re" }, CUSTOMIZATIONS, extensions).map((item) => item.insertText),
			["/rename ", "/skill:review "],
		);
		for (const item of items) assertValid("commands", "CompletionItem", item);
	});

	it("offers pi's /compact as a chip that adds nothing to the prompt", () => {
		const items = slashCommandItems({ end: 4, query: "com" }, CUSTOMIZATIONS, []);

		assert.deepEqual(items, [
			{
				insertText: "/compact ",
				rangeStart: 0,
				rangeEnd: 4,
				attachment: {
					type: MessageAttachmentKind.Simple,
					label: "/compact",
					displayKind: "skill",
					modelRepresentation: "",
					_meta: { description: "Compact the conversation, with optional instructions for the summary" },
				},
			},
		]);
		assertValid("commands", "CompletionItem", items[0]);
		assert.equal(
			slashCommandItems({ end: 2, query: "f" }, CUSTOMIZATIONS, []).some((item) => item.insertText === "/compact "),
			false,
		);
	});

	it("offers /compact once, as pi's own, when a prompt template or an extension has its name", () => {
		const named: Customization[] = [
			{
				type: CustomizationType.Plugin,
				id: "file:///p",
				uri: "file:///p",
				name: "p",
				children: [
					{
						type: CustomizationType.Prompt,
						id: "file:///p/compact.md",
						uri: "file:///p/compact.md",
						name: "compact",
					},
				],
			},
		];
		const extensions: ExtensionCommand[] = [{ name: "compact", path: "/ext/compact.ts" }];
		const compact = slashCommandItems({ end: 1, query: "" }, named, extensions).filter(
			(item) => item.insertText === "/compact ",
		);

		// The template's chip and the extension's would point to their files.
		assert.deepEqual(
			compact.map((item) => item.attachment?.type),
			[MessageAttachmentKind.Simple],
		);
	});

	it("matches what was typed against the command or the bare name", () => {
		const inserted = (query: string) =>
			slashCommandItems({ end: query.length + 1, query }, CUSTOMIZATIONS, []).map((item) => item.insertText);

		assert.deepEqual(inserted("re"), ["/skill:review "]);
		assert.deepEqual(inserted("skill:"), ["/skill:review "]);
		assert.deepEqual(inserted("F"), ["/fix "]);
	});
});

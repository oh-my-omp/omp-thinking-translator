import assert from "node:assert/strict";
import { defineUiE2eSuite, ternStyleKey, ternStylesDiffer, tuiStyleKey, tuiStylesDiffer } from "../omomp-shared/ui-e2e.ts";

const THINKING_LINE_1 = "Let me check the session settings carefully.";
const THINKING_LINE_2 = "Then I answer the question.";
const TRANSLATION_1 = "让我仔细检查会话设置。";
const TRANSLATION_2 = "然后我再回答这个问题。";
const PROSE = "这是正式回答的正文内容。";
const HEADING_DONE_2 = "Thinking translation · Block 1 · 2/2";
const HEADING_DONE_1 = "Thinking translation · Block 1 · 1/1";

export default defineUiE2eSuite({
	scenarios: [
		{
			id: "thinking-translation-style-distinction",
			covers: [{ kind: "thinking-renderer", file: "index.ts" }],
			models: [{ id: "main", reasoning: true }, { id: "translator" }],
			model: "scripted/main",
			config: {
				expandThinkingBlocks: true,
				modelRoles: {
					default: "scripted/main",
					"omp-thinking-translator": "scripted/translator",
				},
			},
			provider: {
				kind: "dynamic",
				reply(request) {
					if (request.model === "translator") {
						if (request.body.includes(THINKING_LINE_1)) return { text: TRANSLATION_1 };
						if (request.body.includes(THINKING_LINE_2)) return { text: TRANSLATION_2 };
						return { text: "默认译文" };
					}
					return {
						thinking: `${THINKING_LINE_1}\n${THINKING_LINE_2}`,
						text: PROSE,
					};
				},
			},
			steps: [
				{ kind: "type", text: "hello" },
				{ kind: "key", combo: "Enter" },
				{ kind: "expect-text", text: HEADING_DONE_2 },
				{ kind: "expect-text", text: TRANSLATION_1 },
				{ kind: "expect-text", text: TRANSLATION_2 },
				{ kind: "expect-text", text: PROSE },
			],
			activationMarkers: [HEADING_DONE_2, TRANSLATION_1, TRANSLATION_2, PROSE],
			assertTui({ screen }) {
				const thinking = screen.findText(THINKING_LINE_1)[0];
				const heading = screen.findText(HEADING_DONE_2)[0];
				const translated1 = screen.findText(TRANSLATION_1)[0];
				const translated2 = screen.findText(TRANSLATION_2)[0];
				const prose = screen.findText(PROSE)[0];
				assert.ok(thinking, `native thinking not found:\n${screen.dumpAnnotated()}`);
				assert.ok(heading, `translation heading not found:\n${screen.dumpAnnotated()}`);
				assert.ok(translated1, `first translated line not found:\n${screen.dumpAnnotated()}`);
				assert.ok(translated2, `second translated line not found:\n${screen.dumpAnnotated()}`);
				assert.ok(prose, `assistant prose not found:\n${screen.dumpAnnotated()}`);

				assert.ok(
					tuiStylesDiffer(translated1.dominantStyle, prose.dominantStyle),
					`translation text style (${tuiStyleKey(translated1.dominantStyle)}) must differ from assistant prose (${tuiStyleKey(prose.dominantStyle)})\n${screen.dumpAnnotated()}`,
				);
				assert.equal(
					tuiStyleKey(translated1.dominantStyle),
					tuiStyleKey(thinking.dominantStyle),
					`translation text style must match native thinking style\n${screen.dumpAnnotated()}`,
				);
				assert.equal(
					tuiStyleKey(translated2.dominantStyle),
					tuiStyleKey(thinking.dominantStyle),
					`second translation line style must match native thinking style\n${screen.dumpAnnotated()}`,
				);
				assert.equal(
					translated1.col,
					thinking.col,
					`translation text (col=${translated1.col}) must start in the native thinking column (col=${thinking.col})\n${screen.dumpAnnotated()}`,
				);
				assert.equal(
					translated2.nextLine,
					"",
					`translation block must end with a blank separator line before prose\n${screen.dumpAnnotated()}`,
				);
				assert.notEqual(
					heading.dominantStyle.fg.kind,
					"default",
					`translation heading must carry muted styling instead of default foreground\n${screen.dumpAnnotated()}`,
				);
			},
			async assertTern({ screen }) {
				const thinking = await screen.findByText('[data-role="omp.assistant"] > [data-role="omp.thinking"] .sf-md', THINKING_LINE_1);
				const translated = await screen.findByText('[data-role="omp.thinking.extension"] .sf-md', TRANSLATION_1);
				const prose = await screen.findByText('[data-role="omp.assistant"] > .sf-md', PROSE);
				assert.ok(thinking, "native thinking .sf-md not found in Tern");
				assert.ok(translated, "translation .sf-md not found in Tern");
				assert.ok(prose, "assistant prose .sf-md not found in Tern");

				assert.equal(translated.computed.visible, true);
				assert.ok(translated.computed.rect[2] > 0 && translated.computed.rect[3] > 0, "translation rect must be non-empty");
				assert.ok(
					ternStylesDiffer(translated.computed, prose.computed),
					`Tern translation style (${ternStyleKey(translated.computed)}) must differ from prose (${ternStyleKey(prose.computed)})`,
				);
				assert.equal(translated.computed.color, thinking.computed.color, "Tern translation color must match native thinking");
				assert.equal(translated.computed.fontSize, thinking.computed.fontSize, "Tern translation fontSize must match native thinking");
				assert.ok(translated.tree.className.includes("sf-rail"), `expected sf-rail on translation, got ${translated.tree.className}`);
				assert.ok(!prose.tree.className.includes("sf-rail"), `prose should not carry sf-rail, got ${prose.tree.className}`);
			},
		},
		{
			id: "thinking-translation-folded-behavior",
			covers: [{ kind: "thinking-renderer", file: "index.ts" }],
			models: [{ id: "main", reasoning: true }, { id: "translator" }],
			model: "scripted/main",
			config: {
				expandThinkingBlocks: false,
				modelRoles: {
					default: "scripted/main",
					"omp-thinking-translator": "scripted/translator",
				},
			},
			provider: {
				kind: "dynamic",
				reply(request) {
					if (request.model === "translator") return { text: TRANSLATION_1 };
					return { thinking: THINKING_LINE_1, text: PROSE };
				},
			},
			steps: [
				{ kind: "tern-appearance", theme: "light" },
				{ kind: "type", text: "short prompt" },
				{ kind: "key", combo: "Enter" },
				{ kind: "expect-text", text: HEADING_DONE_1 },
				{ kind: "expect-text", text: PROSE },
			],
			activationMarkers: [HEADING_DONE_1, PROSE],
			assertTui({ screen }) {
				const translated = screen.findText(TRANSLATION_1)[0];
				const prose = screen.findText(PROSE)[0];
				assert.ok(translated, `TUI translation must stay expanded even when expandThinkingBlocks=false\n${screen.dumpAnnotated()}`);
				assert.ok(prose, `assistant prose not found\n${screen.dumpAnnotated()}`);
				assert.ok(tuiStylesDiffer(translated.dominantStyle, prose.dominantStyle), "TUI translation style must differ from prose");
			},
			async assertTern({ screen }) {
				const thinking = await screen.findByText('[data-role="omp.assistant"] > [data-role="omp.thinking"] .sf-md', THINKING_LINE_1);
				const translated = await screen.findByText('[data-role="omp.thinking.extension"] .sf-md', TRANSLATION_1);
				const prose = await screen.findByText('[data-role="omp.assistant"] > .sf-md', PROSE);
				assert.ok(thinking, "native thinking must render in Tern light appearance");
				assert.ok(translated, "translation must render in Tern light appearance");
				assert.ok(prose, "assistant prose must render in Tern light appearance");
				assert.equal(translated.computed.visible, true);
				assert.ok(translated.computed.rect[2] > 0 && translated.computed.rect[3] > 0);
				assert.ok(
					ternStylesDiffer(translated.computed, prose.computed),
					`Tern light translation (${ternStyleKey(translated.computed)}) must differ from prose (${ternStyleKey(prose.computed)})`,
				);
				assert.equal(translated.computed.color, thinking.computed.color);
				assert.notEqual(translated.computed.color, translated.computed.backgroundColor);
			},
		},
		{
			id: "thinking-translator-status-command",
			covers: [{ kind: "command", file: "index.ts", name: "thinking-translator" }],
			models: [{ id: "main", reasoning: true }, { id: "translator" }],
			model: "scripted/main",
			config: {
				modelRoles: {
					default: "scripted/main",
					"omp-thinking-translator": "scripted/translator",
				},
			},
			provider: { kind: "by-model", turns: {} },
			steps: [
				{ kind: "type", text: "/thinking-translator" },
				{ kind: "key", combo: "Enter" },
				{ kind: "expect-text", text: "thinking-translator status" },
				{ kind: "expect-text", text: "role @omp-thinking-translator: scripted/translator" },
			],
			activationMarkers: ["thinking-translator status", "role @omp-thinking-translator: scripted/translator"],
			assertTui({ screen }) {
				assert.ok(screen.findText("enabled: true").length > 0, `expected enabled: true in TUI status\n${screen.dumpAnnotated()}`);
			},
			async assertTern({ screen }) {
				const nodes = await screen.tree();
				assert.ok(
					nodes.some((node) => node.text.includes("thinking-translator status") && node.rect[2] > 0 && node.rect[3] > 0),
					"expected visible status output in Tern",
				);
			},
		},
	],
});

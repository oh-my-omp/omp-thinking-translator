import assert from "node:assert/strict";
import test, { afterEach } from "node:test";
import type { AssistantThinkingRenderContext } from "@oh-my-pi/pi-coding-agent";
import { isUiNode, setNativeRenderingForTest, type UiKind, type UiNode } from "@oh-my-pi/pi-tui";
import { LANGUAGE_ENV } from "../omomp-shared/i18n.ts";
import { lineKey } from "../src/lines.ts";
import { createBlockRenderer } from "../src/renderer.ts";
import type { TranslationCell, TranslationProgress } from "../src/translate.ts";

process.env[LANGUAGE_ENV] = "en";

const PREFIX = "binding\u0000";

afterEach(() => setNativeRenderingForTest(false));

function fixture(lines: Readonly<Record<string, TranslationProgress>>, expand: boolean) {
	const cells = new Map<string, TranslationCell>();
	for (const [line, progress] of Object.entries(lines)) cells.set(PREFIX + lineKey(line), { progress, painted: false });
	const renderer = createBlockRenderer({
		prefix: () => PREFIX,
		cell: (key) => cells.get(key),
		painted: (cell) => {
			cell.painted = true;
		},
		expandThinkingBlocks: () => expand,
	});
	let requests = 0;
	const context: AssistantThinkingRenderContext = {
		contentIndex: 0,
		thinkingIndex: 1,
		text: Object.keys(lines).join("\n"),
		requestRender: () => {
			requests++;
		},
	};
	const output = renderer.render(context);
	assert.ok(isUiNode(output));
	return { section: as(output, "section"), requests: () => requests };
}

function isKind<K extends UiKind>(node: UiNode, kind: K): node is UiNode<K> {
	return node.kind === kind;
}

function as<K extends UiKind>(node: UiNode | undefined, kind: K): UiNode<K> {
	assert.ok(node, `${kind} node`);
	assert.ok(isKind(node, kind), `expected ${kind}, got ${node.kind}`);
	return node;
}

function child<K extends UiKind>(node: UiNode, key: string, kind: K): UiNode<K> {
	return as(
		node.children().find((candidate) => candidate.key() === key),
		kind,
	);
}

function toggle(section: UiNode<"section">, collapsed: boolean): void {
	assert.ok(section.handlers.onToggle);
	section.handlers.onToggle(collapsed, { type: "toggle", key: "section", collapsed });
}

test("toggling a finished block flips its collapsed state without asking the host to redraw", () => {
	setNativeRenderingForTest(true);
	const { section, requests } = fixture({ "First line.": { status: "done", translation: "第一行" } }, false);
	assert.equal(section.props().collapsed, true);
	toggle(section, false);
	assert.equal(section.props().collapsed, false);
	toggle(section, true);
	assert.equal(section.props().collapsed, true);
	assert.equal(requests(), 0);
});

test("an untouched block folds by the existing rule and is collapsible only under native rendering", () => {
	setNativeRenderingForTest(true);
	const live = fixture({ "First line.": { status: "done", translation: "第一行" }, "Second line.": { status: "pending" } }, false).section;
	assert.equal(live.props().role, "omp.thinking.live");
	assert.equal(live.props().collapsed, false);
	assert.equal(as(child(live, "head", "row").children()[0], "spinner").props().role, "omp.thinking.spin");

	const expanded = fixture({ "First line.": { status: "done", translation: "第一行" } }, true).section;
	assert.equal(expanded.props().role, "omp.thinking");
	assert.equal(expanded.props().collapsed, false);
	assert.equal(expanded.props().collapsible, true);

	setNativeRenderingForTest(false);
	const terminal = fixture({ "First line.": { status: "done", translation: "第一行" } }, false).section;
	assert.equal(terminal.props().collapsible, false);
	assert.equal(terminal.props().collapsed, false);
	toggle(terminal, true);
	assert.equal(terminal.props().collapsed, false);
});

test("the block is a section with a muted heading and a markdown body of cleaned translations", () => {
	const { section } = fixture(
		{
			"First line.": { status: "done", translation: "第一\t行\u0007" },
			"Second line.": { status: "error", error: "rate\tlimited\u001b[31m now", models: ["m"] },
		},
		false,
	);
	const heading = as(
		child(section, "head", "row")
			.children()
			.find((node) => node.kind === "text"),
		"text",
	);
	assert.deepEqual(heading.props().spans, [{ t: "Thinking translation · Block 2 · 2/2", s: "muted" }]);
	assert.equal(child(section, "body", "md").props().text, "第一   行\n\nTranslation failed: rate limited now");
});

import assert from "node:assert/strict";
import test, { afterEach } from "node:test";
import type { AssistantThinkingRenderContext } from "@oh-my-pi/pi-coding-agent";
import "@oh-my-pi/pi-coding-agent/ui/styles/messages/assistant";
import { setTightLayout } from "@oh-my-pi/pi-coding-agent/ui/styles/terminal-padding";
import { isUiNode, type JSXNode, jsx, setNativeRenderingForTest, type UiKind, type UiNode } from "@oh-my-pi/pi-tui";
import { renderBlock } from "@oh-my-pi/pi-tui/term/render";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { LANGUAGE_ENV } from "../omomp-shared/i18n.ts";
import { lineKey } from "../src/lines.ts";
import { createBlockRenderer } from "../src/renderer.ts";
import type { TranslationCell, TranslationProgress } from "../src/translate.ts";

process.env[LANGUAGE_ENV] = "en";

const PREFIX = "binding\u0000";

afterEach(() => {
	setNativeRenderingForTest(false);
	setTightLayout(false);
});

function fixture(
	lines: Readonly<Record<string, TranslationProgress>>,
	expand: boolean,
	tight = false,
	text = Object.keys(lines).join("\n"),
) {
	const cells = new Map<string, TranslationCell>();
	for (const [line, progress] of Object.entries(lines)) cells.set(PREFIX + lineKey(line), { progress, painted: false });
	const renderer = createBlockRenderer({
		prefix: () => PREFIX,
		cell: (key) => cells.get(key),
		painted: (cell) => {
			cell.painted = true;
		},
		expandThinkingBlocks: () => expand,
		tightLayout: () => tight,
	});
	let requests = 0;
	const context: AssistantThinkingRenderContext = {
		contentIndex: 0,
		thinkingIndex: 1,
		text,
		requestRender: () => {
			requests++;
		},
	};
	const output = renderer.render(context, currentTheme());
	assert.ok(isUiNode(output));
	return { root: output, requests: () => requests };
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

test("toggling a finished block under native rendering flips its collapsed state without asking the host to redraw", () => {
	setNativeRenderingForTest(true);
	const { root, requests } = fixture({ "First line.": { status: "done", translation: "第一行" } }, false);
	const section = as(root, "section");
	assert.equal(section.props().collapsed, true);
	toggle(section, false);
	assert.equal(section.props().collapsed, false);
	toggle(section, true);
	assert.equal(section.props().collapsed, true);
	assert.equal(requests(), 0);
});

test("native rendering folds by the host setting while terminal rendering stays unfolded", () => {
	setNativeRenderingForTest(true);
	const live = as(
		fixture({ "First line.": { status: "done", translation: "第一行" }, "Second line.": { status: "pending" } }, false).root,
		"section",
	);
	assert.equal(live.props().role, "omp.thinking.live");
	assert.equal(live.props().collapsed, false);
	assert.equal(as(child(live, "head", "row").children()[0], "spinner").props().role, "omp.thinking.spin");

	const expanded = as(fixture({ "First line.": { status: "done", translation: "第一行" } }, true).root, "section");
	assert.equal(expanded.props().role, "omp.thinking");
	assert.equal(expanded.props().collapsed, false);
	assert.equal(expanded.props().collapsible, true);

	setNativeRenderingForTest(false);
	const terminalLive = as(
		fixture({ "First line.": { status: "done", translation: "第一行" }, "Second line.": { status: "pending" } }, false).root,
		"col",
	);
	assert.equal(terminalLive.props().role, "omp.thinking.live");
	assert.ok(
		child(terminalLive, "head", "row")
			.children()
			.some((node) => node.kind === "spinner"),
	);
	assert.equal(child(terminalLive, "after", "spacer").props().size, "sm");
});

test("native rendering produces a section with muted heading and cleaned markdown body", () => {
	setNativeRenderingForTest(true);
	const section = as(
		fixture(
			{
				"First line.": { status: "done", translation: "第一\t行\u0007" },
				"Second line.": { status: "error", error: "rate\tlimited\u001b[31m now", models: ["m"] },
			},
			false,
		).root,
		"section",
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

const TRANSCRIPT_WIDTH = 72;
const MARKDOWN = "Check the `config` file and **read** it before *answering*.\nThen compare:\n\n- one side\n- other side\n\nAnswer.";

function transcriptRows(child: JSXNode): readonly string[] {
	const root = jsx("col", { role: "omp.assistant", children: [child] });
	assert.ok(isUiNode(root));
	return renderBlock(root, TRANSCRIPT_WIDTH, { theme: currentTheme() }).rows;
}

function boxRows(lines: Readonly<Record<string, TranslationProgress>>, tight = false, text?: string): readonly string[] {
	return transcriptRows(jsx("col", { key: "x0", role: "omp.thinking.extension", children: [fixture(lines, false, tight, text).root] }));
}

test("terminal rendering draws a translation exactly as omp draws a thinking block of the same text, under a muted heading", () => {
	setNativeRenderingForTest(false);
	for (const tight of [false, true]) {
		setTightLayout(tight);
		const thinking = transcriptRows(
			jsx("section", { key: "k0", role: "omp.thinking", children: [jsx("md", { key: "body", text: MARKDOWN })] }),
		);
		const lines = Object.fromEntries(
			MARKDOWN.split("\n")
				.filter((line) => line !== "")
				.map((line): [string, TranslationProgress] => [line, { status: "done", translation: line }]),
		);
		const box = boxRows(lines, tight, MARKDOWN);
		assert.ok(thinking.length > 1);
		assert.equal(Bun.stripANSI(box[0] ?? ""), `${tight ? "" : " "}Thinking translation · Block 2 · 5/5`);
		assert.ok(box[0]?.startsWith(currentTheme().fgSgr("muted")));
		assert.deepEqual(box.slice(1, 1 + thinking.length), thinking);
		assert.deepEqual(box.slice(1 + thinking.length), [""]);
	}
});

test("terminal rendering separates translations by a blank row and draws a failed line in the error color", () => {
	setNativeRenderingForTest(false);
	const theme = currentTheme();
	const box = boxRows({
		"First line.": { status: "done", translation: "第一\t行\u0007" },
		"Second line.": { status: "error", error: "rate\tlimited\u001b[31m now", models: ["m"] },
	});
	assert.deepEqual(
		box.map((row) => Bun.stripANSI(row).trimEnd()),
		[" Thinking translation · Block 2 · 2/2", " 第一   行", "", " Translation failed: rate limited now", ""],
	);
	assert.ok(box[1]?.includes(theme.fgSgr("thinkingText")) && box[1].includes("\x1b[3m"));
	assert.ok(box[3]?.includes(theme.fgSgr("error")) && !box[3].includes("\x1b[3m"));
});

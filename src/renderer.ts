import type { AssistantThinkingRenderContext } from "@oh-my-pi/pi-coding-agent";
import { type JSX, type JSXNode, jsx, nativeRendering, signal } from "@oh-my-pi/pi-tui";
import { renderMarkdownFrame } from "@oh-my-pi/pi-tui/text/markdown/index";
import { replaceTabs } from "@oh-my-pi/pi-tui/text/width";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import { sanitizeText } from "@oh-my-pi/pi-utils";
import { tr } from "../omomp-shared/i18n.ts";
import { appendCompleteLineBounds, appendLineBound, lineKey } from "./lines.ts";
import type { TranslationCell, TranslationOutcome } from "./translate.ts";

export type CellSource = Readonly<{
	prefix(): string | undefined;
	cell(key: string): TranslationCell | undefined;
	painted(cell: TranslationCell, thinkingIndex: number): void;
	expandThinkingBlocks(): boolean;
	tightLayout(): boolean;
}>;

export type BlockRenderer = Readonly<{
	render(context: AssistantThinkingRenderContext, theme: Theme): JSXNode | undefined;
}>;

type Segment = Readonly<{ status: TranslationOutcome["status"]; markdown: string }>;

type BoxView = Readonly<{ completed: number; total: number; segments: readonly Segment[] }>;

const THINKING_TEXT_STYLE = "thinkingText em";

const BLANK_LINE = /\n[^\S\n]*\n/;

function node<K extends keyof JSX.IntrinsicElements>(
	kind: K,
	attributes: JSX.IntrinsicElements[K] & Readonly<Record<string, unknown>>,
): JSXNode {
	return jsx(kind, attributes);
}

function displayText(text: string): string {
	return replaceTabs(sanitizeText(text));
}

function appendOutcome(segments: Segment[], progress: TranslationOutcome, paragraph: boolean): void {
	switch (progress.status) {
		case "done": {
			const text = displayText(progress.translation);
			const last = segments.at(-1);
			if (last?.status === "done")
				segments[segments.length - 1] = { status: "done", markdown: `${last.markdown}${paragraph ? "\n\n" : "\n"}${text}` };
			else segments.push({ status: "done", markdown: text });
			return;
		}
		case "error":
			segments.push({
				status: "error",
				markdown: `${tr("Translation failed:", "翻译失败：")} ${displayText(progress.error).replace(/\s+/g, " ").slice(0, 80)}`,
			});
			return;
	}
}

function segmentStyle(status: Segment["status"]): string {
	switch (status) {
		case "done":
			return THINKING_TEXT_STYLE;
		case "error":
			return "error";
	}
}

function paintBody(theme: Theme, paddingX: number, segments: readonly Segment[], width: number): readonly string[] {
	const painted: string[] = [];
	for (const segment of segments) {
		const rows = renderMarkdownFrame(segment.markdown, width, { theme, paddingX, textStyle: segmentStyle(segment.status) }).rows;
		if (rows.length === 0) continue;
		if (painted.length > 0) painted.push("");
		painted.push(...rows);
	}
	return painted;
}

function renderTerminal(theme: Theme, paddingX: number, heading: string, live: boolean, segments: readonly Segment[]): JSXNode {
	const inset = " ".repeat(paddingX);
	const head = live
		? node("row", {
				key: "head",
				gap: "none",
				children: [
					inset !== "" && node("text", { basis: inset.length, shrink: 0, text: inset }),
					node("spinner", { style: "starburst", role: "omp.thinking.spin" }),
					node("text", { basis: 1, shrink: 0, text: " " }),
					node("text", { spans: [{ t: heading, s: "muted" }] }),
				],
			})
		: node("text", { key: "head", spans: [{ t: `${inset}${heading}`, s: "muted" }] });

	return node("col", {
		key: "section",
		role: live ? "omp.thinking.live" : "omp.thinking",
		gap: "none",
		children: [
			head,
			node("canvas", { key: "body", paint: (width) => paintBody(theme, paddingX, segments, width) }),
			node("spacer", { key: "after", size: "sm" }),
		],
	});
}

export function createBlockRenderer(source: CellSource): BlockRenderer {
	let text = "";
	let scanned = 0;
	const bounds: number[] = [];
	let completeLines = 0;
	const keys: string[] = [];
	let keysPrefix: string | undefined;
	const split = (next: string): void => {
		if (next === text) return;
		if (!next.startsWith(text.slice(0, scanned))) {
			scanned = 0;
			completeLines = 0;
			keys.length = 0;
		}
		text = next;
		bounds.length = completeLines * 2;
		scanned = appendCompleteLineBounds(text, scanned, bounds);
		completeLines = bounds.length / 2;
		appendLineBound(text, scanned, text.length, bounds);
	};

	const collect = (thinkingIndex: number): BoxView | undefined => {
		const prefix = source.prefix();
		if (prefix === undefined) return undefined;
		if (keysPrefix !== prefix) {
			keys.length = 0;
			keysPrefix = prefix;
		}
		const segments: Segment[] = [];
		let total = 0;
		let completed = 0;
		let paragraph = false;
		const lineCount = bounds.length / 2;
		for (let index = 0; index < lineCount; index++) {
			if (index > 0 && BLANK_LINE.test(text.slice(bounds[index * 2 - 1], bounds[index * 2]))) paragraph = true;
			let key = index < completeLines ? keys[index] : undefined;
			if (key === undefined) {
				key = prefix + lineKey(text.slice(bounds[index * 2], bounds[index * 2 + 1]));
				if (index < completeLines) keys[index] = key;
			}
			const cell = source.cell(key);
			if (cell === undefined) continue;
			total++;
			if (cell.progress.status === "pending") continue;
			completed++;
			appendOutcome(segments, cell.progress, paragraph);
			paragraph = false;
			if (cell.progress.status === "done" && !cell.painted) source.painted(cell, thinkingIndex);
		}
		return completed === 0 ? undefined : { completed, total, segments };
	};

	const userCollapsed = signal<boolean | undefined>(undefined);

	return {
		render(context, theme) {
			split(context.text);
			const view = collect(context.thinkingIndex);
			if (!view) return undefined;
			const live = view.completed < view.total;
			const heading = tr(
				`Thinking translation · Block ${context.thinkingIndex + 1} · ${view.completed}/${view.total}`,
				`思考翻译 · 块 ${context.thinkingIndex + 1} · ${view.completed}/${view.total}`,
			);
			if (!nativeRendering()) return renderTerminal(theme, source.tightLayout() ? 0 : 1, heading, live, view.segments);
			return node("section", {
				key: "section",
				role: live ? "omp.thinking.live" : "omp.thinking",
				collapsible: nativeRendering,
				collapsed: () => nativeRendering() && (userCollapsed() ?? (!live && !source.expandThinkingBlocks())),
				onToggle: (collapsed) => userCollapsed.set(collapsed),
				children: [
					node("row", {
						key: "head",
						gap: "sm",
						children: [
							live && node("spinner", { style: "starburst", role: "omp.thinking.spin" }),
							node("text", { spans: [{ t: heading, s: "muted" }] }),
						],
					}),
					node("md", { key: "body", text: view.segments.map((segment) => segment.markdown).join("\n\n") }),
				],
			});
		},
	};
}

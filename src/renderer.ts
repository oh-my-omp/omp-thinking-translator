import type { AssistantThinkingRenderContext } from "@oh-my-pi/pi-coding-agent";
import { type JSX, type JSXNode, jsx, nativeRendering, signal } from "@oh-my-pi/pi-tui";
import { replaceTabs } from "@oh-my-pi/pi-tui/text/width";
import { sanitizeText } from "@oh-my-pi/pi-utils";
import { tr } from "../omomp-shared/i18n.ts";
import { appendCompleteLineBounds, appendLineBound, lineKey } from "./lines.ts";
import type { TranslationCell, TranslationOutcome } from "./translate.ts";

export type CellSource = Readonly<{
	prefix(): string | undefined;
	cell(key: string): TranslationCell | undefined;
	painted(cell: TranslationCell, thinkingIndex: number): void;
	expandThinkingBlocks(): boolean;
}>;

export type BlockRenderer = Readonly<{
	render(context: AssistantThinkingRenderContext): JSXNode | undefined;
}>;

type BoxRow = Readonly<{ status: TranslationOutcome["status"]; text: string }>;

type BoxView = Readonly<{ completed: number; total: number; rows: readonly BoxRow[] }>;

function node<K extends keyof JSX.IntrinsicElements>(
	kind: K,
	attributes: JSX.IntrinsicElements[K] & Readonly<Record<string, unknown>>,
): JSXNode {
	return jsx(kind, attributes);
}

function displayText(text: string): string {
	return replaceTabs(sanitizeText(text));
}

function cellRow(progress: TranslationOutcome): BoxRow {
	switch (progress.status) {
		case "done":
			return { status: "done", text: displayText(progress.translation) };
		case "error":
			return {
				status: "error",
				text: `${tr("Translation failed:", "翻译失败：")} ${displayText(progress.error).replace(/\s+/g, " ").slice(0, 80)}`,
			};
	}
}

function renderTerminal(heading: string, live: boolean, rows: readonly BoxRow[]): JSXNode {
	const head = live
		? node("row", {
				key: "head",
				gap: "none",
				children: [
					node("text", { basis: 1, shrink: 0, text: " " }),
					node("spinner", { style: "starburst", role: "omp.thinking.spin" }),
					node("text", { basis: 1, shrink: 0, text: " " }),
					node("text", { spans: [{ t: heading, s: "muted" }] }),
				],
			})
		: node("text", { key: "head", spans: [{ t: ` ${heading}`, s: "muted" }] });

	return node("col", {
		key: "section",
		role: live ? "omp.thinking.live" : "omp.thinking",
		gap: "none",
		children: [
			head,
			node("col", {
				key: "body",
				gap: "none",
				children: rows.map((row, index) =>
					node("row", {
						key: `row-${index}`,
						gap: "none",
						children: [
							node("text", { basis: 3, shrink: 0, spans: [{ t: " ▏ ", s: "dim" }] }),
							node("text", {
								grow: 1,
								spans: [{ t: row.text, s: row.status === "error" ? "error" : "thinkingText em" }],
							}),
						],
					}),
				),
			}),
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
		const cells: TranslationCell[] = [];
		const lineCount = bounds.length / 2;
		for (let index = 0; index < lineCount; index++) {
			let key = index < completeLines ? keys[index] : undefined;
			if (key === undefined) {
				key = prefix + lineKey(text.slice(bounds[index * 2], bounds[index * 2 + 1]));
				if (index < completeLines) keys[index] = key;
			}
			const cell = source.cell(key);
			if (cell) cells.push(cell);
		}
		const rows: BoxRow[] = [];
		for (const cell of cells) {
			if (cell.progress.status === "pending") continue;
			rows.push(cellRow(cell.progress));
			if (cell.progress.status === "done" && !cell.painted) source.painted(cell, thinkingIndex);
		}
		return rows.length === 0 ? undefined : { completed: rows.length, total: cells.length, rows };
	};

	const userCollapsed = signal<boolean | undefined>(undefined);

	return {
		render(context) {
			split(context.text);
			const view = collect(context.thinkingIndex);
			if (!view) return undefined;
			const live = view.completed < view.total;
			const heading = tr(
				`Thinking translation · Block ${context.thinkingIndex + 1} · ${view.completed}/${view.total}`,
				`思考翻译 · 块 ${context.thinkingIndex + 1} · ${view.completed}/${view.total}`,
			);
			if (!nativeRendering()) return renderTerminal(heading, live, view.rows);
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
					node("md", { key: "body", text: view.rows.map((row) => row.text).join("\n\n") }),
				],
			});
		},
	};
}

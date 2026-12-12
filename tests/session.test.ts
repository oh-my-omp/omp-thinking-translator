import assert from "node:assert/strict";
import test, { after } from "node:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { type AssistantThinkingRenderContext, type MessageEndEvent, type MessageUpdateEvent, Settings } from "@oh-my-pi/pi-coding-agent";
import { cfgModelRoles } from "@oh-my-pi/pi-coding-agent/config/model-settings";
import { createNoOpUIContext } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/noop-ui-context";
import { cfgProseOnlyThinking, cfgRetryFallbackChains } from "@oh-my-pi/pi-coding-agent/session/settings";
import { formatThinkingForDisplay } from "@oh-my-pi/pi-coding-agent/session/transcript/thinking-display";
import { isUiNode, type UiNode } from "@oh-my-pi/pi-tui";
import { stubExtensionContext } from "../omomp-shared/host-stub.ts";
import { LANGUAGE_ENV } from "../omomp-shared/i18n.ts";
import { SCRIPTED_PROVIDER } from "../omomp-shared/omp-trace.ts";
import { createSession, type SessionContext, type TranslatorSession } from "../src/session.ts";
import { DEFAULT_SETTINGS, type TranslatorSettings } from "../src/settings.ts";
import { localModels, type ProviderRequest, promptSource, type Reply, startFaultProvider } from "./support/fault-provider.ts";

process.env[LANGUAGE_ENV] = "en";

const ROLE = "omp-thinking-translator";
const BOUND = { modelRoles: { [ROLE]: `${SCRIPTED_PROVIDER}/translator-a` } };
const UNBOUND_NOTICE = "thinking-translator: bind the @omp-thinking-translator model role in /model to translate thinking";

const translated = (line: string): string => `中译：${line}`;
const translateEverything = (request: ProviderRequest): Reply => ({ kind: "text", text: translated(promptSource(request) ?? "") });

let script = translateEverything;
const provider = startFaultProvider((request) => script(request));
const models = await localModels(
	provider.baseUrl,
	[
		{ id: "main", reasoning: true },
		{ id: "translator-a", reasoning: false },
		{ id: "translator-b", reasoning: false },
	],
	Settings.isolated(),
);

const open: TranslatorSession[] = [];

after(async () => {
	for (const session of open) session.dispose();
	await models.dispose();
	await provider.stop();
});

function drain(): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	setImmediate(resolve);
	return promise;
}

const shown = (raw: string, proseOnly = true): string => formatThinkingForDisplay(raw, proseOnly).trim();

type Scheduled = { due: number; order: number; callback: () => void };

type ManualClock = Readonly<{
	now(): number;
	waiting(): number[];
	setTimeout(callback: () => void, ms?: number): Timer;
	clearTimer(timer: Timer): void;
	advance(ms: number): void;
}>;

function manualClock(changed: () => void): ManualClock {
	let now = 0;
	let order = 0;
	const scheduled = new Map<Timer, Scheduled>();
	const handle = (id: number): Timer => {
		const timer: Timer = { ref: () => timer, unref: () => timer, hasRef: () => true, refresh: () => timer, [Symbol.toPrimitive]: () => id };
		return timer;
	};
	const next = (until: number): [Timer, Scheduled] | undefined => {
		let earliest: [Timer, Scheduled] | undefined;
		for (const entry of scheduled) {
			const [, timer] = entry;
			if (timer.due > until) continue;
			if (earliest === undefined || timer.due < earliest[1].due || (timer.due === earliest[1].due && timer.order < earliest[1].order))
				earliest = entry;
		}
		return earliest;
	};
	return {
		now: () => now,
		waiting: () => [...scheduled.values()].map(({ due }) => due - now).sort((a, b) => a - b),
		setTimeout(callback, ms = 0) {
			order++;
			const timer = handle(order);
			scheduled.set(timer, { due: now + ms, order, callback });
			changed();
			return timer;
		},
		clearTimer(timer) {
			scheduled.delete(timer);
			changed();
		},
		advance(ms) {
			const until = now + ms;
			for (let entry = next(until); entry !== undefined; entry = next(until)) {
				scheduled.delete(entry[0]);
				now = entry[1].due;
				entry[1].callback();
			}
			now = until;
		},
	};
}

type Note = Readonly<{ message: string; level: string | undefined }>;

type Box = Readonly<{ draw(text: string): string | undefined; renders(): number }>;

type Harness = Readonly<{
	session: TranslatorSession;
	settings: Settings;
	ctx: SessionContext;
	clock: ManualClock;
	notes: readonly Note[];
	count(event: string): number;
	changed(): void;
	when(holds: () => boolean): Promise<void>;
	loaded(): Promise<void>;
	setPlugin(next: Partial<TranslatorSettings>): void;
	box(contentIndex?: number, thinkingIndex?: number): Box;
	sources(): string[];
}>;

type HarnessOptions = Readonly<{
	overrides?: Readonly<Record<string, unknown>>;
	plugin?: Partial<TranslatorSettings>;
	onLog?: (event: string, session: TranslatorSession) => void;
}>;

function isKind<K extends "md" | "col" | "row" | "text">(node: UiNode, kind: K): node is UiNode<K> {
	return node.kind === kind;
}

function bodyOf(node: unknown): string | undefined {
	if (!isUiNode(node)) return undefined;
	const body = node.children().find((child) => child.key() === "body");
	if (body === undefined) return undefined;
	if (isKind(body, "md")) return body.props().text;
	if (!isKind(body, "col")) return undefined;
	const rows: string[] = [];
	for (const row of body.children()) {
		if (!isKind(row, "row")) continue;
		const content = row.children()[1];
		if (content === undefined || !isKind(content, "text")) continue;
		const text =
			content
				.props()
				.spans?.map((span) => span.t)
				.join("") ??
			content.props().text ??
			"";
		if (text.length > 0) rows.push(text);
	}
	return rows.length === 0 ? undefined : rows.join("\n\n");
}

function harness({ overrides = {}, plugin = {}, onLog }: HarnessOptions = {}): Harness {
	const settings = Settings.isolated(overrides);
	const notes: Note[] = [];
	const events: string[] = [];
	const waiters = new Set<Readonly<{ holds: () => boolean; resolve: () => void }>>();
	const changed = (): void => {
		for (const waiter of waiters)
			if (waiter.holds()) {
				waiters.delete(waiter);
				waiter.resolve();
			}
	};
	const clock = manualClock(changed);
	let current: TranslatorSettings = { ...DEFAULT_SETTINGS, ...plugin };
	let loading: Promise<TranslatorSettings> = Promise.resolve(current);
	const since = provider.requests.length;
	const ui = createNoOpUIContext(() => false);
	ui.notify = (message, level) => {
		notes.push({ message, level });
		changed();
	};
	const ctx = stubExtensionContext({
		cwd: "/tmp",
		modelRegistry: models.registry,
		setTimeout: clock.setTimeout,
		clearTimer: clock.clearTimer,
		ui,
	});
	let session: TranslatorSession | undefined;
	session = createSession(
		{
			settings,
			now: clock.now,
			log(event) {
				events.push(event);
				if (session !== undefined) onLog?.(event, session);
				changed();
			},
			readSettings() {
				loading = Promise.resolve(current);
				return loading;
			},
		},
		ctx,
	);
	open.push(session);
	const created = session;
	return {
		session: created,
		settings,
		ctx,
		clock,
		notes,
		count: (event) => events.filter((logged) => logged === event).length,
		changed,
		when(holds) {
			if (holds()) return Promise.resolve();
			const { promise, resolve } = Promise.withResolvers<void>();
			waiters.add({ holds, resolve });
			return promise;
		},
		async loaded() {
			await loading;
		},
		setPlugin(next) {
			current = { ...current, ...next };
		},
		box(contentIndex = 0, thinkingIndex = contentIndex) {
			let renders = 0;
			const context = (text: string): AssistantThinkingRenderContext => ({
				contentIndex,
				thinkingIndex,
				text,
				requestRender: () => {
					renders++;
					changed();
				},
			});
			return { draw: (text) => bodyOf(created.render(context(text))), renders: () => renders };
		},
		sources: () =>
			provider.requests
				.slice(since)
				.map((request) => promptSource(request))
				.filter((source) => source !== undefined),
	};
}

async function bound(options: Omit<HarnessOptions, "overrides"> = {}): Promise<Harness> {
	const h = harness({ ...options, overrides: BOUND });
	await h.loaded();
	return h;
}

function assistant(thinking: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "thinking", thinking }],
		api: "openai-completions",
		provider: SCRIPTED_PROVIDER,
		model: "main",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: 0,
	};
}

function thinkingDelta(raw: string, delta: string): MessageUpdateEvent {
	const partial = assistant(raw);
	return { type: "message_update", message: partial, assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta, partial } };
}

function thinkingEnd(raw: string, contentIndex = 0): MessageUpdateEvent {
	const partial = assistant(raw);
	return { type: "message_update", message: partial, assistantMessageEvent: { type: "thinking_end", contentIndex, content: raw, partial } };
}

function toolcallStart(contentIndex: number): MessageUpdateEvent {
	const partial = assistant("");
	return { type: "message_update", message: partial, assistantMessageEvent: { type: "toolcall_start", contentIndex, partial } };
}

function messageEnd(raw: string): MessageEndEvent {
	return { type: "message_end", message: assistant(raw) };
}

function streamBlock(h: Harness, raw: string): void {
	h.session.messageStart(h.ctx);
	h.session.messageUpdate(thinkingEnd(raw), h.ctx);
	h.session.messageEnd(messageEnd(raw), h.ctx);
}

async function backOff(h: Harness, lines: number): Promise<void> {
	for (const delay of [500, 2000, 6000]) {
		await h.when(() => h.clock.waiting().length === lines);
		assert.deepEqual(h.clock.waiting(), Array(lines).fill(delay));
		h.clock.advance(delay);
	}
}

test("a block's first draw dispatches its finished lines, and the next draw shows their translations", async () => {
	const h = await bound();
	h.session.messageStart(h.ctx);
	h.session.messageUpdate(thinkingDelta("First line is done.\nSecond line", "\nSecond line"), h.ctx);
	assert.equal(h.count("dispatch"), 0);
	const view = h.box();
	assert.equal(view.draw("First line is done.\nSecond line"), undefined);
	await h.when(() => view.renders() === 1);
	assert.deepEqual(h.sources(), ["First line is done."]);
	assert.equal(view.draw("First line is done.\nSecond line"), translated("First line is done."));
});

test("deltas dispatch at a newline, thinking_end flushes the last line, and message_end catches a block that never ended", async () => {
	const h = await bound();
	h.session.messageStart(h.ctx);
	h.session.messageUpdate(thinkingDelta("Alpha line here.", "Alpha line here."), h.ctx);
	const view = h.box();
	view.draw("Alpha line here.");
	await drain();
	assert.equal(h.count("dispatch"), 0);
	h.session.messageUpdate(thinkingDelta("Alpha line here.\nBeta line", "\nBeta line"), h.ctx);
	assert.equal(h.count("dispatch"), 1);
	h.session.messageUpdate(thinkingDelta("Alpha line here.\nBeta line grows", " grows"), h.ctx);
	assert.equal(h.count("dispatch"), 1);
	h.session.messageUpdate(thinkingEnd("Alpha line here.\nBeta line grows."), h.ctx);
	assert.equal(h.count("dispatch"), 2);
	await h.when(() => view.renders() === 2);
	assert.deepEqual(h.sources(), ["Alpha line here.", "Beta line grows."]);

	h.session.messageStart(h.ctx);
	h.session.messageUpdate(thinkingDelta("Gamma line done.\nDelta tail", "\nDelta tail"), h.ctx);
	const next = h.box();
	next.draw("Gamma line done.\nDelta tail");
	await drain();
	assert.equal(h.count("dispatch"), 3);
	h.session.messageEnd(messageEnd("Gamma line done.\nDelta tail without an end event."), h.ctx);
	assert.equal(h.count("dispatch"), 4);
	await h.when(() => next.renders() === 2);
	assert.deepEqual(h.sources().slice(2).sort(), ["Delta tail without an end event.", "Gamma line done."]);
});

test("an unbound role is announced once and sends nothing until the role is bound", async () => {
	const h = harness();
	await h.loaded();
	streamBlock(h, "One unbound line.");
	h.box().draw("One unbound line.");
	streamBlock(h, "Another unbound line.");
	h.box().draw("Another unbound line.");
	await drain();
	assert.equal(h.count("dispatch"), 0);
	assert.deepEqual(h.notes, [{ message: UNBOUND_NOTICE, level: "info" }]);

	cfgModelRoles.override(h.settings, BOUND.modelRoles);
	await h.when(() => h.count("done") === 2);
	assert.deepEqual(h.sources().sort(), ["Another unbound line.", "One unbound line."]);
	assert.equal(h.notes.length, 1);
});

test("a changed fallback chain re-dispatches drawn blocks, and turning prose-only off dispatches the code lines it reveals", async () => {
	const h = await bound();
	const raw = "Check the helper first.\n```\nconst value = compute();\n```\nThen run it.";
	streamBlock(h, raw);
	h.box().draw(shown(raw));
	await h.when(() => h.count("done") === 2);
	assert.deepEqual(h.sources().sort(), ["Check the helper first...", "Then run it."]);

	cfgRetryFallbackChains.override(h.settings, { [ROLE]: [`${SCRIPTED_PROVIDER}/translator-b`] });
	await h.when(() => h.count("done") === 4);
	assert.deepEqual(h.sources().slice(2).sort(), ["Check the helper first...", "Then run it."]);

	cfgProseOnlyThinking.override(h.settings, false);
	await h.when(() => h.count("done") === 5);
	assert.deepEqual(h.sources().slice(4), ["const value = compute();"]);
});

test("enabled: false translates nothing, stays silent even when unbound, and takes effect at the next agent start", async () => {
	const silent = harness({ plugin: { enabled: false } });
	await silent.loaded();
	streamBlock(silent, "Disabled line.");
	assert.equal(silent.box().draw("Disabled line."), undefined);
	await drain();
	assert.equal(silent.count("dispatch"), 0);
	assert.deepEqual(silent.notes, []);

	const h = await bound({ plugin: { enabled: false } });
	streamBlock(h, "Disabled line.");
	const view = h.box();
	assert.equal(view.draw("Disabled line."), undefined);
	await drain();
	assert.equal(h.count("dispatch"), 0);

	h.setPlugin({ enabled: true });
	h.session.agentStart(h.ctx);
	await h.loaded();
	await h.when(() => view.renders() === 2);
	assert.equal(view.draw("Disabled line."), translated("Disabled line."));

	h.setPlugin({ enabled: false });
	h.session.agentStart(h.ctx);
	await h.loaded();
	assert.equal(view.draw("Disabled line."), undefined);
	streamBlock(h, "Second disabled line.");
	assert.equal(h.box().draw("Second disabled line."), undefined);
	await drain();
	assert.equal(h.count("dispatch"), 1);
	assert.deepEqual(h.notes, []);
});

test("a failed line shows only in its own cell after the back-off, and each failing model set is announced once", async () => {
	script = (request) => {
		const source = promptSource(request) ?? "";
		return source.startsWith("Broken")
			? { kind: "error", status: 400, message: "translator rejected the line" }
			: translateEverything(request);
	};
	try {
		const h = await bound();
		const raw = "Good line.\nBroken line one.\nBroken line two.";
		streamBlock(h, raw);
		const view = h.box();
		view.draw(raw);
		await backOff(h, 2);
		await h.when(() => view.renders() === 3);
		const rows = (view.draw(raw) ?? "").split("\n\n");
		assert.equal(rows.length, 3);
		assert.equal(rows[0], translated("Good line."));
		for (const row of rows.slice(1)) assert.ok(row.startsWith("Translation failed: scripted/translator-a: 400 "), row);
		assert.equal(h.notes.length, 1);
		assert.equal(h.notes[0]?.level, "warning");
		assert.ok(h.notes[0]?.message.startsWith("Thinking translation failed: scripted/translator-a: 400 "));
		assert.ok(h.notes[0]?.message.includes("translator rejected the line"));

		cfgRetryFallbackChains.override(h.settings, { [ROLE]: [`${SCRIPTED_PROVIDER}/translator-b`] });
		await backOff(h, 2);
		await h.when(() => h.count("translateError") === 4);
		await drain();
		assert.equal(h.notes.length, 2);
		assert.match(h.notes[1]?.message ?? "", /^Thinking translation failed: scripted\/translator-a: 400 .*; scripted\/translator-b: 400 /);
	} finally {
		script = translateEverything;
	}
});

test("lateNotify reports finished rows their box never painted, coalescing within one message until a tool call starts", async () => {
	const h = await bound({ plugin: { lateNotify: true } });
	const lateRow = async (draw: () => Box): Promise<void> => {
		const view = draw();
		await h.when(() => view.renders() === 1);
		assert.deepEqual(h.clock.waiting(), [400]);
		h.clock.advance(399);
		assert.equal(h.clock.waiting().length, 1);
		h.clock.advance(1);
	};

	streamBlock(h, "Late line one.");
	await lateRow(() => {
		const view = h.box();
		view.draw("Late line one.");
		return view;
	});
	assert.deepEqual(h.notes, [{ message: `Thinking translation · Block 1\n${translated("Late line one.")}`, level: "info" }]);

	streamBlock(h, "Late line two.");
	await lateRow(() => {
		const view = h.box();
		view.draw("Late line two.");
		return view;
	});
	assert.equal(h.notes[1]?.message, `Thinking translation · Block 1\n${translated("Late line two.")}`);

	h.session.messageUpdate(thinkingEnd("Late line three.", 1), h.ctx);
	await lateRow(() => {
		const view = h.box(1);
		view.draw("Late line three.");
		return view;
	});
	assert.equal(
		h.notes[2]?.message,
		`Thinking translation · Block 1, Block 2\n${translated("Late line two.")}\n${translated("Late line three.")}`,
	);

	h.session.messageUpdate(toolcallStart(2), h.ctx);
	h.session.messageUpdate(thinkingEnd("Late line four.", 3), h.ctx);
	await lateRow(() => {
		const view = h.box(3, 2);
		view.draw("Late line four.");
		return view;
	});
	assert.equal(h.notes[3]?.message, `Thinking translation · Block 3\n${translated("Late line four.")}`);

	streamBlock(h, "Painted line.");
	const painted = h.box();
	painted.draw("Painted line.");
	await h.when(() => painted.renders() === 1);
	assert.equal(painted.draw("Painted line."), translated("Painted line."));
	h.clock.advance(400);
	assert.equal(h.notes.length, 4);
});

test("turning lateNotify off at an agent start drops rows still waiting for their notification", async () => {
	const h = await bound({ plugin: { lateNotify: true } });
	streamBlock(h, "Queued line.");
	h.box().draw("Queued line.");
	await h.when(() => h.clock.waiting().length === 1);
	h.setPlugin({ lateNotify: false });
	h.session.agentStart(h.ctx);
	await h.loaded();
	assert.deepEqual(h.clock.waiting(), []);
	h.clock.advance(1000);
	assert.deepEqual(h.notes, []);
});

test("message_start past 32 tracked blocks forgets the oldest, which is no longer translated on its first draw", async () => {
	const h = await bound();
	for (let index = 0; index <= 32; index++) streamBlock(h, `Tracked line number ${index}.`);
	h.session.messageStart(h.ctx);
	assert.equal(h.box().draw("Tracked line number 0."), undefined);
	await drain();
	assert.equal(h.count("dispatch"), 0);
	h.box().draw("Tracked line number 1.");
	await drain();
	assert.equal(h.count("dispatch"), 1);
	await h.when(() => h.count("done") === 1);
	assert.deepEqual(h.sources(), ["Tracked line number 1."]);
});

test("a translation or failure that settles after dispose neither redraws nor notifies", async () => {
	const settles: Readonly<Record<string, Reply | undefined>> = {
		done: undefined,
		translateError: { kind: "error", status: 400, message: "rejected after dispose" },
	};
	for (const [event, failure] of Object.entries(settles)) {
		script = (request) => failure ?? translateEverything(request);
		try {
			const h = await bound({
				plugin: { lateNotify: true },
				onLog: (logged, session) => {
					if (logged === event) session.dispose();
				},
			});
			streamBlock(h, "Settling line.");
			const view = h.box();
			view.draw("Settling line.");
			if (failure !== undefined) await backOff(h, 1);
			await h.when(() => h.count(event) === 1);
			await drain();
			assert.equal(view.renders(), 0, event);
			assert.deepEqual(h.clock.waiting(), [], event);
			assert.deepEqual(h.notes, [], event);
		} finally {
			script = translateEverything;
		}
	}
});

test("dispose cancels in-flight requests and back-off timers, stops settings listeners, and draws nothing afterwards", async () => {
	const h = await bound({ plugin: { lateNotify: true } });
	streamBlock(h, "Drawn line.");
	const drawn = h.box();
	drawn.draw("Drawn line.");
	await h.when(() => h.clock.waiting().length === 1);

	let opened = false;
	let cancelled = false;
	script = (request) => {
		if (promptSource(request) !== "Held line.") return { kind: "error", status: 400, message: "rejected" };
		return {
			kind: "hold",
			deltas: ["半句"],
			opened: () => {
				opened = true;
				h.changed();
			},
			cancelled: () => {
				cancelled = true;
				h.changed();
			},
		};
	};
	try {
		streamBlock(h, "Held line.\nRetried line.");
		const pending = h.box();
		pending.draw("Held line.\nRetried line.");
		await h.when(() => opened && h.clock.waiting().length === 2);
		assert.deepEqual(h.clock.waiting(), [400, 500]);
		const sent = provider.requests.length;

		h.session.dispose();
		assert.deepEqual(h.clock.waiting(), []);
		await h.when(() => cancelled);
		h.clock.advance(10_000);
		await drain();
		assert.equal(provider.requests.length, sent);
		assert.equal(pending.renders(), 0);
		assert.equal(drawn.renders(), 1);
		assert.deepEqual(h.notes, []);

		const { promise: heard, resolve } = Promise.withResolvers<void>();
		const stop = cfgModelRoles.listen(h.settings, () => resolve());
		cfgModelRoles.override(h.settings, { [ROLE]: `${SCRIPTED_PROVIDER}/translator-b` });
		await heard;
		stop();
		assert.equal(h.count("activate"), 1);
		assert.equal(drawn.renders(), 1);
		assert.equal(h.box().draw("Drawn line."), undefined);
	} finally {
		script = translateEverything;
	}
});

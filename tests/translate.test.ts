import assert from "node:assert/strict";
import test, { after } from "node:test";
import { Settings } from "@oh-my-pi/pi-coding-agent";
import { LANGUAGE_ENV } from "../omomp-shared/i18n.ts";
import { SCRIPTED_PROVIDER } from "../omomp-shared/omp-trace.ts";
import type { Candidate } from "../src/role.ts";
import { type TranslateDeps, type TranslationOutcome, translateLine } from "../src/translate.ts";
import { localModels, type ProviderRequest, type Reply, startFaultProvider } from "./support/fault-provider.ts";

process.env[LANGUAGE_ENV] = "en";

const SOURCE = "Let me check the session settings before wiring the renderer.";
const SECOND_TRANSLATION = "让我先检查会话设置，再接上渲染器。";
const LOCAL_AUTH = { apiKey: "fault-provider" };

let script: (request: ProviderRequest) => Reply = () => ({ kind: "text", text: SECOND_TRANSLATION });
const provider = startFaultProvider((request) => script(request));
const models = await localModels(
	provider.baseUrl,
	[
		{ id: "first", reasoning: false },
		{ id: "second", reasoning: false },
	],
	Settings.isolated(),
);

after(async () => {
	await models.dispose();
	await provider.stop();
});

function candidate(id: string): Candidate {
	const model = models.registry.find(SCRIPTED_PROVIDER, id);
	assert.ok(model, `${SCRIPTED_PROVIDER}/${id} is in the local models.yml`);
	return { model, reasoning: {} };
}

const CHAIN = [candidate("first"), candidate("second")];

type Run = Readonly<{ outcome: TranslationOutcome | undefined; called: readonly string[]; slept: readonly number[]; resolved: number }>;

type RunOptions = Partial<Pick<TranslateDeps, "auth" | "sleep">> &
	Readonly<{ chains?: readonly (readonly Candidate[])[]; controller?: AbortController; onResolve?: () => void }>;

async function run(options: RunOptions = {}): Promise<Run> {
	const controller = options.controller ?? new AbortController();
	const before = provider.requests.length;
	const slept: number[] = [];
	let resolved = 0;
	const deps: TranslateDeps = {
		async resolveChain() {
			const chains = options.chains ?? [CHAIN];
			const chain = chains[Math.min(resolved, chains.length - 1)] ?? [];
			resolved++;
			options.onResolve?.();
			return chain;
		},
		auth: options.auth ?? (async () => LOCAL_AUTH),
		sleep:
			options.sleep ??
			(async (ms) => {
				slept.push(ms);
				return true;
			}),
		log: () => undefined,
	};
	const outcome = await translateLine(SOURCE, "Simplified Chinese", deps, controller.signal);
	return { outcome, called: provider.requests.slice(before).map((request) => request.model), slept, resolved };
}

test("a model that errors, answers with empty text or echoes the prompt marker hands the line to the next model", async () => {
	const failures: Readonly<Record<string, Reply>> = {
		"http error": { kind: "error", status: 400, message: "first model is unavailable" },
		"empty text": { kind: "text", text: "  \n " },
		"prompt marker echo": { kind: "deltas", deltas: ["这一行的译文 SOURCE_TE", "XT_BEGIN\nLet me check"] },
	};
	for (const [label, failure] of Object.entries(failures)) {
		script = (request) => (request.model === "first" ? failure : { kind: "text", text: SECOND_TRANSLATION });
		const before = provider.requests.length;
		const { outcome, called, slept } = await run();
		assert.deepEqual(outcome, { status: "done", translation: SECOND_TRANSLATION }, label);
		assert.deepEqual(called, ["first", "second"], label);
		assert.deepEqual(slept, [], label);
		const sent = provider.requests[before + 1]?.body ?? "";
		assert.ok(sent.includes(SOURCE) && sent.includes("into Simplified Chinese"), label);
	}
});

test("a credentials failure skips only that model, and is named in the final error once every round fails", async () => {
	script = () => ({ kind: "text", text: SECOND_TRANSLATION });
	const firstLocked = await run({
		auth: async (model) => {
			if (model.id === "first") throw new Error("keychain locked");
			return LOCAL_AUTH;
		},
	});
	assert.deepEqual(firstLocked.outcome, { status: "done", translation: SECOND_TRANSLATION });
	assert.deepEqual(firstLocked.called, ["second"]);

	const allLocked = await run({
		auth: async () => {
			throw new Error("keychain locked");
		},
	});
	assert.deepEqual(allLocked.outcome, {
		status: "error",
		error:
			"scripted/first: Failed to get translator model credentials: keychain locked; scripted/second: Failed to get translator model credentials: keychain locked",
		models: ["scripted/first", "scripted/second"],
	});
	assert.deepEqual(allLocked.called, []);
	assert.deepEqual(allLocked.slept, [500, 2000, 6000]);
});

test("when every model fails each round, the line backs off 500, 2000 and 6000 ms and reports the last round's errors", async () => {
	script = (request) => ({ kind: "error", status: 400, message: `${request.model} rejected the request` });
	const { outcome, called, slept, resolved } = await run();
	assert.equal(outcome?.status, "error");
	assert.ok(outcome?.status === "error");
	assert.deepEqual(outcome.models, ["scripted/first", "scripted/second"]);
	assert.match(outcome.error, /^scripted\/first: .*first rejected the request.*; scripted\/second: .*second rejected the request/);
	assert.deepEqual(slept, [500, 2000, 6000]);
	assert.equal(resolved, 4);
	assert.deepEqual(called, ["first", "second", "first", "second", "first", "second", "first", "second"]);
});

test("an empty role chain fails the round and is resolved again on the next one", async () => {
	script = () => ({ kind: "text", text: SECOND_TRANSLATION });
	const recovered = await run({ chains: [[], [candidate("second")]] });
	assert.deepEqual(recovered.outcome, { status: "done", translation: SECOND_TRANSLATION });
	assert.deepEqual(recovered.slept, [500]);
	assert.equal(recovered.resolved, 2);
	assert.deepEqual(recovered.called, ["second"]);

	const unbound = await run({ chains: [[]] });
	assert.deepEqual(unbound.outcome, { status: "error", error: "no model of the translator role is available", models: [] });
	assert.deepEqual(unbound.slept, [500, 2000, 6000]);
	assert.equal(unbound.resolved, 4);
	assert.deepEqual(unbound.called, []);
});

test("a cancelled line returns nothing and asks no further model, wherever the cancel lands", async () => {
	const cases: Readonly<Record<string, (controller: AbortController) => RunOptions>> = {
		"before the call": (controller) => {
			controller.abort();
			return { controller };
		},
		"while the chain resolves": (controller) => ({ controller, onResolve: () => controller.abort() }),
		"while credentials load": (controller) => ({
			controller,
			auth: async () => {
				controller.abort();
				return LOCAL_AUTH;
			},
		}),
		"while backing off": (controller) => ({
			controller,
			sleep: async () => {
				controller.abort();
				return false;
			},
		}),
	};
	script = () => ({ kind: "error", status: 400, message: "rejected" });
	const expectedCalls: Readonly<Record<string, readonly string[]>> = {
		"before the call": [],
		"while the chain resolves": [],
		"while credentials load": [],
		"while backing off": ["first", "second"],
	};
	for (const [label, options] of Object.entries(cases)) {
		const { outcome, called } = await run(options(new AbortController()));
		assert.equal(outcome, undefined, label);
		assert.deepEqual(called, expectedCalls[label], label);
	}

	const streaming = new AbortController();
	script = (request) =>
		request.model === "first"
			? { kind: "hold", deltas: ["半句译文"], opened: () => streaming.abort(), cancelled: () => undefined }
			: { kind: "text", text: SECOND_TRANSLATION };
	const midStream = await run({ controller: streaming });
	assert.equal(midStream.outcome, undefined);
	assert.deepEqual(midStream.called, ["first"]);
});

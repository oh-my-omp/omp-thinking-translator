import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import type { Api, AssistantMessageEvent, Context, Model, SimpleStreamOptions, streamSimple } from "@oh-my-pi/pi-ai";
import * as piAi from "@oh-my-pi/pi-ai";
import {
	type AssistantThinkingRenderContext,
	type ExtensionAPI,
	type ExtensionCommandContext,
	type ExtensionContext,
	type MessageEndEvent,
	type MessageUpdateEvent,
	Settings,
} from "@oh-my-pi/pi-coding-agent";
import type { ResolvedRequestAuth } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import * as modelRegistry from "@oh-my-pi/pi-coding-agent/config/model-registry";
import * as modelResolver from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import * as modelRoles from "@oh-my-pi/pi-coding-agent/config/model-roles";
import * as modelSettings from "@oh-my-pi/pi-coding-agent/config/model-settings";
import { ExtensionRuntime, loadExtensionFromFactory, loadExtensions } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import * as pluginLoader from "@oh-my-pi/pi-coding-agent/extensibility/plugins/loader";
import * as modeSettings from "@oh-my-pi/pi-coding-agent/modes/settings";
import * as sessionSettings from "@oh-my-pi/pi-coding-agent/session/settings";
import * as thinkingDisplay from "@oh-my-pi/pi-coding-agent/session/transcript/thinking-display";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import type { JSXNode } from "@oh-my-pi/pi-tui";
import * as piTui from "@oh-my-pi/pi-tui";
import * as tuiMarkdown from "@oh-my-pi/pi-tui/text/markdown/index";
import * as tuiWidth from "@oh-my-pi/pi-tui/text/width";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import * as piUtils from "@oh-my-pi/pi-utils";
import { describeProbeGaps, type MemberKind, probeMembers } from "../omomp-shared/host-probe.ts";

type Holds<A, B> = [A] extends [B] ? true : false;

function holds<T extends true>(): T | undefined {
	return undefined;
}

type ProbeTarget = Readonly<{ owner: string; target: object; members: Readonly<Record<string, MemberKind>> }>;

const REPOSITORY = path.resolve(import.meta.dir, "..");
const SETTING_HANDLE: Readonly<Record<string, MemberKind>> = { get: "function", listen: "function" };

const HOST_TARGETS: readonly ProbeTarget[] = [
	{ owner: "@oh-my-pi/pi-ai", target: piAi, members: { streamSimple: "function" } },
	{ owner: "@oh-my-pi/pi-coding-agent/config/model-resolver", target: modelResolver, members: { resolveRoleChain: "function" } },
	{ owner: "@oh-my-pi/pi-coding-agent/config/model-roles", target: modelRoles, members: { roleCandidatePool: "function" } },
	{ owner: "@oh-my-pi/pi-coding-agent/config/model-settings", target: modelSettings, members: { cfgModelRoles: "object" } },
	{ owner: "cfgModelRoles", target: modelSettings.cfgModelRoles, members: SETTING_HANDLE },
	{ owner: "@oh-my-pi/pi-coding-agent/modes/settings", target: modeSettings, members: { cfgTuiTight: "object" } },
	{ owner: "cfgTuiTight", target: modeSettings.cfgTuiTight, members: SETTING_HANDLE },
	{
		owner: "@oh-my-pi/pi-coding-agent/session/settings",
		target: sessionSettings,
		members: { cfgExpandThinkingBlocks: "object", cfgProseOnlyThinking: "object", cfgRetryFallbackChains: "object" },
	},
	{ owner: "cfgExpandThinkingBlocks", target: sessionSettings.cfgExpandThinkingBlocks, members: SETTING_HANDLE },
	{ owner: "cfgProseOnlyThinking", target: sessionSettings.cfgProseOnlyThinking, members: SETTING_HANDLE },
	{ owner: "cfgRetryFallbackChains", target: sessionSettings.cfgRetryFallbackChains, members: SETTING_HANDLE },
	{
		owner: "@oh-my-pi/pi-coding-agent/extensibility/plugins/loader",
		target: pluginLoader,
		members: { getPluginSettings: "function" },
	},
	{
		owner: "@oh-my-pi/pi-coding-agent/session/transcript/thinking-display",
		target: thinkingDisplay,
		members: { formatThinkingForDisplay: "function" },
	},
	{
		owner: "ModelRegistry.prototype",
		target: modelRegistry.ModelRegistry.prototype,
		members: { getApiKeyAndHeaders: "function", refreshDiscoverableProviders: "function" },
	},
	{ owner: "Settings.prototype", target: Settings.prototype, members: { getModelRole: "function" } },
	{ owner: "@oh-my-pi/pi-tui", target: piTui, members: { jsx: "function", nativeRendering: "function", signal: "function" } },
	{ owner: "@oh-my-pi/pi-tui/text/markdown/index", target: tuiMarkdown, members: { renderMarkdownFrame: "function" } },
	{ owner: "@oh-my-pi/pi-tui/text/width", target: tuiWidth, members: { replaceTabs: "function" } },
	{ owner: "@oh-my-pi/pi-utils", target: piUtils, members: { sanitizeText: "function" } },
];

async function extensionApi(): Promise<ExtensionAPI> {
	const { promise, resolve } = Promise.withResolvers<ExtensionAPI>();
	await loadExtensionFromFactory(resolve, REPOSITORY, new EventBus(), new ExtensionRuntime(), "host-internals-probe");
	return promise;
}

async function apiTargets(): Promise<ProbeTarget[]> {
	const api = await extensionApi();
	return [
		{
			owner: "ExtensionAPI",
			target: api,
			members: {
				registerAssistantThinkingRenderer: "function",
				registerCommand: "function",
				on: "function",
				logger: "object",
				pi: "object",
			},
		},
		{ owner: "ExtensionAPI.logger", target: api.logger, members: { debug: "function", warn: "function" } },
		{ owner: "ExtensionAPI.pi", target: api.pi, members: { settings: "object", Settings: "function" } },
	];
}

function gapsOf(owner: string, target: object, members: Readonly<Record<string, MemberKind>>): string {
	return describeProbeGaps(owner, probeMembers(target, members));
}

function replacing(target: object, member: string, value: unknown): object {
	return new Proxy(target, { get: (real, key, receiver) => (key === member ? value : Reflect.get(real, key, receiver)) });
}

test("every host module, instance and member the production code reaches exists in the installed omp", async () => {
	const gaps: string[] = [];
	for (const { owner, target, members } of [...HOST_TARGETS, ...(await apiTargets())]) {
		const found = gapsOf(owner, target, members);
		if (found !== "") gaps.push(found);
	}
	assert.deepEqual(gaps, []);
});

test("a host member that goes missing or changes kind fails the probe by name", async () => {
	for (const { owner, target, members } of [...HOST_TARGETS, ...(await apiTargets())]) {
		for (const [member, kind] of Object.entries(members)) {
			assert.equal(gapsOf(owner, replacing(target, member, undefined), members), `${owner}.${member}: expected ${kind}, found undefined`);
			const drifted = kind === "string" ? 0 : "drifted";
			assert.equal(
				gapsOf(owner, replacing(target, member, drifted), members),
				`${owner}.${member}: expected ${kind}, found ${typeof drifted}`,
			);
		}
	}
});

test("the real host loader binds the plugin's thinking renderer and status command", async () => {
	const { extensions, errors } = await loadExtensions([path.join(REPOSITORY, "index.ts")], REPOSITORY);
	assert.deepEqual(errors, []);
	const [extension] = extensions;
	assert.ok(extension);
	assert.equal(extension.assistantThinkingRenderers.length, 1);
	assert.deepEqual([...extension.commands.keys()], ["thinking-translator"]);
});

test("the host types the plugin is written against keep the shapes it relies on", () => {
	type Renderer = Parameters<ExtensionAPI["registerAssistantThinkingRenderer"]>[0];
	type Notify = ExtensionContext["ui"]["notify"];
	type Registry = ExtensionContext["modelRegistry"];
	type TextDelta = Extract<AssistantMessageEvent, { type: "text_delta" }>;
	type StreamError = Extract<AssistantMessageEvent, { type: "error" }>;
	type ThinkingDelta = Extract<AssistantMessageEvent, { type: "thinking_delta" }>;
	type ThinkingEnd = Extract<AssistantMessageEvent, { type: "thinking_end" }>;
	const contracts = [
		holds<Holds<(context: AssistantThinkingRenderContext, theme: Theme) => JSXNode | undefined, Renderer>>(),
		holds<Holds<AssistantThinkingRenderContext, { contentIndex: number; thinkingIndex: number; text: string; requestRender(): void }>>(),
		holds<Holds<ExtensionAPI["pi"]["settings"], Settings>>(),
		holds<Holds<[string], Parameters<Settings["getModelRole"]>>>(),
		holds<Holds<ReturnType<Settings["getModelRole"]>, string | undefined>>(),
		holds<
			Holds<
				[string, { description: string; handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> }],
				Parameters<ExtensionAPI["registerCommand"]>
			>
		>(),
		holds<Holds<MessageUpdateEvent["assistantMessageEvent"], AssistantMessageEvent>>(),
		holds<Holds<ThinkingDelta, { contentIndex: number; delta: string; partial: { content: readonly unknown[] } }>>(),
		holds<Holds<ThinkingEnd, { contentIndex: number; content: string }>>(),
		holds<Holds<"toolcall_start", AssistantMessageEvent["type"]>>(),
		holds<Holds<MessageEndEvent["message"]["role"], string>>(),
		holds<Holds<[string, Record<string, unknown>], Parameters<ExtensionAPI["logger"]["debug"]>>>(),
		holds<Holds<[Model<Api>], Parameters<Registry["getApiKeyAndHeaders"]>>>(),
		holds<Holds<Awaited<ReturnType<Registry["getApiKeyAndHeaders"]>>, ResolvedRequestAuth>>(),
		holds<Holds<ResolvedRequestAuth, { ok: true; apiKey?: string; headers?: Record<string, string> } | { ok: false; error: string }>>(),
		holds<Holds<[string[], "online"], Parameters<Registry["refreshDiscoverableProviders"]>>>(),
		holds<Holds<[string, "info" | "warning"], Parameters<Notify>>>(),
		holds<Holds<[() => void, number], Parameters<ExtensionContext["setTimeout"]>>>(),
		holds<Holds<ReturnType<ExtensionContext["setTimeout"]>, Timer>>(),
		holds<Holds<[Timer], Parameters<ExtensionContext["clearTimer"]>>>(),
		holds<Holds<[Model<Api>, Context, SimpleStreamOptions], Parameters<typeof streamSimple<Api>>>>(),
		holds<Holds<"reasoning" | "disableReasoning" | "apiKey" | "headers" | "maxTokens" | "signal", keyof SimpleStreamOptions>>(),
		holds<Holds<ReturnType<typeof streamSimple<Api>>, AsyncIterable<AssistantMessageEvent>>>(),
		holds<Holds<TextDelta, { delta: string }>>(),
		holds<Holds<StreamError, { reason: string; error: { errorMessage?: string } }>>(),
		holds<Holds<Model<Api>, { provider: string; id: string }>>(),
	];
	assert.equal(contracts.length, 26);
});

test("the type contract rejects drifted host shapes", () => {
	const drifted = [
		// @ts-expect-error a renderer that receives a string instead of the render context
		holds<Holds<(context: string) => JSXNode | undefined, Parameters<ExtensionAPI["registerAssistantThinkingRenderer"]>[0]>>(),
		// @ts-expect-error settings without a model role reader
		holds<Holds<{ getModelRole?: undefined }, Pick<Settings, "getModelRole">>>(),
		// @ts-expect-error a notify level the host does not accept
		holds<Holds<[string, "fatal"], Parameters<ExtensionContext["ui"]["notify"]>>>(),
		// @ts-expect-error a timer API that takes the delay first
		holds<Holds<[number, () => void], Parameters<ExtensionContext["setTimeout"]>>>(),
		// @ts-expect-error request auth that may succeed without saying so
		holds<Holds<{ apiKey?: string }, ResolvedRequestAuth>>(),
		// @ts-expect-error stream options missing the abort signal
		holds<Holds<"signal" | "timeoutSignal", keyof SimpleStreamOptions>>(),
	];
	assert.equal(drifted.length, 6);
});

import { Buffer } from "node:buffer";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "@oh-my-pi/omptype/zod";

export type JsonValue = string | number | boolean | null | readonly JsonValue[] | { readonly [key: string]: JsonValue };

export type JsonObject = { readonly [key: string]: JsonValue };

export type ScriptedCall = { readonly name: string; readonly arguments: JsonObject };

export type ScriptedTurn = { readonly text?: string; readonly thinking?: string; readonly calls?: readonly ScriptedCall[] };

export type ProviderRequest = {
	readonly index: number;
	readonly model: string;
	readonly stream: boolean;
	readonly messages: readonly unknown[];
	readonly tools: readonly unknown[];
	readonly toolNames: readonly string[];
	readonly body: string;
};

export type Reply = { readonly kind: "scripted"; readonly turn: ScriptedTurn } | { readonly kind: "unscripted" };

export type ServedRequest = ProviderRequest & { readonly reply: Reply };

export type ProviderScript =
	| { readonly kind: "by-model"; readonly turns: Readonly<Record<string, readonly ScriptedTurn[]>> }
	| { readonly kind: "dynamic"; readonly reply: (request: ProviderRequest) => ScriptedTurn | undefined };

export type ScriptedProvider = {
	readonly baseUrl: string;
	readonly observeUrl: string;
	readonly requests: readonly ServedRequest[];
	readonly observations: readonly unknown[];
	stop(): Promise<void>;
};

export type ScriptedModel = { readonly id: string; readonly reasoning?: boolean };

type ModelEntry = {
	readonly id: string;
	readonly name: string;
	readonly reasoning: boolean;
	readonly input: readonly ["text"];
	readonly contextWindow: number;
	readonly maxTokens: number;
	readonly cost: { readonly input: 0; readonly output: 0; readonly cacheRead: 0; readonly cacheWrite: 0 };
	readonly compat: { readonly supportsDeveloperRole: false; readonly supportsReasoningEffort: false; readonly thinkingFormat: "openai" };
};

export type ModelsConfig = {
	readonly providers: {
		readonly scripted: {
			readonly baseUrl: string;
			readonly api: "openai-completions";
			readonly auth: "none";
			readonly authHeader: false;
			readonly models: readonly ModelEntry[];
		};
	};
};

export type RpcFrame = { readonly type: string; readonly [key: string]: unknown };

export type AgentFile = { readonly name: string; readonly markdown: string };

export type OmpStep = {
	readonly prompt: string;
	readonly before?: () => void | Promise<void>;
	readonly settled?: (frames: readonly RpcFrame[]) => boolean;
};

export type OmpRunSpec = {
	readonly omp: string;
	readonly modelsYaml: string;
	readonly model: string;
	readonly extensions: readonly string[];
	readonly steps: readonly OmpStep[];
	readonly timeoutMs: number;
	readonly config?: JsonObject;
	readonly agents?: readonly AgentFile[];
	readonly cwd?: string;
	readonly env?: Readonly<Record<string, string>>;
};

export type RunOutcome =
	| { readonly kind: "settled" }
	| { readonly kind: "not-ready" }
	| { readonly kind: "unsettled"; readonly step: number };

export type ExitOutcome = { readonly kind: "exited"; readonly code: number } | { readonly kind: "killed" };

export type OmpRun = {
	readonly outcome: RunOutcome;
	readonly exit: ExitOutcome;
	readonly frames: readonly RpcFrame[];
	readonly strayLines: readonly string[];
	readonly stderr: string;
};

export type WireMessage = { readonly role: string; readonly text: string };

export type PrefixViolation =
	| { readonly kind: "tools-changed"; readonly request: number }
	| {
			readonly kind: "message-changed";
			readonly request: number;
			readonly message: number;
			readonly before: string;
			readonly after: string;
	  };

export const SCRIPTED_PROVIDER = "scripted";
export const UNSCRIPTED_TEXT = "ok";

const OBSERVE_PATH = "/observe";
const TEMP_ROOT = "/tmp";
const EXIT_GRACE_MS = 10_000;
const BASE_CONFIG: JsonObject = {
	skills: { enabled: false },
	startup: { showSplash: false, setupWizard: false },
	models: { noSpotlight: true },
};
const USAGE = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };

const CompletionRequestSchema = z.object({
	model: z.string(),
	stream: z.boolean().optional(),
	messages: z.array(z.unknown()),
	tools: z.array(z.unknown()).optional(),
});

const ToolNameSchema = z.object({ function: z.object({ name: z.string() }) });

const WireMessageSchema = z.object({
	role: z.string(),
	content: z.union([z.string(), z.array(z.object({ type: z.string(), text: z.string().optional() })), z.null()]).optional(),
});

const RpcFrameSchema = z.object({ type: z.string() }).passthrough();

const RpcChunkSchema = z.object({
	type: z.literal("rpc_chunk"),
	chunkId: z.string(),
	index: z.number(),
	count: z.number(),
	data: z.string(),
});

function streamOf(model: string, turn: ScriptedTurn, prefix: string): string {
	const chunk = (delta: JsonObject, finish: "tool_calls" | "stop" | null): JsonObject => ({
		id: `chatcmpl-${prefix}`,
		object: "chat.completion.chunk",
		created: 0,
		model,
		choices: [{ index: 0, delta, finish_reason: finish }],
	});
	const calls = turn.calls ?? [];
	const chunks: JsonObject[] = [chunk({ role: "assistant", content: "" }, null)];
	if (turn.thinking !== undefined && turn.thinking !== "") chunks.push(chunk({ reasoning_content: turn.thinking }, null));
	if (turn.text !== undefined && turn.text !== "") chunks.push(chunk({ content: turn.text }, null));
	for (const [index, call] of calls.entries()) {
		const wire = {
			index,
			id: `${prefix}_${index}`,
			type: "function",
			function: { name: call.name, arguments: JSON.stringify(call.arguments) },
		};
		chunks.push(chunk({ tool_calls: [wire] }, null));
	}
	chunks.push({ ...chunk({}, calls.length > 0 ? "tool_calls" : "stop"), usage: USAGE });
	return `${chunks.map((part) => `data: ${JSON.stringify(part)}\n\n`).join("")}data: [DONE]\n\n`;
}

function completionOf(model: string, turn: ScriptedTurn, prefix: string): JsonObject {
	const calls = (turn.calls ?? []).map((call, index) => ({
		id: `${prefix}_${index}`,
		type: "function",
		function: { name: call.name, arguments: JSON.stringify(call.arguments) },
	}));
	return {
		id: `chatcmpl-${prefix}`,
		object: "chat.completion",
		created: 0,
		model,
		choices: [
			{
				index: 0,
				message: {
					role: "assistant",
					content: turn.text ?? "",
					...(turn.thinking === undefined ? {} : { reasoning_content: turn.thinking }),
					...(calls.length > 0 ? { tool_calls: calls } : {}),
				},
				finish_reason: calls.length > 0 ? "tool_calls" : "stop",
			},
		],
		usage: USAGE,
	};
}

function scriptedTurn(script: ProviderScript, queues: Map<string, ScriptedTurn[]>, request: ProviderRequest): ScriptedTurn | undefined {
	switch (script.kind) {
		case "by-model":
			return queues.get(request.model)?.shift();
		case "dynamic":
			return script.reply(request);
	}
}

export function startScriptedProvider(script: ProviderScript): ScriptedProvider {
	const queues = new Map<string, ScriptedTurn[]>(
		script.kind === "by-model" ? Object.entries(script.turns).map(([model, turns]) => [model, [...turns]]) : [],
	);
	const requests: ServedRequest[] = [];
	const observations: unknown[] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const pathname = new URL(request.url).pathname;
			if (request.method !== "POST") return new Response("not served by the scripted provider", { status: 404 });
			const body = await request.text();
			if (pathname === OBSERVE_PATH) {
				observations.push(JSON.parse(body));
				return new Response(null, { status: 204 });
			}
			if (!pathname.endsWith("/chat/completions")) return new Response("not served by the scripted provider", { status: 404 });
			const parsed = CompletionRequestSchema.safeParse(JSON.parse(body));
			if (!parsed.success) return Response.json({ error: { message: parsed.error.message } }, { status: 400 });
			const tools = parsed.data.tools ?? [];
			const served: ProviderRequest = {
				index: requests.length + 1,
				model: parsed.data.model,
				stream: parsed.data.stream === true,
				messages: parsed.data.messages,
				tools,
				toolNames: tools.flatMap((tool) => {
					const named = ToolNameSchema.safeParse(tool);
					return named.success ? [named.data.function.name] : [];
				}),
				body,
			};
			const turn = scriptedTurn(script, queues, served);
			requests.push({ ...served, reply: turn === undefined ? { kind: "unscripted" } : { kind: "scripted", turn } });
			const answer = turn ?? { text: UNSCRIPTED_TEXT };
			const prefix = `call_${served.index}`;
			if (!served.stream) return Response.json(completionOf(served.model, answer, prefix));
			return new Response(streamOf(served.model, answer, prefix), {
				headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
			});
		},
	});
	const origin = `http://127.0.0.1:${server.port}`;
	return {
		baseUrl: `${origin}/v1`,
		observeUrl: `${origin}${OBSERVE_PATH}`,
		requests,
		observations,
		stop: () => server.stop(true),
	};
}

export function modelsConfig(baseUrl: string, models: readonly ScriptedModel[]): ModelsConfig {
	return {
		providers: {
			scripted: {
				baseUrl,
				api: "openai-completions",
				auth: "none",
				authHeader: false,
				models: models.map((model) => ({
					id: model.id,
					name: model.id,
					reasoning: model.reasoning ?? false,
					input: ["text"],
					contextWindow: 200_000,
					maxTokens: 8_192,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					compat: { supportsDeveloperRole: false, supportsReasoningEffort: false, thinkingFormat: "openai" },
				})),
			},
		},
	};
}

export function modelsYaml(baseUrl: string, models: readonly ScriptedModel[]): string {
	return `${JSON.stringify(modelsConfig(baseUrl, models), null, 2)}\n`;
}

function frameReader(stdout: ReadableStream<Uint8Array>, frames: RpcFrame[], strayLines: string[], onFrame: () => void): Promise<void> {
	const chunks = new Map<string, string[]>();
	const accept = (value: unknown): void => {
		const chunk = RpcChunkSchema.safeParse(value);
		if (chunk.success) {
			const parts = chunks.get(chunk.data.chunkId) ?? [];
			parts[chunk.data.index] = chunk.data.data;
			chunks.set(chunk.data.chunkId, parts);
			if (parts.filter((part) => part !== undefined).length < chunk.data.count) return;
			chunks.delete(chunk.data.chunkId);
			accept(JSON.parse(Buffer.concat(parts.map((part) => Buffer.from(part, "base64"))).toString("utf8")));
			return;
		}
		const frame = RpcFrameSchema.safeParse(value);
		if (frame.success) frames.push(frame.data);
		else strayLines.push(JSON.stringify(value));
	};
	const line = (text: string): void => {
		if (text.trim() === "") return;
		try {
			accept(JSON.parse(text));
		} catch {
			strayLines.push(text);
		}
	};
	return (async () => {
		const decoder = new TextDecoder();
		let buffer = "";
		for await (const part of stdout) {
			buffer += decoder.decode(part, { stream: true });
			for (let newline = buffer.indexOf("\n"); newline >= 0; newline = buffer.indexOf("\n")) {
				line(buffer.slice(0, newline));
				buffer = buffer.slice(newline + 1);
			}
			onFrame();
		}
		line(buffer + decoder.decode());
		onFrame();
	})();
}

export async function runOmpRpc(spec: OmpRunSpec): Promise<OmpRun> {
	const root = mkdtempSync(path.join(TEMP_ROOT, "omp-trace-"));
	const home = path.join(root, "home");
	const agentDir = path.join(home, ".omp", "agent");
	const agents = path.join(agentDir, "agents");
	const sessions = path.join(root, "sessions");
	const cwd = spec.cwd ?? path.join(root, "work");
	for (const dir of [agents, sessions, cwd]) mkdirSync(dir, { recursive: true });
	writeFileSync(path.join(agentDir, "models.yml"), spec.modelsYaml);
	writeFileSync(path.join(agentDir, "config.yml"), `${JSON.stringify({ ...BASE_CONFIG, ...spec.config }, null, 2)}\n`);
	for (const agent of spec.agents ?? []) writeFileSync(path.join(agents, `${agent.name}.md`), agent.markdown);
	const child = Bun.spawn(
		[
			spec.omp,
			"--mode",
			"rpc",
			"--no-extensions",
			...spec.extensions.flatMap((extension) => ["-e", extension]),
			"--no-title",
			"--session-dir",
			sessions,
			"--model",
			spec.model,
		],
		{
			cwd,
			env: {
				PATH: process.env.PATH ?? "",
				OMOMP_LANG: "en",
				...spec.env,
				HOME: home,
				PI_CODING_AGENT_DIR: agentDir,
				OMP_DAEMON_DIR: path.join(agentDir, "daemon"),
			},
			stdin: "pipe",
			stdout: "pipe",
			stderr: "pipe",
		},
	);
	const stderr = new Response(child.stderr).text();
	const frames: RpcFrame[] = [];
	const strayLines: string[] = [];
	const watchers = new Set<() => void>();
	const until = (test: (seen: readonly RpcFrame[]) => boolean): Promise<boolean> => {
		if (test(frames)) return Promise.resolve(true);
		const { promise, resolve } = Promise.withResolvers<boolean>();
		const check = (): void => {
			if (!test(frames)) return;
			clearTimeout(timer);
			watchers.delete(check);
			resolve(true);
		};
		const timer = setTimeout(() => {
			watchers.delete(check);
			resolve(false);
		}, spec.timeoutMs);
		watchers.add(check);
		return promise;
	};
	const reader = frameReader(child.stdout, frames, strayLines, () => {
		for (const watcher of [...watchers]) watcher();
	});
	try {
		let outcome: RunOutcome = { kind: "settled" };
		if (!(await until((seen) => seen.some((frame) => frame.type === "ready")))) outcome = { kind: "not-ready" };
		else {
			for (const [index, step] of spec.steps.entries()) {
				await step.before?.();
				const id = `omp-trace-${index}`;
				child.stdin.write(`${JSON.stringify({ id, type: "prompt", message: step.prompt })}\n`);
				child.stdin.flush();
				const settled = step.settled ?? ((seen) => seen.some((frame) => frame.type === "prompt_result" && frame.id === id));
				if (await until(settled)) continue;
				outcome = { kind: "unsettled", step: index };
				break;
			}
		}
		child.stdin.end();
		const grace = Promise.withResolvers<undefined>();
		const timer = setTimeout(() => grace.resolve(undefined), EXIT_GRACE_MS);
		const code = await Promise.race([child.exited, grace.promise]);
		clearTimeout(timer);
		if (code === undefined) child.kill("SIGKILL");
		await reader;
		return {
			outcome,
			exit: code === undefined ? { kind: "killed" } : { kind: "exited", code },
			frames,
			strayLines,
			stderr: await stderr,
		};
	} finally {
		child.kill("SIGKILL");
		rmSync(root, { recursive: true, force: true });
	}
}

export function wireMessage(message: unknown): WireMessage | undefined {
	const parsed = WireMessageSchema.safeParse(message);
	if (!parsed.success) return undefined;
	const { role, content } = parsed.data;
	if (typeof content === "string") return { role, text: content };
	return { role, text: (content ?? []).map((part) => part.text ?? "").join("\n") };
}

function firstChangedLines(before: string, after: string): { readonly before: string; readonly after: string } {
	const left = before.split("\n");
	const right = after.split("\n");
	const index = left.findIndex((line, at) => line !== right[at]);
	const at = index < 0 ? left.length : index;
	return { before: left[at] ?? "", after: right[at] ?? "" };
}

export function prefixViolations(requests: readonly Pick<ServedRequest, "messages" | "tools">[]): PrefixViolation[] {
	const violations: PrefixViolation[] = [];
	for (const [index, request] of requests.entries()) {
		const previous = requests[index - 1];
		if (previous === undefined) continue;
		if (!isDeepStrictEqual(previous.tools, request.tools)) violations.push({ kind: "tools-changed", request: index + 1 });
		const changed = previous.messages.findIndex((message, at) => !isDeepStrictEqual(message, request.messages[at]));
		if (changed < 0) continue;
		const lines = firstChangedLines(
			wireMessage(previous.messages[changed])?.text ?? "",
			wireMessage(request.messages[changed])?.text ?? "",
		);
		violations.push({ kind: "message-changed", request: index + 1, message: changed, ...lines });
	}
	return violations;
}

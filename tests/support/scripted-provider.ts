import { mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { AuthStorage } from "@oh-my-pi/pi-ai";
import type { Settings } from "@oh-my-pi/pi-coding-agent";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";

export type ProviderRequest = Readonly<{ model: string; body: string }>;

export type Reply =
	| { readonly kind: "text"; readonly text: string; readonly thinking?: string }
	| { readonly kind: "deltas"; readonly deltas: readonly string[] }
	| { readonly kind: "error"; readonly status: number; readonly message: string }
	| { readonly kind: "hold"; readonly deltas: readonly string[]; readonly opened: () => void; readonly cancelled: () => void };

export type ScriptedProvider = Readonly<{
	baseUrl: string;
	requests: readonly ProviderRequest[];
	stop(): Promise<void>;
}>;

export const PROVIDER = "harness";
export const OBSERVE_PATH = "/observe";

const encoder = new TextEncoder();

function frame(event: string, data: unknown): string {
	return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

function head(model: string, turn: number): string {
	return frame("message_start", {
		type: "message_start",
		message: {
			id: `msg_${turn}`,
			type: "message",
			role: "assistant",
			model,
			content: [],
			stop_reason: null,
			stop_sequence: null,
			usage: { input_tokens: 10, output_tokens: 1 },
		},
	});
}

function block(index: number, start: unknown, deltas: readonly unknown[]): string {
	return [
		frame("content_block_start", { type: "content_block_start", index, content_block: start }),
		...deltas.map((delta) => frame("content_block_delta", { type: "content_block_delta", index, delta })),
		frame("content_block_stop", { type: "content_block_stop", index }),
	].join("");
}

function textDeltas(deltas: readonly string[]): readonly unknown[] {
	return deltas.map((text) => ({ type: "text_delta", text }));
}

const TAIL =
	frame("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 5 } }) +
	frame("message_stop", { type: "message_stop" });

const SSE_HEADERS = { "content-type": "text/event-stream", "cache-control": "no-cache" };

function respond(reply: Reply, model: string, turn: number): Response {
	switch (reply.kind) {
		case "text": {
			const thinking =
				reply.thinking === undefined
					? ""
					: block(0, { type: "thinking", thinking: "", signature: "" }, [
							{ type: "thinking_delta", thinking: reply.thinking },
							{ type: "signature_delta", signature: `signature-${turn}` },
						]);
			const text = block(reply.thinking === undefined ? 0 : 1, { type: "text", text: "" }, textDeltas([reply.text]));
			return new Response(head(model, turn) + thinking + text + TAIL, { headers: SSE_HEADERS });
		}
		case "deltas":
			return new Response(head(model, turn) + block(0, { type: "text", text: "" }, textDeltas(reply.deltas)) + TAIL, {
				headers: SSE_HEADERS,
			});
		case "error":
			return Response.json({ type: "error", error: { type: "invalid_request_error", message: reply.message } }, { status: reply.status });
		case "hold": {
			const opening =
				head(model, turn) +
				frame("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }) +
				textDeltas(reply.deltas)
					.map((delta) => frame("content_block_delta", { type: "content_block_delta", index: 0, delta }))
					.join("");
			const stream = new ReadableStream<Uint8Array>({
				start(controller) {
					controller.enqueue(encoder.encode(opening));
					queueMicrotask(reply.opened);
				},
				cancel: reply.cancelled,
			});
			return new Response(stream, { headers: SSE_HEADERS });
		}
	}
}

export function startScriptedProvider(
	script: (request: ProviderRequest) => Reply,
	observe: (record: unknown) => void = () => undefined,
): ScriptedProvider {
	const requests: ProviderRequest[] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		idleTimeout: 0,
		async fetch(request) {
			if (request.method !== "POST") return new Response("not found", { status: 404 });
			const body = await request.text();
			const parsed: unknown = JSON.parse(body);
			if (new URL(request.url).pathname === OBSERVE_PATH) {
				observe(parsed);
				return new Response(null, { status: 204 });
			}
			const model =
				typeof parsed === "object" && parsed !== null && "model" in parsed && typeof parsed.model === "string" ? parsed.model : "";
			const entry = { model, body };
			requests.push(entry);
			return respond(script(entry), model, requests.length);
		},
	});
	return {
		baseUrl: `http://127.0.0.1:${server.port}`,
		requests,
		stop: () => server.stop(true),
	};
}

const PROMPT_SOURCE = /SOURCE_TEXT_BEGIN\n([\s\S]*)\nSOURCE_TEXT_END/;

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((part: unknown) => (typeof part === "object" && part !== null && "text" in part && typeof part.text === "string" ? part.text : ""))
		.join("");
}

export function promptSource(body: string): string | undefined {
	const parsed: unknown = JSON.parse(body);
	if (typeof parsed !== "object" || parsed === null || !("messages" in parsed) || !Array.isArray(parsed.messages)) return undefined;
	for (const message of parsed.messages) {
		const content: unknown = typeof message === "object" && message !== null && "content" in message ? message.content : undefined;
		const source = PROMPT_SOURCE.exec(textOf(content))?.[1];
		if (source !== undefined) return source;
	}
	return undefined;
}

export type ModelSpecLine = Readonly<{ id: string; reasoning: boolean }>;

export function modelsYaml(baseUrl: string, models: readonly ModelSpecLine[]): string {
	return `${JSON.stringify({
		providers: {
			[PROVIDER]: {
				baseUrl,
				api: "anthropic-messages",
				auth: "none",
				authHeader: false,
				models: models.map(({ id, reasoning }) => ({
					id,
					name: id,
					reasoning,
					input: ["text"],
					contextWindow: 200_000,
					maxTokens: 8_192,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				})),
			},
		},
	})}\n`;
}

export type LocalModels = Readonly<{ registry: ModelRegistry; dispose(): Promise<void> }>;

export async function localModels(baseUrl: string, models: readonly ModelSpecLine[], settings: Settings): Promise<LocalModels> {
	const dir = await mkdtemp(path.join("/tmp", "omp-thinking-translator-models-"));
	const modelsPath = path.join(dir, "models.yml");
	await writeFile(modelsPath, modelsYaml(baseUrl, models));
	const auth = await AuthStorage.create(path.join(dir, "agent.db"));
	const registry = new ModelRegistry(auth, modelsPath, { settings });
	return {
		registry,
		async dispose() {
			auth.close();
			await rm(dir, { recursive: true, force: true });
		},
	};
}

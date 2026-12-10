import { mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "@oh-my-pi/omptype/zod";
import { AuthStorage } from "@oh-my-pi/pi-ai";
import type { Settings } from "@oh-my-pi/pi-coding-agent";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { modelsYaml, type ScriptedModel, type ProviderRequest as ServedRequest, wireMessage } from "../../omomp-shared/omp-trace.ts";

export type ProviderRequest = Pick<ServedRequest, "model" | "messages" | "body">;

export type Reply =
	| { readonly kind: "text"; readonly text: string }
	| { readonly kind: "deltas"; readonly deltas: readonly string[] }
	| { readonly kind: "error"; readonly status: number; readonly message: string }
	| { readonly kind: "hold"; readonly deltas: readonly string[]; readonly opened: () => void; readonly cancelled: () => void };

export type FaultProvider = Readonly<{
	baseUrl: string;
	requests: readonly ProviderRequest[];
	stop(): Promise<void>;
}>;

const RequestSchema = z.object({ model: z.string(), messages: z.array(z.unknown()) });
const SSE_HEADERS = { "content-type": "text/event-stream", "cache-control": "no-cache" };
const DONE = "data: [DONE]\n\n";
const PROMPT_SOURCE = /SOURCE_TEXT_BEGIN\n([\s\S]*)\nSOURCE_TEXT_END/;
const encoder = new TextEncoder();

function chunk(model: string, delta: Readonly<Record<string, string>>, finish: "stop" | null): string {
	const data = {
		id: "chatcmpl-fault",
		object: "chat.completion.chunk",
		created: 0,
		model,
		choices: [{ index: 0, delta, finish_reason: finish }],
	};
	return `data: ${JSON.stringify(data)}\n\n`;
}

function opening(model: string, deltas: readonly string[]): string {
	return chunk(model, { role: "assistant", content: "" }, null) + deltas.map((content) => chunk(model, { content }, null)).join("");
}

function respond(reply: Reply, model: string): Response {
	switch (reply.kind) {
		case "text":
			return respond({ kind: "deltas", deltas: [reply.text] }, model);
		case "deltas":
			return new Response(opening(model, reply.deltas) + chunk(model, {}, "stop") + DONE, { headers: SSE_HEADERS });
		case "error":
			return Response.json({ error: { message: reply.message, type: "invalid_request_error" } }, { status: reply.status });
		case "hold": {
			const stream = new ReadableStream<Uint8Array>({
				start(controller) {
					controller.enqueue(encoder.encode(opening(model, reply.deltas)));
					queueMicrotask(reply.opened);
				},
				cancel: reply.cancelled,
			});
			return new Response(stream, { headers: SSE_HEADERS });
		}
	}
}

export function startFaultProvider(script: (request: ProviderRequest) => Reply): FaultProvider {
	const requests: ProviderRequest[] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		idleTimeout: 0,
		async fetch(request) {
			if (request.method !== "POST") return new Response(null, { status: 404 });
			const body = await request.text();
			const { model, messages } = RequestSchema.parse(JSON.parse(body));
			const served = { model, messages, body };
			requests.push(served);
			return respond(script(served), model);
		},
	});
	return {
		baseUrl: `http://127.0.0.1:${server.port}/v1`,
		requests,
		stop: () => server.stop(true),
	};
}

export function promptSource(request: ProviderRequest): string | undefined {
	return request.messages
		.map((message) => PROMPT_SOURCE.exec(wireMessage(message)?.text ?? "")?.[1])
		.find((source) => source !== undefined);
}

export type LocalModels = Readonly<{ registry: ModelRegistry; dispose(): Promise<void> }>;

export async function localModels(baseUrl: string, models: readonly ScriptedModel[], settings: Settings): Promise<LocalModels> {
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

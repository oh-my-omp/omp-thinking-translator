import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import {
	modelsYaml,
	type ProviderRequest,
	SCRIPTED_PROVIDER,
	type ScriptedTurn,
	startScriptedProvider,
} from "../omomp-shared/omp-trace.ts";

const REPO = path.resolve(import.meta.dir, "..");
const OMP = path.join(REPO, "node_modules", ".bin", "omp");
const OBSERVER = path.join(import.meta.dir, "fixtures", "trace-observer.ts");
const LEAK_PROBE = path.join(import.meta.dir, "fixtures", "leak-probe.ts");

const SENTINEL = "哨兵译文 SENTINEL-7Q3";
const MARKERS = ["SENTINEL-7Q3", "Thinking translation", "思考翻译"];
const THINKING = ["Let me check the session settings carefully.", "Then I answer the question."];
const FIRST = "Please answer the first question.";
const SECOND = "Now answer the second question.";
const BOX_TITLE = "Thinking translation · Block 1 · 2/2";

type Trace = Readonly<{
	screen: string;
	translatorRequests: number;
	turnTwo: string;
	compactionRequests: string;
	jsonl: string;
	messagesToSummarize: string;
	summary: string;
}>;

type Observation = Readonly<{ event: string; payload: string }>;

function observation(record: unknown): Observation | undefined {
	if (typeof record !== "object" || record === null || !("event" in record) || typeof record.event !== "string") return undefined;
	const payload = "messagesToSummarize" in record ? record.messagesToSummarize : "summary" in record ? record.summary : undefined;
	return { event: record.event, payload: payload === undefined ? "" : JSON.stringify(payload) };
}

const isCompaction = (request: ProviderRequest): boolean => request.body.includes("<conversation>");

function reply(request: ProviderRequest): ScriptedTurn | undefined {
	if (request.model === "translator") return { text: SENTINEL };
	if (isCompaction(request)) return { text: `Summary of ${request.body}` };
	if (request.body.includes(SECOND)) return { text: "Second answer." };
	if (request.body.includes(FIRST)) return { text: "First answer.", thinking: THINKING.join("\n") };
	return undefined;
}

function childEnv(homeDir: string, observer: string, leak: boolean): Record<string, string> {
	const env: Record<string, string> = {};
	for (const [key, value] of Object.entries(process.env)) if (value !== undefined) env[key] = value;
	for (const key of ["PI_TEST_RUNTIME", "TERN_SOCKET", "TERN_CONTROL", "OMP_AUTH_BROKER_URL"]) delete env[key];
	env.HOME = homeDir;
	env.NODE_ENV = "test";
	env.BUN_ENV = "test";
	env.OMP_AUTH_ENCRYPT = "0";
	env.TERM = "xterm-256color";
	env.OMOMP_LANG = "en";
	env.TTR_TRACE_OBSERVER = observer;
	if (leak) env.TTR_LEAK_TEXT = `${BOX_TITLE}\n${SENTINEL}`;
	return env;
}

async function sessionJsonl(agentDir: string): Promise<string> {
	const entries = await readdir(path.join(agentDir, "sessions"), { withFileTypes: true, recursive: true });
	const files = entries
		.filter((entry) => entry.isFile() && entry.name.endsWith(".jsonl"))
		.map((entry) => path.join(entry.parentPath, entry.name));
	assert.equal(files.length, 1, "one session file");
	return readFile(files[0] ?? "", "utf8");
}

async function traceSession(leak: boolean): Promise<Trace> {
	const root = await mkdtemp(path.join("/tmp", "omp-thinking-translator-trace-"));
	const homeDir = path.join(root, "home");
	const agentDir = path.join(homeDir, ".omp", "agent");
	const cwd = path.join(root, "work");
	const waiters = new Set<Readonly<{ holds: () => boolean; resolve: () => void }>>();
	let failure: Error | undefined;
	const failed = new Set<(error: Error) => void>();
	const changed = (): void => {
		for (const waiter of waiters)
			if (waiter.holds()) {
				waiters.delete(waiter);
				waiter.resolve();
			}
	};
	const provider = startScriptedProvider({ kind: "dynamic", reply });
	const observations = (): Observation[] => provider.observations.flatMap((record) => observation(record) ?? []);
	let screen = "";
	const decoder = new TextDecoder();
	let proc: Bun.Subprocess | undefined;
	try {
		await mkdir(cwd);
		await Bun.write(
			path.join(agentDir, "models.yml"),
			modelsYaml(provider.baseUrl, [{ id: "main", reasoning: true }, { id: "translator" }]),
		);
		await Bun.write(
			path.join(agentDir, "config.yml"),
			`${JSON.stringify({
				skills: { enabled: false },
				startup: { showSplash: false, setupWizard: false },
				spelling: { autocomplete: "off" },
				composer: { predictions: false },
				compaction: { keepRecentTokens: 1, remoteEnabled: false },
				auth: { encrypt: false },
				modelRoles: { default: `${SCRIPTED_PROVIDER}/main`, "omp-thinking-translator": `${SCRIPTED_PROVIDER}/translator` },
			})}\n`,
		);
		const extensions = ["-e", path.join(REPO, "index.ts"), ...(leak ? ["-e", LEAK_PROBE] : []), "-e", OBSERVER];
		proc = Bun.spawn([OMP, "--no-extensions", ...extensions, "--no-title", "--offline", "--model", `${SCRIPTED_PROVIDER}/main`], {
			cwd,
			env: { ...childEnv(homeDir, provider.observeUrl, leak), PI_CODING_AGENT_DIR: agentDir },
			terminal: {
				cols: 160,
				rows: 50,
				data(_terminal, data) {
					screen += Bun.stripANSI(decoder.decode(data, { stream: true }));
					changed();
				},
			},
		});
		const terminal = proc.terminal;
		assert.ok(terminal, "omp runs in a pseudo-terminal");
		void proc.exited.then((code) => {
			failure = new Error(`omp exited with ${code} before the trace finished:\n${screen.slice(-2000)}`);
			for (const reject of failed) reject(failure);
		});
		const when = (holds: () => boolean): Promise<void> => {
			if (failure !== undefined) return Promise.reject(failure);
			if (holds()) return Promise.resolve();
			const { promise, resolve, reject } = Promise.withResolvers<void>();
			const waiter = { holds, resolve };
			waiters.add(waiter);
			failed.add(reject);
			return promise.finally(() => {
				waiters.delete(waiter);
				failed.delete(reject);
			});
		};
		const seen = (event: string): number => observations().filter((observed) => observed.event === event).length;
		const occurrences = (text: string): number => screen.split(text).length - 1;
		const submit = async (text: string): Promise<void> => {
			const before = occurrences(text);
			terminal.write(text);
			await when(() => occurrences(text) > before);
			terminal.write("\r");
		};

		await when(() => seen("session_start") === 1);
		await submit(FIRST);
		await when(() => seen("agent_end") === 1 && screen.includes(BOX_TITLE) && screen.includes(SENTINEL));
		await submit(SECOND);
		await when(() => seen("agent_end") === 2);
		await submit("/compact");
		await when(() => seen("session_compact") === 1);

		const main = provider.requests.filter((request) => request.model !== "translator");
		return {
			screen,
			translatorRequests: provider.requests.length - main.length,
			turnTwo: main
				.filter((request) => !isCompaction(request) && request.body.includes(SECOND))
				.map((request) => request.body)
				.join("\n"),
			compactionRequests: main
				.filter(isCompaction)
				.map((request) => request.body)
				.join("\n"),
			jsonl: await sessionJsonl(agentDir),
			messagesToSummarize: observations().find((observed) => observed.event === "session_before_compact")?.payload ?? "",
			summary: observations().find((observed) => observed.event === "session_compact")?.payload ?? "",
		};
	} finally {
		if (proc !== undefined) {
			proc.kill();
			await proc.exited;
		}
		await provider.stop();
		await rm(root, { recursive: true, force: true });
	}
}

function leaks(trace: Trace): string[] {
	const surfaces: Readonly<Record<string, string>> = {
		"turn 2 request": trace.turnTwo,
		"session JSONL": trace.jsonl,
		"compaction input": trace.messagesToSummarize,
		"compaction request": trace.compactionRequests,
		"compaction summary": trace.summary,
	};
	return Object.entries(surfaces)
		.filter(([, text]) => MARKERS.some((marker) => text.includes(marker)))
		.map(([surface]) => surface);
}

test("a rendered translation never reaches the next request, the session file or compaction, while the English thinking does", {
	timeout: 60_000,
}, async () => {
	const [clean, tampered] = await Promise.all([traceSession(false), traceSession(true)]);

	assert.ok(clean.screen.includes(BOX_TITLE) && clean.screen.includes(SENTINEL), "the translation box is drawn in the terminal");
	assert.equal(clean.translatorRequests, THINKING.length);
	assert.deepEqual(leaks(clean), []);
	for (const [surface, text] of Object.entries({
		"turn 2 request": clean.turnTwo,
		"session JSONL": clean.jsonl,
		"compaction input": clean.messagesToSummarize,
	}))
		for (const line of THINKING) assert.ok(text.includes(line), `${surface} keeps the English thinking: ${line}`);
	assert.ok(clean.summary.includes(FIRST), "compaction summarized the conversation");
	assert.ok(clean.jsonl.includes('"type":"compaction"'), "the compaction is persisted");

	assert.deepEqual(leaks(tampered), ["turn 2 request", "session JSONL", "compaction input", "compaction request", "compaction summary"]);
});

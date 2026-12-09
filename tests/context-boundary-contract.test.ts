import assert from "node:assert/strict";
import path from "node:path";
import test, { after } from "node:test";
import { loadExtensions } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import type { CallExpression, Node, SourceFile } from "typescript/unstable/ast";
import {
	isAsExpression,
	isCallExpression,
	isElementAccessExpression,
	isIdentifier,
	isInterfaceDeclaration,
	isMethodSignatureDeclaration,
	isParenthesizedExpression,
	isPropertyAccessExpression,
	isSpreadElement,
	isStringLiteral,
	isTypeAssertion,
} from "typescript/unstable/ast/is";
import { API, type NodeHandle, type Project, SignatureKind, type Type, TypeFlags } from "typescript/unstable/async";
import manifest from "../package.json";

const FORBIDDEN_HOOKS = ["context", "before_provider_request", "before_agent_start", "session_before_compact", "session_stop"] as const;
type ForbiddenHook = (typeof FORBIDDEN_HOOKS)[number];

const PLUGIN_EVENTS = [
	"agent_start",
	"message_end",
	"message_start",
	"message_update",
	"session_shutdown",
	"session_start",
	"session_switch",
];

type Site = Readonly<{ file: string; line: number }>;

type Violation =
	| (Site & { kind: "forbidden-hook"; hook: ForbiddenHook })
	| (Site & { kind: "unresolved-event"; type: string })
	| (Site & { kind: "asserted-event" })
	| (Site & { kind: "opaque-registration" });

type Registration = Site & { events: readonly string[] };

type Findings = { violations: Violation[]; registrations: Registration[] };

const ROOT = path.resolve(import.meta.dir, "..");
const FIXTURES = path.join(ROOT, ".context-boundary-fixtures");
const CONFIG = path.join(ROOT, ".context-boundary.tsconfig.json");
const HOST_PACKAGE = "/node_modules/@oh-my-pi/pi-coding-agent/";
const HEADER = 'import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";\n';

const BYPASS_FORMS: Readonly<Record<string, (hook: string) => string>> = {
	literal: (hook) => `export default function plugin(pi: ExtensionAPI): void {\n\tpi.on("${hook}", () => undefined);\n}\n`,
	"const-alias": (hook) =>
		`const HOOK = "${hook}";\nexport default function plugin(pi: ExtensionAPI): void {\n\tpi.on(HOOK, () => undefined);\n}\n`,
	"as-const-loop": (hook) =>
		`const HOOKS = ["session_start", "${hook}"] as const;\nexport default function plugin(pi: ExtensionAPI): void {\n\tfor (const hook of HOOKS) pi.on(hook, () => undefined);\n}\n`,
	"frozen-map": (hook) =>
		`const HOOKS = { start: "session_start", leak: "${hook}" } as const;\nexport default function plugin(pi: ExtensionAPI): void {\n\tpi.on(HOOKS.leak, () => undefined);\n}\n`,
	conditional: (hook) =>
		`export default function plugin(pi: ExtensionAPI, late: boolean): void {\n\tpi.on(late ? "session_start" : "${hook}", () => undefined);\n}\n`,
	"renamed-destructure": (hook) =>
		`export default function plugin({ on: subscribe }: ExtensionAPI): void {\n\tsubscribe("${hook}", () => undefined);\n}\n`,
	"bound-alias": (hook) =>
		`export default function plugin(pi: ExtensionAPI): void {\n\tconst listen = pi.on.bind(pi);\n\tlisten("${hook}", () => undefined);\n}\n`,
	"call-forward": (hook) => `export default function plugin(pi: ExtensionAPI): void {\n\tpi.on.call(pi, "${hook}", () => undefined);\n}\n`,
	"element-access": (hook) => `export default function plugin(pi: ExtensionAPI): void {\n\tpi["on"]("${hook}", () => undefined);\n}\n`,
	"picked-receiver": (hook) =>
		`function wire(api: Pick<ExtensionAPI, "on">): void {\n\tapi.on("${hook}", () => undefined);\n}\nexport default function plugin(pi: ExtensionAPI): void {\n\twire(pi);\n}\n`,
};

const BYPASS_LINE: Readonly<Record<string, number>> = {
	literal: 3,
	"const-alias": 4,
	"as-const-loop": 4,
	"frozen-map": 4,
	conditional: 3,
	"renamed-destructure": 3,
	"bound-alias": 4,
	"call-forward": 3,
	"element-access": 3,
	"picked-receiver": 3,
};

const OTHER_FIXTURES: Readonly<Record<string, string>> = {
	"asserted-event": `export default function plugin(pi: ExtensionAPI): void {\n\tpi.on(["con", "text"].join("") as "message_end", () => undefined);\n}\n`,
	"computed-event": `export default function plugin(pi: ExtensionAPI): void {\n\tconst name = ["con", "text"].join("");\n\tpi.on(name, () => undefined);\n}\n`,
	"reflect-apply": `export default function plugin(pi: ExtensionAPI): void {\n\tReflect.apply(pi.on, pi, ["context", () => undefined]);\n}\n`,
	"apply-forward": `export default function plugin(pi: ExtensionAPI): void {\n\tpi.on.apply(pi, ["context", () => undefined]);\n}\n`,
	"untyped-receiver": `export default function plugin(pi: ExtensionAPI): void {\n\tconst loose: any = pi;\n\tloose.on("context", () => undefined);\n}\n`,
	allowed: `const EVENTS = ["message_start", "message_end"] as const;\nexport default function plugin(pi: ExtensionAPI): void {\n\tpi.on("session_start", () => undefined);\n\tfor (const event of EVENTS) pi.on(event, () => undefined);\n}\n`,
	"foreign-on": `import { EventEmitter } from "node:events";\nexport default function plugin(_pi: ExtensionAPI): void {\n\tconst bus = new EventEmitter();\n\tbus.on("context", () => undefined);\n\tconst local = { on: (_event: string) => undefined };\n\tlocal.on("before_provider_request");\n}\n`,
};

function fixtureFile(name: string): string {
	return path.join(FIXTURES, `${name}.ts`);
}

function bypassName(form: string, hook: ForbiddenHook): string {
	return `${form}--${hook}`;
}

function fixtureSources(): Map<string, string> {
	const sources = new Map<string, string>();
	for (const [form, render] of Object.entries(BYPASS_FORMS))
		for (const hook of FORBIDDEN_HOOKS) sources.set(fixtureFile(bypassName(form, hook)), HEADER + render(hook));
	for (const [name, body] of Object.entries(OTHER_FIXTURES)) sources.set(fixtureFile(name), HEADER + body);
	return sources;
}

async function productionFiles(): Promise<string[]> {
	const files = manifest.omp.extensions.map((entry) => path.resolve(ROOT, entry));
	for await (const file of new Bun.Glob("src/**/*.ts").scan({ cwd: ROOT, absolute: true })) files.push(file);
	return files.sort();
}

function skipParentheses(node: Node): Node {
	let current = node;
	while (isParenthesizedExpression(current)) current = current.expression;
	return current;
}

function lineOf(node: Node): number {
	const file = node.getSourceFile();
	return file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1;
}

async function constituents(type: Type): Promise<readonly Type[]> {
	return type.isUnionType() ? ((await type.getTypes()) ?? []) : [type];
}

async function isHostOnDeclaration(project: Project, handle: NodeHandle | undefined): Promise<boolean> {
	if (handle === undefined || !handle.path.replaceAll("\\", "/").includes(HOST_PACKAGE)) return false;
	const declaration = await handle.resolve(project);
	if (declaration === undefined || !isMethodSignatureDeclaration(declaration)) return false;
	const owner = declaration.parent;
	return (
		isIdentifier(declaration.name) && declaration.name.text === "on" && isInterfaceDeclaration(owner) && owner.name.text === "ExtensionAPI"
	);
}

async function isHostOn(project: Project, expression: Node): Promise<boolean> {
	const type = await project.checker.getTypeAtLocation(expression);
	if (type === undefined) return false;
	for (const part of await constituents(type))
		for (const signature of await project.checker.getSignaturesOfType(part, SignatureKind.Call))
			if (await isHostOnDeclaration(project, signature.declaration)) return true;
	return false;
}

async function isUntypedOn(project: Project, callee: Node): Promise<boolean> {
	let receiver: Node;
	if (isPropertyAccessExpression(callee) && callee.name.text === "on") receiver = callee.expression;
	else if (isElementAccessExpression(callee)) {
		const key = skipParentheses(callee.argumentExpression);
		if (!isStringLiteral(key) || key.text !== "on") return false;
		receiver = callee.expression;
	} else return false;
	const type = await project.checker.getTypeAtLocation(receiver);
	return type !== undefined && (type.flags & TypeFlags.Any) !== 0;
}

type EventResolution =
	| { kind: "literals"; names: readonly string[] }
	| { kind: "opaque-registration" }
	| { kind: "asserted-event" }
	| { kind: "unresolved-event"; type: string };

async function resolveEvent(project: Project, argument: Node | undefined): Promise<EventResolution> {
	if (argument === undefined) return { kind: "opaque-registration" };
	const event = skipParentheses(argument);
	if (isSpreadElement(event)) return { kind: "opaque-registration" };
	if (isAsExpression(event) || isTypeAssertion(event)) return { kind: "asserted-event" };
	const type = await project.checker.getTypeAtLocation(event);
	if (type === undefined) return { kind: "unresolved-event", type: "unknown" };
	const names: string[] = [];
	for (const part of await constituents(type)) {
		if (!part.isStringLiteralType()) return { kind: "unresolved-event", type: await project.checker.typeToString(type) };
		names.push(part.value);
	}
	return { kind: "literals", names };
}

function forbidden(name: string): name is ForbiddenHook {
	return FORBIDDEN_HOOKS.some((hook) => hook === name);
}

type RegistrationTarget = { kind: "none" } | { kind: "opaque" } | { kind: "event"; argument: Node | undefined };

async function registrationTarget(project: Project, call: CallExpression): Promise<RegistrationTarget> {
	const callee = skipParentheses(call.expression);
	if (await isHostOn(project, callee)) return { kind: "event", argument: call.arguments[0] };
	if (isPropertyAccessExpression(callee) && (await isHostOn(project, callee.expression))) {
		if (callee.name.text === "call") return { kind: "event", argument: call.arguments[1] };
		if (callee.name.text === "apply") return { kind: "opaque" };
	}
	if (await isUntypedOn(project, callee)) return { kind: "opaque" };
	for (const passed of call.arguments) if (await isHostOn(project, passed)) return { kind: "opaque" };
	return { kind: "none" };
}

async function inspect(project: Project, call: CallExpression, site: Site, findings: Findings): Promise<void> {
	const target = await registrationTarget(project, call);
	switch (target.kind) {
		case "none":
			return;
		case "opaque":
			findings.violations.push({ ...site, kind: "opaque-registration" });
			return;
		case "event":
			break;
	}
	const event = await resolveEvent(project, target.argument);
	switch (event.kind) {
		case "opaque-registration":
		case "asserted-event":
			findings.violations.push({ ...site, kind: event.kind });
			return;
		case "unresolved-event":
			findings.violations.push({ ...site, kind: event.kind, type: event.type });
			return;
		case "literals":
			findings.registrations.push({ ...site, events: event.names });
			for (const name of event.names) if (forbidden(name)) findings.violations.push({ ...site, kind: "forbidden-hook", hook: name });
			return;
	}
}

async function scan(project: Project, file: SourceFile): Promise<Findings> {
	const calls: CallExpression[] = [];
	const visit = (node: Node): void => {
		if (isCallExpression(node)) calls.push(node);
		node.forEachChild(visit);
	};
	file.forEachChild(visit);
	const findings: Findings = { violations: [], registrations: [] };
	const relative = path.relative(ROOT, file.fileName).split(path.sep).join("/");
	for (const call of calls) await inspect(project, call, { file: relative, line: lineOf(call) }, findings);
	return findings;
}

type Gate = Readonly<{ scanFile(file: string): Promise<Findings>; close(): Promise<void> }>;

async function openGate(): Promise<Gate> {
	const virtual = fixtureSources();
	const files = [...(await productionFiles()), ...virtual.keys()];
	virtual.set(
		CONFIG,
		JSON.stringify({ extends: "./tsconfig.json", compilerOptions: { noEmit: true, skipLibCheck: true }, include: [], files }),
	);
	const api = new API({
		cwd: ROOT,
		fs: {
			readFile: (file) => virtual.get(file),
			fileExists: (file) => (virtual.has(file) ? true : undefined),
			directoryExists: (directory) => (directory === FIXTURES ? true : undefined),
		},
	});
	const snapshot = await api.updateSnapshot({ openProjects: [CONFIG] });
	const project = snapshot.getProject(CONFIG);
	if (project === undefined) throw new Error(`TypeScript opened no project for ${CONFIG}`);
	return {
		async scanFile(file) {
			const source = await project.program.getSourceFile(file);
			if (source === undefined) throw new Error(`the gate project does not hold ${file}`);
			return scan(project, source);
		},
		close: () => api.close(),
	};
}

let opened: Promise<Gate> | undefined;
function gate(): Promise<Gate> {
	opened ??= openGate();
	return opened;
}

after(async () => {
	if (opened !== undefined) await (await opened).close();
});

test("the production code registers none of the five context-changing hooks, and the gate sees every registration", async () => {
	const violations: Violation[] = [];
	const events = new Set<string>();
	for (const file of await productionFiles()) {
		const found = await (await gate()).scanFile(file);
		violations.push(...found.violations);
		for (const registration of found.registrations) for (const event of registration.events) events.add(event);
	}
	assert.deepEqual(violations, []);
	assert.deepEqual([...events].sort(), PLUGIN_EVENTS);
});

test("each context-changing hook fails the gate in every registration form", async () => {
	for (const form of Object.keys(BYPASS_FORMS))
		for (const hook of FORBIDDEN_HOOKS) {
			const name = bypassName(form, hook);
			const found = await (await gate()).scanFile(fixtureFile(name));
			assert.deepEqual(
				found.violations,
				[{ file: `.context-boundary-fixtures/${name}.ts`, line: BYPASS_LINE[form], kind: "forbidden-hook", hook }],
				name,
			);
		}
});

test("event names the checker cannot pin to literals fail the gate instead of passing", async () => {
	const expected: Readonly<Record<string, Violation["kind"]>> = {
		"asserted-event": "asserted-event",
		"computed-event": "unresolved-event",
		"reflect-apply": "opaque-registration",
		"apply-forward": "opaque-registration",
		"untyped-receiver": "opaque-registration",
	};
	for (const [name, kind] of Object.entries(expected)) {
		const found = await (await gate()).scanFile(fixtureFile(name));
		assert.deepEqual(
			found.violations.map((violation) => violation.kind),
			[kind],
			name,
		);
	}
});

test("allowed host events and other objects' on methods pass the gate", async () => {
	const allowed = await (await gate()).scanFile(fixtureFile("allowed"));
	assert.deepEqual(allowed.violations, []);
	assert.deepEqual(
		allowed.registrations.map((registration) => [...registration.events].sort()),
		[["session_start"], ["message_end", "message_start"]],
	);
	const foreign = await (await gate()).scanFile(fixtureFile("foreign-on"));
	assert.deepEqual(foreign, { violations: [], registrations: [] });
});

test("the real host loader records exactly the plugin's lifecycle handlers and no context-changing hook", async () => {
	const { extensions, errors } = await loadExtensions([path.join(ROOT, "index.ts")], ROOT);
	assert.deepEqual(errors, []);
	const handlers = [...(extensions[0]?.handlers.keys() ?? [])].sort();
	assert.deepEqual(handlers, PLUGIN_EVENTS);
	assert.deepEqual(
		handlers.filter((event) => forbidden(event)),
		[],
	);
});

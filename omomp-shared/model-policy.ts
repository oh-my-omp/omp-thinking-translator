import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { Api, Effort, Model, SimpleStreamOptions } from "@oh-my-pi/pi-ai";
import type { AgentSession, ExtensionContext, Settings } from "@oh-my-pi/pi-coding-agent";
import { type RoleChainCandidate, resolveRoleChain } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { MODEL_ROLE_IDS, roleCandidatePool } from "@oh-my-pi/pi-coding-agent/config/model-roles";
import { kindOf } from "@oh-my-pi/pi-coding-agent/judgment";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { isLocalAgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session-handle";
import { cfgRetryFallbackChains } from "@oh-my-pi/pi-coding-agent/session/settings";

export const ALLOWED_EFFORTS: readonly Effort[] = [
	ThinkingLevel.Minimal,
	ThinkingLevel.Low,
	ThinkingLevel.Medium,
	ThinkingLevel.High,
	ThinkingLevel.XHigh,
	ThinkingLevel.Max,
];

export type ThinkingChoice = "off" | Effort;

export type RoleModel = {
	readonly role: string;
	readonly model: Model<Api>;
	readonly level: ThinkingChoice | undefined;
};

export type ModelSlot =
	| { readonly kind: "smol"; readonly overrideRole?: string }
	| { readonly kind: "memory"; readonly overrideRole?: string }
	| { readonly kind: "advisor"; readonly overrideRole?: string; readonly explicitModel?: string }
	| { readonly kind: "session" }
	| { readonly kind: "explicit-role"; readonly role: string };

export type RoleBinding = {
	readonly role: string;
	readonly primary: string;
	readonly fallbacks: readonly string[];
};

export type ReasoningOptions = Pick<SimpleStreamOptions, "reasoning" | "disableReasoning">;

export type ModelPolicyContext = Pick<ExtensionContext, "sessionManager" | "modelRegistry" | "model"> &
	Partial<Pick<ExtensionContext, "models">>;

export function normalizeRoleName(value: string): string {
	return value.trim().replace(/^@/, "");
}

export function modelLabel(model: Model<Api>): string {
	return `${model.provider}/${model.id}`;
}

export function parseThinkingChoice(value: unknown): ThinkingChoice | undefined {
	if (value === "off") return "off";
	return ALLOWED_EFFORTS.find((candidate) => candidate === value);
}

export function reasoningOptionsFor(level: ThinkingChoice | undefined, defaultEffort?: Effort): ReasoningOptions {
	if (level === "off") return { disableReasoning: true };
	const resolved = level ?? defaultEffort;
	return resolved === undefined ? {} : { reasoning: resolved };
}

export function findLiveSession(ctx: Pick<ExtensionContext, "sessionManager">): AgentSession | undefined {
	const ref = AgentRegistry.global()
		.list()
		.find((entry) => entry.session != null && isLocalAgentSession(entry.session) && entry.session.sessionManager === ctx.sessionManager);
	const session = ref?.session;
	return session != null && isLocalAgentSession(session) ? session : undefined;
}

export function roleBinding(settings: Settings, rawRole: string): RoleBinding | undefined {
	const role = normalizeRoleName(rawRole);
	const primary = settings.getModelRole(role)?.trim();
	if (!primary) return undefined;
	return { role, primary, fallbacks: cfgRetryFallbackChains.get(settings)[role] ?? [] };
}

export function bindingProviders(binding: RoleBinding): string[] {
	const providers = new Set<string>();
	for (const selector of [binding.primary, ...binding.fallbacks]) {
		for (const pattern of selector.split(/[\s,]+/)) {
			const slash = pattern.indexOf("/");
			if (slash > 0) providers.add(pattern.slice(0, slash).replace(/^@/, ""));
		}
	}
	return [...providers];
}

function candidateToRoleModel(role: string, candidate: RoleChainCandidate): RoleModel {
	return {
		role,
		model: candidate.model,
		level: parseThinkingChoice(candidate.thinkingLevel),
	};
}

export function resolveOnlineRoleModels(
	ctx: Pick<ExtensionContext, "sessionManager" | "modelRegistry">,
	roles: readonly string[],
	options?: { readonly settings?: Settings },
): RoleModel[] {
	const settings = options?.settings ?? findLiveSession(ctx)?.settings;
	if (settings === undefined) return [];
	const out: RoleModel[] = [];
	const seen = new Set<string>();
	for (const raw of roles) {
		const role = normalizeRoleName(raw);
		if (role === "") continue;
		const builtIn = MODEL_ROLE_IDS.some((id) => id === role);
		for (const candidate of resolveRoleChain(role, settings, roleCandidatePool(role, settings, ctx.modelRegistry))) {
			if (!builtIn && !candidate.explicit) continue;
			if (kindOf(candidate) !== "online") continue;
			const label = modelLabel(candidate.model);
			if (seen.has(label)) continue;
			seen.add(label);
			out.push(candidateToRoleModel(role, candidate));
		}
	}
	return out;
}

function splitExplicitLevel(raw: string): { readonly base: string; readonly level: ThinkingChoice | undefined } {
	const trimmed = raw.trim();
	const colon = trimmed.lastIndexOf(":");
	if (colon <= 0) return { base: trimmed, level: undefined };
	const level = parseThinkingChoice(trimmed.slice(colon + 1));
	return level === undefined ? { base: trimmed, level: undefined } : { base: trimmed.slice(0, colon), level };
}

function resolveExplicitSelector(ctx: ModelPolicyContext, raw: string, settings: Settings | undefined): RoleModel | undefined {
	const { base, level } = splitExplicitLevel(raw);
	if (base === "") return undefined;
	if (base.startsWith("@")) {
		const role = normalizeRoleName(base);
		if (settings !== undefined) {
			const fromRole = resolveOnlineRoleModels(ctx, [role], { settings })[0];
			if (fromRole !== undefined) return { ...fromRole, level: level ?? fromRole.level };
		}
		const resolved = ctx.models?.resolve(base);
		return resolved === undefined ? undefined : { role, model: resolved, level };
	}
	const available = ctx.modelRegistry.getAvailable();
	const slash = base.indexOf("/");
	if (slash > 0) {
		const provider = base.slice(0, slash);
		const id = base.slice(slash + 1);
		const exact = available.find((candidate) => candidate.provider === provider && candidate.id === id);
		if (exact !== undefined) return { role: "explicit", model: exact, level };
	}
	const exactId = available.find((candidate) => candidate.id === base);
	if (exactId !== undefined) return { role: "explicit", model: exactId, level };
	const resolved = ctx.models?.resolve(base);
	if (resolved !== undefined) return { role: "explicit", model: resolved, level };
	const lower = base.toLowerCase();
	const partial = available.find((candidate) => candidate.id.toLowerCase().includes(lower));
	return partial === undefined ? undefined : { role: "explicit", model: partial, level };
}

function currentSessionModel(ctx: ModelPolicyContext): RoleModel | undefined {
	const model = ctx.model ?? ctx.models?.current();
	return model === undefined ? undefined : { role: "session", model, level: undefined };
}

export async function resolveExplicitRoleChain(
	ctx: Pick<ExtensionContext, "sessionManager" | "modelRegistry">,
	rawRole: string,
	options?: {
		readonly settings?: Settings;
		readonly discover?: (providers: readonly string[]) => Promise<void>;
	},
): Promise<RoleModel[]> {
	const settings = options?.settings ?? findLiveSession(ctx)?.settings;
	if (settings === undefined) return [];
	const role = normalizeRoleName(rawRole);
	const binding = roleBinding(settings, role);
	if (binding === undefined) return [];
	let chain = resolveRoleChain(role, settings, roleCandidatePool(role, settings, ctx.modelRegistry));
	if ((chain.length === 0 || chain[0]?.replaces !== undefined) && options?.discover !== undefined) {
		const providers = bindingProviders(binding);
		if (providers.length > 0) {
			await options.discover(providers);
			chain = resolveRoleChain(role, settings, roleCandidatePool(role, settings, ctx.modelRegistry));
		}
	}
	return chain.map((candidate) => candidateToRoleModel(role, candidate));
}

export function resolveModelSlot(ctx: ModelPolicyContext, slot: ModelSlot, options?: { readonly settings?: Settings }): RoleModel[] {
	const settings = options?.settings ?? findLiveSession(ctx)?.settings;
	switch (slot.kind) {
		case "smol": {
			const roles = slot.overrideRole === undefined ? ["smol"] : [slot.overrideRole, "smol"];
			return resolveOnlineRoleModels(ctx, roles, { settings });
		}
		case "memory": {
			const roles = slot.overrideRole === undefined ? ["memory", "smol"] : [slot.overrideRole, "memory", "smol"];
			return resolveOnlineRoleModels(ctx, roles, { settings });
		}
		case "advisor": {
			if (slot.explicitModel !== undefined && slot.explicitModel.trim() !== "") {
				const explicit = resolveExplicitSelector(ctx, slot.explicitModel, settings);
				return explicit === undefined ? [] : [explicit];
			}
			const roles = slot.overrideRole === undefined ? ["advisor", "slow"] : [slot.overrideRole, "advisor", "slow"];
			const fromRoles = resolveOnlineRoleModels(ctx, roles, { settings });
			if (fromRoles.length > 0) return fromRoles;
			const sessionModel = currentSessionModel(ctx);
			return sessionModel === undefined ? [] : [sessionModel];
		}
		case "session": {
			const sessionModel = currentSessionModel(ctx);
			return sessionModel === undefined ? [] : [sessionModel];
		}
		case "explicit-role": {
			if (settings === undefined) return [];
			const role = normalizeRoleName(slot.role);
			if (roleBinding(settings, role) === undefined) return [];
			return resolveRoleChain(role, settings, roleCandidatePool(role, settings, ctx.modelRegistry)).map((candidate) =>
				candidateToRoleModel(role, candidate),
			);
		}
		default: {
			const unreachable: never = slot;
			return unreachable;
		}
	}
}

import type { Api, Model } from "@oh-my-pi/pi-ai";
import type { ExtensionContext, Settings } from "@oh-my-pi/pi-coding-agent";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { ConfiguredThinkingLevel } from "@oh-my-pi/pi-coding-agent/utils/render-utils";
import {
	modelLabel,
	parseThinkingChoice,
	type ReasoningOptions,
	reasoningOptionsFor,
	resolveExplicitRoleChain,
	type RoleBinding as SharedRoleBinding,
	bindingProviders as sharedBindingProviders,
	roleBinding as sharedRoleBinding,
} from "../omomp-shared/model-policy.ts";
import { PLUGIN } from "./settings.ts";

export const ROLE = PLUGIN;

export { modelLabel, type ReasoningOptions };

export type RoleBinding = Pick<SharedRoleBinding, "primary" | "fallbacks">;

export type Candidate = Readonly<{ model: Model<Api>; reasoning: ReasoningOptions }>;

export function roleBinding(settings: Settings): RoleBinding | undefined {
	return sharedRoleBinding(settings, ROLE);
}

export function bindingProviders(binding: RoleBinding): string[] {
	return sharedBindingProviders({ role: ROLE, ...binding });
}

export function reasoningOptions(level: ConfiguredThinkingLevel | undefined): ReasoningOptions {
	if (level === undefined || level === "auto" || level === "inherit") return {};
	return reasoningOptionsFor(parseThinkingChoice(level));
}

export async function resolveChain(
	settings: Settings,
	ctx: Pick<ExtensionContext, "modelRegistry">,
	discover: (providers: readonly string[]) => Promise<void>,
): Promise<Candidate[]> {
	const chain = await resolveExplicitRoleChain(
		{
			modelRegistry: ctx.modelRegistry,
			sessionManager: SessionManager.inMemory(),
		},
		ROLE,
		{ settings, discover },
	);
	return chain.map(({ model, level }) => ({ model, reasoning: reasoningOptionsFor(level) }));
}

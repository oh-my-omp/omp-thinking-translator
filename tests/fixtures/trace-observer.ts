import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";

export default function traceObserver(pi: ExtensionAPI): void {
	let reported = 0;
	const report = async (record: Readonly<Record<string, unknown>>, ctx: ExtensionContext): Promise<void> => {
		const url = process.env.TTR_TRACE_OBSERVER;
		if (!url) return;
		await fetch(url, { method: "POST", body: JSON.stringify(record) });
		reported++;
		ctx.ui.setStatus("trace-observer", `observed ${reported}`);
	};
	pi.on("session_start", (_event, ctx) => report({ event: "session_start" }, ctx));
	pi.on("agent_end", (_event, ctx) => report({ event: "agent_end" }, ctx));
	pi.on("session_before_compact", (event, ctx) =>
		report({ event: "session_before_compact", messagesToSummarize: event.preparation.messagesToSummarize }, ctx),
	);
	pi.on("session_compact", (event, ctx) => report({ event: "session_compact", summary: event.compactionEntry.summary }, ctx));
}

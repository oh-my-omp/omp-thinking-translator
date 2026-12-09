import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";

export default function traceObserver(pi: ExtensionAPI): void {
	const report = async (record: Readonly<Record<string, unknown>>): Promise<void> => {
		const url = process.env.TTR_TRACE_OBSERVER;
		if (url) await fetch(url, { method: "POST", body: JSON.stringify(record) });
	};
	pi.on("session_start", () => report({ event: "session_start" }));
	pi.on("agent_end", () => report({ event: "agent_end" }));
	pi.on("session_before_compact", (event) =>
		report({ event: "session_before_compact", messagesToSummarize: event.preparation.messagesToSummarize }),
	);
	pi.on("session_compact", (event) => report({ event: "session_compact", summary: event.compactionEntry.summary }));
}

import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";

export default function leakProbe(pi: ExtensionAPI): void {
	let leaked = false;
	pi.on("agent_end", () => {
		const text = process.env.TTR_LEAK_TEXT;
		if (leaked || !text) return;
		leaked = true;
		pi.sendMessage({ customType: "thinking-translation", content: text, display: true }, { deliverAs: "nextTurn" });
	});
}

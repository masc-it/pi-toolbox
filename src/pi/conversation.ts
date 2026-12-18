import type { AgentEndEvent, SessionEntry } from "@earendil-works/pi-coding-agent";

export function getConversationMessageText(message: AgentEndEvent["messages"][number]): string {
	if (message.role !== "user" && message.role !== "assistant") return "";
	if (typeof message.content === "string") return message.content.trim();
	return message.content
		.filter((part) => part.type === "text" && part.text.trim().length > 0)
		.map((part) => part.type === "text" ? part.text.trim() : "")
		.join("\n\n");
}

export function latestConversation(branch: readonly SessionEntry[]) {
	const context: { role: "user" | "assistant"; text: string }[] = [];
	for (let i = branch.length - 1; i >= 0 && context.length < 2; i--) {
		const entry = branch[i];
		if (entry?.type !== "message") continue;
		const { message } = entry;
		if (message.role !== "user" && message.role !== "assistant") continue;
		if (message.role === "assistant" && message.stopReason !== "stop") continue;
		if (context.some(({ role }) => role === message.role)) continue;

		context.unshift({ role: message.role, text: getConversationMessageText(message) });
	}
	// An image-only message must not pull in an older, unrelated prompt.
	return context.filter(({ text }) => text.length > 0);
}

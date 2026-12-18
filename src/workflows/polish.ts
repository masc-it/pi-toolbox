import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import type { WorkflowModelProfile } from "../domain.ts";
import { WorkflowModelClient } from "../model/client.ts";
import { PROMPT_POLISH_SYSTEM_PROMPT } from "../model/prompts.ts";
import { latestConversation } from "../pi/conversation.ts";

export class PromptPolishWorkflow {
	constructor(
		private readonly modelClient: WorkflowModelClient,
		private readonly getBranch: () => readonly SessionEntry[],
	) {}

	async polish(source: string, profile: WorkflowModelProfile, signal: AbortSignal): Promise<string> {
		const draft = source.trim();
		if (draft.length === 0) {
			throw new Error("Enter a prompt before opening Prompt Polish");
		}

		const context = latestConversation(this.getBranch())
			.map(({ role, text }) => {
				const heading = role === "user" ? "User" : "Assistant";
				return `### ${heading}\n\n${text}`;
			})
			.join("\n\n");
		const prompt = context
			? `## Conversation context (background only)\n\n${context}\n\n## Draft to polish\n\n${draft}`
			: draft;

		return this.modelClient.completeText({
			profile,
			systemPrompt: PROMPT_POLISH_SYSTEM_PROMPT,
			prompt,
			signal,
		});
	}
}

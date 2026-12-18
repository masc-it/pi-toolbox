import assert from "node:assert/strict";
import { test } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { createJiti } from "jiti";

const { PromptPolishWorkflow } = await createJiti(import.meta.url).import("../src/workflows/polish.ts");

test("Prompt Polish uses only the latest visible user and final assistant text on the current branch", async () => {
	const session = SessionManager.inMemory();
	const requests = [];
	const workflow = new PromptPolishWorkflow({
		async completeText(request) {
			requests.push(request);
			return "Polished draft";
		},
	}, () => session.getBranch());
	const polish = () => workflow.polish("  Use the second one.  ", {}, new AbortController().signal);

	assert.equal(await polish(), "Polished draft");
	assert.equal(requests[0].prompt, "Use the second one.");
	assert.match(requests[0].systemPrompt, /written or recorded/);

	session.appendMessage({ role: "user", content: "Old question" });
	session.appendMessage({ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Old answer" }] });
	session.appendMessage({ role: "user", content: [
		{ type: "image", data: "image data", mimeType: "image/png" },
		{ type: "text", text: "Which storage options?" },
	] });
	session.appendMessage({ role: "assistant", stopReason: "toolUse", content: [{ type: "text", text: "Checking" }] });
	session.appendMessage({ role: "toolResult", content: [{ type: "text", text: "Tool output" }] });
	const leaf = session.appendMessage({ role: "assistant", stopReason: "stop", content: [
		{ type: "thinking", thinking: "Private reasoning" },
		{ type: "text", text: "Two options:\n1. SQLite\n2. Postgres" },
	] });
	session.appendMessage({ role: "user", content: "Other branch" });
	session.branch(leaf);
	session.appendMessage({ role: "assistant", stopReason: "aborted", content: [{ type: "text", text: "Partial" }] });

	await polish();
	assert.equal(requests[1].prompt, `## Conversation context (background only)

### User

Which storage options?

### Assistant

Two options:
1. SQLite
2. Postgres

## Draft to polish

Use the second one.`);

	session.appendMessage({ role: "user", content: [{ type: "image", data: "image data", mimeType: "image/png" }] });
	await polish();
	assert.match(requests[2].prompt, /### Assistant\n\nTwo options:/);
	assert.doesNotMatch(requests[2].prompt, /image data|Which storage options/);
});

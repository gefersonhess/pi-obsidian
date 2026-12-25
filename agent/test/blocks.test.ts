import { describe, expect, it } from "vitest";
import { chatState } from "../src/blocks";

describe("chatState mode", () => {
	it("shows the last mode pi-modes recorded", () => {
		const entries = [
			{ id: 1, kind: "piext.pi-mode", data: { mode: "ask" } },
			{ id: 2, kind: "pi.message", model: [{ role: "user", content: "hi" }] },
			{ id: 3, kind: "piext.pi-mode", data: { mode: "build" } },
		];
		expect(chatState({ entries, docs: {} }).mode).toBe("build");
	});

	it("lists an answer's changes under it, ahead of a summary made afterwards", () => {
		const change = { path: "Plan.md", before: "old", after: "new" };
		const entries = [
			{ id: 1, kind: "pi.user", model: [{ role: "user", content: "go" }] },
			{ id: 2, kind: "pi.tool-result", model: [{ role: "toolResult", content: "ok", details: { change } }] },
			{ id: 3, kind: "pi.assistant", model: [{ role: "assistant", content: "done" }] },
			{ id: 4, kind: "pi.compaction", model: [{ role: "user", content: "<summary>\nshort\n</summary>" }], data: { reason: "manual" } },
		];
		const kinds = (all: typeof entries) => chatState({ entries: all, docs: {} }).blocks.map((block) => block.kind);
		expect(kinds(entries)).toEqual(["user", "assistant", "changes", "summary"]);
		expect(kinds([...entries, { id: 5, kind: "pi.user", model: [{ role: "user", content: "next" }] }])).toEqual(["user", "assistant", "changes", "summary", "user"]);
	});

	it("has no mode when none was recorded", () => {
		expect(chatState({ entries: [], docs: {} }).mode).toBeUndefined();
	});
});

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

	it("has no mode when none was recorded", () => {
		expect(chatState({ entries: [], docs: {} }).mode).toBeUndefined();
	});
});

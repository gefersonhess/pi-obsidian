import { describe, expect, it } from "vitest";
import { SessionIndex, type SessionRecord } from "../src/session-index";

function index(records: SessionRecord[] = []) {
	const saved: SessionRecord[][] = [];
	return { index: new SessionIndex(records, (r) => saved.push(structuredClone(r))), saved };
}

describe("SessionIndex", () => {
	it("lists a note's conversations, most recent first", () => {
		const { index: sessions } = index();
		sessions.add(1, "A.md", 100);
		sessions.add(2, "B.md", 200);
		sessions.add(3, "A.md", 300);
		sessions.recordPrompt(1, "latest", 400);

		expect(sessions.forNote("A.md").map((r) => r.conversationId)).toEqual([1, 3]);
		expect(sessions.all().map((r) => r.conversationId)).toEqual([1, 3, 2]);
	});

	it("names a conversation after its note by default, then after its first prompt, and supports renaming", () => {
		const { index: sessions } = index();
		expect(sessions.add(1, "Projects/A.md", 100).title).toBe("New conversation (A)");
		expect(sessions.add(2, "", 100).title).toBe("New conversation");
		sessions.recordPrompt(1, "Plan the launch\nwith details", 200);
		sessions.recordPrompt(1, "Second question", 300);
		expect(sessions.get(1)?.title).toBe("Plan the launch");

		sessions.rename(1, "  Launch plan  ");
		expect(sessions.get(1)?.title).toBe("Launch plan");
		sessions.rename(1, "   ");
		expect(sessions.get(1)?.title).toBe("New conversation (A)");
	});

	it("follows renamed notes and folders, updating default titles", () => {
		const { index: sessions, saved } = index();
		sessions.add(1, "Projects/A.md", 1);
		sessions.add(2, "Projects/Sub/B.md", 2);
		sessions.add(3, "Other.md", 3);

		sessions.moveNote("Projects", "Archive/Projects");
		sessions.moveNote("Other.md", "Renamed.md");

		expect(sessions.all().map((r) => r.notePath)).toEqual(["Renamed.md", "Archive/Projects/Sub/B.md", "Archive/Projects/A.md"]);
		expect(sessions.get(3)?.title).toBe("New conversation (Renamed)");
		expect(saved.at(-1)?.map((r) => r.notePath)).toContain("Renamed.md");
	});

	it("does not treat a note whose name starts the same as a folder", () => {
		const { index: sessions } = index();
		sessions.add(1, "Projects 2/A.md", 1);
		sessions.moveNote("Projects", "Archive");
		expect(sessions.get(1)?.notePath).toBe("Projects 2/A.md");
	});

	it("forgets removed conversations", () => {
		const { index: sessions } = index();
		sessions.add(1, "A.md", 1);
		sessions.remove(1);
		expect(sessions.all()).toEqual([]);
	});
});

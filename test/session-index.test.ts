import { describe, expect, it } from "vitest";
import { conversationName, SessionIndex, type SessionRecord } from "../src/session-index";

function index(records: SessionRecord[] = []) {
	const saved: SessionRecord[][] = [];
	return { index: new SessionIndex(records, (r) => saved.push(structuredClone(r))), saved };
}

const nameOf = (sessions: SessionIndex, id: number) => conversationName(sessions.get(id)!);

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

	it("starts a conversation's name with its note, followed by its first prompt or the name the user gives it", () => {
		const { index: sessions } = index();
		expect(conversationName(sessions.add(1, "Projects/A.md", 100))).toBe("A: New conversation");
		expect(conversationName({ notePath: "Projects/A.md" })).toBe("A: New conversation");
		sessions.recordPrompt(1, "Plan the launch\nwith details", 200);
		sessions.recordPrompt(1, "Second question", 300);
		expect(nameOf(sessions, 1)).toBe("A: Plan the launch");

		sessions.rename(1, "  Launch plan  ");
		expect(nameOf(sessions, 1)).toBe("A: Launch plan");
		sessions.rename(1, "   ");
		expect(nameOf(sessions, 1)).toBe("A: New conversation");
	});

	it("names a vault-wide conversation without a note", () => {
		const { index: sessions } = index();
		expect(conversationName(sessions.add(1, "", 100))).toBe("New conversation");
		sessions.recordPrompt(1, "Tidy my tags", 200);
		expect(nameOf(sessions, 1)).toBe("Tidy my tags");
	});

	it("starts the names of conversations saved by older versions with their note", () => {
		const saved = { createdAt: 1, updatedAt: 1, notePath: "Projects/A.md" };
		const { index: sessions } = index([
			{ ...saved, conversationId: 1, title: "Plan the launch" },
			{ ...saved, conversationId: 2, title: "New conversation (A)" },
		]);
		expect(nameOf(sessions, 1)).toBe("A: Plan the launch");
		expect(nameOf(sessions, 2)).toBe("A: New conversation");
		sessions.recordPrompt(2, "Hello", 2);
		expect(nameOf(sessions, 2)).toBe("A: Hello");
	});

	it("follows renamed notes and folders, updating conversation names", () => {
		const { index: sessions, saved } = index();
		sessions.add(1, "Projects/A.md", 1);
		sessions.add(2, "Projects/Sub/B.md", 2);
		sessions.add(3, "Other.md", 3);
		sessions.recordPrompt(3, "Hello", 3);

		sessions.moveNote("Projects", "Archive/Projects");
		sessions.moveNote("Other.md", "Renamed.md");

		expect(sessions.all().map((r) => r.notePath)).toEqual(["Renamed.md", "Archive/Projects/Sub/B.md", "Archive/Projects/A.md"]);
		expect(nameOf(sessions, 3)).toBe("Renamed: Hello");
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

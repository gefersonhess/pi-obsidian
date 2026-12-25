import { expect, it } from "vitest";
import { mentionSuggestions } from "../src/note-mentions";

const notes = [
	{ path: "Roadmap.md", stat: { mtime: 1 } },
	{ path: "Work/Weekly meeting.md", stat: { mtime: 3 } },
	{ path: "Work/Meeting notes.md", stat: { mtime: 2 } },
	{ path: "Meetings/Kickoff.md", stat: { mtime: 5 } },
	{ path: "Work/Roadmap 2027.md", stat: { mtime: 4 } },
];

const at = (marked: string) => mentionSuggestions(marked.replace("|", ""), marked.indexOf("|"), notes);
const labels = (marked: string) => at(marked)?.map((item) => item.label);
const pickFirst = (marked: string) => {
	const action = at(marked)?.[0]?.action;
	if (action?.kind !== "complete" || action.caret === undefined) throw new Error("nothing to pick");
	return `${action.text.slice(0, action.caret)}|${action.text.slice(action.caret)}`;
};

it("opens for an @ that starts a word, with the cursor at the end of what is typed", () => {
	expect(labels("@|")).toHaveLength(5);
	expect(labels("compare\n@road|")).toEqual(["Roadmap 2027", "Roadmap"]);
	expect(labels("/summarize @kick|")).toEqual(["Kickoff"]);
	expect(at("no mention|")).toBeUndefined();
	expect(at("mail me@home|")).toBeUndefined();
	expect(at("@ro|ad")).toBeUndefined();
	expect(at("@road\nnext line|")).toBeUndefined();
	expect(at("lunch @ kick|")).toBeUndefined();
});

it("lists the latest changed notes first, and puts better name matches above folder matches", () => {
	expect(labels("@|")).toEqual(["Kickoff", "Roadmap 2027", "Weekly meeting", "Meeting notes", "Roadmap"]);
	expect(labels("@MEETING|")).toEqual(["Meeting notes", "Weekly meeting", "Kickoff"]);
	expect(labels("@roadmap|")).toEqual(["Roadmap", "Roadmap 2027"]);
	expect(at("@work/meet|")).toMatchObject([{ label: "Meeting notes", detail: "Work" }]);
});

it("keeps searching across spaces in a note's name", () => {
	expect(labels("see @meeting n|")).toEqual(["Meeting notes"]);
	expect(labels("see @roadmap for the dates|")).toEqual([]);
});

it("writes the note's path where the @ was typed, quoted when it has spaces", () => {
	expect(pickFirst("@kick|")).toBe("@Meetings/Kickoff.md |");
	expect(pickFirst("compare @meeting n| with this")).toBe('compare @"Work/Meeting notes.md" |with this');
	expect(pickFirst("read @roadmap|\nthen answer")).toBe("read @Roadmap.md |\nthen answer");
});

it("closes once a note is picked, and opens again for the next one", () => {
	for (const picked of ["@Roadmap.md |", '@"Work/Meeting notes.md" |', '@"Work/Meeting notes.md" and more|']) expect(labels(picked) ?? []).toEqual([]);
	expect(labels('@"Work/Meeting notes.md" and @kick|')).toEqual(["Kickoff"]);
});

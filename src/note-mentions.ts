import type { SlashItem } from "./slash-commands";

export interface MentionableNote {
	path: string;
	stat: { mtime: number };
}

/** What the `@` menu offers with the cursor at `caret`, or undefined when it should stay closed. */
export function mentionSuggestions(text: string, caret: number, notes: MentionableNote[]): SlashItem[] | undefined {
	const after = text.slice(caret);
	if (/^\S/.test(after)) return undefined;
	const line = text.slice(text.lastIndexOf("\n", caret - 1) + 1, caret);
	const query = /^(?:.*\s)?@(?!\s)([^"]*)$/.exec(line)?.[1];
	if (query === undefined) return undefined;
	const before = text.slice(0, caret - query.length - 1);
	return search(query, notes).map(({ path }) => {
		const { name, folder } = split(path);
		const start = `${before}${mention(path)} `;
		return { label: name, detail: folder, action: { kind: "complete", text: start + after.replace(/^ /, ""), caret: start.length } };
	});
}

/** The way pi's own editor writes a file mention. */
function mention(path: string): string {
	return /\s/.test(path) ? `@"${path}"` : `@${path}`;
}

function search(query: string, notes: MentionableNote[]): MentionableNote[] {
	const needle = query.toLowerCase();
	const rank = ({ path }: MentionableNote) => {
		const name = split(path).name.toLowerCase();
		return [name === needle, name.startsWith(needle), name.includes(needle), path.toLowerCase().includes(needle)].indexOf(true);
	};
	return notes
		.map((note) => ({ note, rank: rank(note) }))
		.filter((match) => match.rank !== -1)
		.sort((a, b) => a.rank - b.rank || b.note.stat.mtime - a.note.stat.mtime)
		.map((match) => match.note);
}

function split(path: string): { name: string; folder: string } {
	const slash = path.lastIndexOf("/");
	return { name: path.slice(slash + 1).replace(/\.md$/, ""), folder: path.slice(0, Math.max(slash, 0)) };
}

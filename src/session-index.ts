export interface SessionRecord {
	conversationId: number;
	notePath: string;
	/** What the conversation is about, without the note's name; show it with `conversationName`. */
	title: string;
	createdAt: number;
	updatedAt: number;
}

const TITLE_LENGTH = 60;
const UNTITLED = "New conversation";

export class SessionIndex {
	constructor(
		private records: SessionRecord[],
		private readonly save: (records: SessionRecord[]) => void,
	) {
		// Versions up to 0.10.2 stored the note's name in the default title.
		for (const record of records) if (record.title === `${UNTITLED} (${noteName(record.notePath)})`) record.title = UNTITLED;
	}

	all(): SessionRecord[] {
		return [...this.records].sort((a, b) => b.updatedAt - a.updatedAt);
	}

	forNote(notePath: string): SessionRecord[] {
		return this.all().filter((record) => record.notePath === notePath);
	}

	get(conversationId: number): SessionRecord | undefined {
		return this.records.find((record) => record.conversationId === conversationId);
	}

	add(conversationId: number, notePath: string, now = Date.now()): SessionRecord {
		const record: SessionRecord = {
			conversationId,
			notePath,
			title: UNTITLED,
			createdAt: now,
			updatedAt: now,
		};
		this.records.push(record);
		this.save(this.records);
		return record;
	}

	recordPrompt(conversationId: number, prompt: string, now = Date.now()): void {
		const record = this.get(conversationId);
		if (!record) return;
		if (record.title === UNTITLED) record.title = titleFrom(prompt);
		record.updatedAt = now;
		this.save(this.records);
	}

	rename(conversationId: number, title: string): void {
		const record = this.get(conversationId);
		if (!record) return;
		record.title = title.trim() || UNTITLED;
		this.save(this.records);
	}

	moveNote(oldPath: string, newPath: string): void {
		let changed = false;
		for (const record of this.records) {
			if (record.notePath === oldPath) record.notePath = newPath;
			else if (record.notePath.startsWith(`${oldPath}/`)) record.notePath = newPath + record.notePath.slice(oldPath.length);
			else continue;
			changed = true;
		}
		if (changed) this.save(this.records);
	}

	remove(conversationId: number): void {
		this.records = this.records.filter((record) => record.conversationId !== conversationId);
		this.save(this.records);
	}
}

/** The name a conversation is shown with: its note's name, then its title. Vault-wide conversations have no note. */
export function conversationName({ notePath, title }: { notePath: string; title?: string }): string {
	const note = noteName(notePath);
	return note ? `${note}: ${title ?? UNTITLED}` : (title ?? UNTITLED);
}

export function noteName(notePath: string): string {
	return notePath.replace(/\.md$/, "").split("/").pop()!;
}

function titleFrom(prompt: string): string {
	const line = prompt.trim().split("\n")[0] ?? "";
	return line.length > TITLE_LENGTH ? `${line.slice(0, TITLE_LENGTH)}…` : line || UNTITLED;
}

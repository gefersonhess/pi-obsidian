export interface SessionRecord {
	conversationId: number;
	notePath: string;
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
	) {}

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

function titleFrom(prompt: string): string {
	const line = prompt.trim().split("\n")[0] ?? "";
	return line.length > TITLE_LENGTH ? `${line.slice(0, TITLE_LENGTH)}…` : line || UNTITLED;
}

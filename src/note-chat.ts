import type { ChatState } from "./protocol";
import type { SessionIndex, SessionRecord } from "./session-index";

export interface AgentPort {
	conversation(conversationId: number | undefined, notePath: string): Promise<number>;
	watch(conversationId: number, listener: (state: ChatState) => void): Promise<() => Promise<void>>;
	prompt(conversationId: number, text: string): Promise<unknown>;
	abort(conversationId: number): Promise<unknown>;
}

const EMPTY: ChatState = { blocks: [], busy: false };

/** What the chat sidebar shows: the open note, which of its conversations is selected, and that conversation's state. */
export class NoteChat {
	notePath: string | undefined;
	conversationId: number | undefined;
	state: ChatState = EMPTY;
	private unwatch: (() => Promise<void>) | undefined;
	private generation = 0;

	constructor(
		private readonly agent: AgentPort,
		private readonly sessions: SessionIndex,
		private readonly changed: () => void,
	) {}

	get current(): SessionRecord | undefined {
		return this.conversationId === undefined ? undefined : this.sessions.get(this.conversationId);
	}

	conversations(): SessionRecord[] {
		return this.notePath === undefined ? [] : this.sessions.forNote(this.notePath);
	}

	async showNote(notePath: string): Promise<void> {
		if (notePath === this.notePath) return;
		this.notePath = notePath;
		await this.open(this.sessions.forNote(notePath)[0]);
	}

	async open(record: SessionRecord | undefined): Promise<void> {
		const generation = ++this.generation;
		await this.detach();
		if (record) this.notePath = record.notePath;
		this.conversationId = record?.conversationId;
		this.state = EMPTY;
		this.changed();
		if (record) await this.attach(record.conversationId, generation);
	}

	startNew(): Promise<void> {
		return this.open(undefined);
	}

	async send(text: string): Promise<void> {
		const notePath = this.notePath;
		if (!text.trim() || notePath === undefined) return;
		if (this.conversationId === undefined || !this.unwatch) {
			const id = await this.agent.conversation(this.conversationId, notePath);
			if (!this.sessions.get(id)) this.sessions.add(id, notePath);
			await this.attach(id, this.generation);
		}
		this.sessions.recordPrompt(this.conversationId!, text);
		this.changed();
		await this.agent.prompt(this.conversationId!, text);
	}

	async stop(): Promise<void> {
		if (this.conversationId !== undefined) await this.agent.abort(this.conversationId);
	}

	async dispose(): Promise<void> {
		this.generation++;
		await this.detach();
	}

	private async attach(conversationId: number, generation: number): Promise<void> {
		const notePath = this.notePath!;
		const id = await this.agent.conversation(conversationId, notePath);
		if (id !== conversationId) {
			this.sessions.remove(conversationId);
			this.sessions.add(id, notePath);
		}
		this.conversationId = id;
		const unwatch = await this.agent.watch(id, (state) => {
			if (this.conversationId !== id) return;
			this.state = state;
			this.changed();
		});
		if (generation !== this.generation) {
			await unwatch();
			return;
		}
		this.unwatch = unwatch;
		this.changed();
	}

	private async detach(): Promise<void> {
		const unwatch = this.unwatch;
		this.unwatch = undefined;
		await unwatch?.().catch(() => undefined);
	}
}

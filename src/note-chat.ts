import type { ChatState, CompactResult, ConversationSettings, ImageAttachment, MessageDraft, QueuedMessage, SettingsChange } from "./protocol";
import type { SessionIndex, SessionRecord } from "./session-index";

export interface AgentPort {
	conversation(conversationId: number | undefined, notePath: string): Promise<number>;
	watch(conversationId: number, listener: (state: ChatState) => void): Promise<() => Promise<void>>;
	prompt(conversationId: number, text: string, images: ImageAttachment[]): Promise<unknown>;
	unqueue(conversationId: number, messageId: number): Promise<ImageAttachment[] | undefined>;
	abort(conversationId: number): Promise<unknown>;
	compact(conversationId: number, instructions?: string): Promise<CompactResult>;
	settings(conversationId: number): Promise<ConversationSettings>;
	configure(conversationId: number, change: SettingsChange): Promise<ConversationSettings>;
}

const EMPTY: ChatState = { blocks: [], queued: [], busy: false };

/** What the chat sidebar shows: the open note, which of its conversations is selected, and that conversation's state. */
export class NoteChat {
	/** The note the conversations belong to; "" is the whole vault. */
	notePath: string | undefined;
	conversationId: number | undefined;
	state: ChatState = EMPTY;
	/** The selected conversation's model settings; undefined until it exists. */
	settings: ConversationSettings | undefined;
	/** Choices made before the conversation exists, applied when it is created. */
	pending: SettingsChange = {};
	private unwatch: (() => Promise<void>) | undefined;
	private generation = 0;

	constructor(
		private readonly agent: AgentPort,
		private readonly sessions: SessionIndex,
		private readonly changed: () => void,
		private readonly defaults: () => SettingsChange = () => ({}),
	) {}

	get current(): SessionRecord | undefined {
		return this.conversationId === undefined ? undefined : this.sessions.get(this.conversationId);
	}

	conversations(): SessionRecord[] {
		return this.sessions.forNote(this.notePath ?? "");
	}

	async showNote(notePath: string): Promise<void> {
		if (notePath === this.notePath) return;
		this.notePath = notePath;
		await this.open(this.sessions.forNote(notePath)[0]);
	}

	async open(record: SessionRecord | undefined): Promise<void> {
		const generation = ++this.generation;
		await this.detach();
		if (generation !== this.generation) return;
		if (record) this.notePath = record.notePath;
		this.conversationId = record?.conversationId;
		this.state = EMPTY;
		this.settings = undefined;
		this.pending = {};
		this.changed();
		if (record) await this.attach(record.conversationId, generation);
	}

	startNew(): Promise<void> {
		return this.open(undefined);
	}

	rename(title: string): void {
		if (this.conversationId === undefined) return;
		this.sessions.rename(this.conversationId, title);
		this.changed();
	}

	/** Moves off conversation `id` after it was removed from the index; shows the note's next one. */
	async forget(id: number): Promise<void> {
		if (this.conversationId === id) await this.open(this.conversations()[0]);
		else this.changed();
	}

	async send(text: string, images: ImageAttachment[] = []): Promise<void> {
		const notePath = this.notePath ?? "";
		if (!text.trim() && images.length === 0) return;
		if (this.conversationId === undefined || !this.unwatch) {
			const created = this.conversationId === undefined;
			const id = await this.agent.conversation(this.conversationId, notePath);
			if (!this.sessions.get(id)) this.sessions.add(id, notePath);
			const choices = { ...this.defaults(), ...this.pending };
			if (created && Object.keys(choices).length > 0) await this.agent.configure(id, choices);
			this.pending = {};
			await this.attach(id, this.generation);
		}
		this.sessions.recordPrompt(this.conversationId!, text);
		this.changed();
		await this.agent.prompt(this.conversationId!, text, images);
	}

	/** Changes the model or thinking level of the selected conversation, or of the next one created. */
	async choose(change: SettingsChange): Promise<void> {
		if (this.conversationId === undefined) {
			this.pending = { ...this.pending, ...change };
		} else {
			const id = this.conversationId;
			const settings = await this.agent.configure(id, change);
			if (this.conversationId === id) this.settings = settings;
		}
		this.changed();
	}

	/** Withdraws a queued message; undefined when pi already started on it. */
	async takeBack({ id, text }: QueuedMessage): Promise<MessageDraft | undefined> {
		const images = this.conversationId === undefined ? undefined : await this.agent.unqueue(this.conversationId, id);
		return images && { text, images };
	}

	/** Stops pi and returns the queued messages it withdrew, which stopping would otherwise drop. */
	async stop(): Promise<MessageDraft[]> {
		const id = this.conversationId;
		if (id === undefined) return [];
		const withdrawn = await Promise.all(this.state.queued.map((message) => this.takeBack(message)));
		await this.agent.abort(id);
		return withdrawn.filter((draft) => draft !== undefined);
	}

	/** Summarizes the conversation's earlier messages, keeping what `instructions` ask for. */
	async compact(instructions?: string): Promise<CompactResult> {
		if (this.conversationId === undefined) return "nothing";
		if (this.state.summarizing) throw new Error("already summarizing this conversation.");
		return this.agent.compact(this.conversationId, instructions);
	}

	async dispose(): Promise<void> {
		this.generation++;
		await this.detach();
	}

	private async attach(conversationId: number, generation: number): Promise<void> {
		const notePath = this.notePath ?? "";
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
		const settings = await this.agent.settings(id);
		if (generation !== this.generation || this.conversationId !== id) return;
		this.settings = settings;
		this.changed();
	}

	private async detach(): Promise<void> {
		const unwatch = this.unwatch;
		this.unwatch = undefined;
		await unwatch?.().catch(() => undefined);
	}
}

import { ItemView, MarkdownRenderer, Menu, Notice, setIcon, type TFile, type WorkspaceLeaf } from "obsidian";
import type PiAgentPlugin from "./main";
import type { ChatState } from "./protocol";
import type { SessionRecord } from "./session-index";

export const CHAT_VIEW = "pi-agent-chat";

export class ChatView extends ItemView {
	private note: TFile | null = null;
	private conversationId: number | undefined;
	private state: ChatState = { blocks: [], busy: false };
	private unwatch: (() => Promise<void>) | undefined;
	private titleEl!: HTMLElement;
	private pickerEl!: HTMLButtonElement;
	private messagesEl!: HTMLElement;
	private inputEl!: HTMLTextAreaElement;
	private sendEl!: HTMLButtonElement;
	private statusEl!: HTMLElement;

	constructor(
		leaf: WorkspaceLeaf,
		private readonly plugin: PiAgentPlugin,
	) {
		super(leaf);
	}

	getViewType(): string {
		return CHAT_VIEW;
	}

	getDisplayText(): string {
		return "pi";
	}

	getIcon(): string {
		return "bot";
	}

	async onOpen(): Promise<void> {
		const root = this.contentEl;
		root.empty();
		root.addClass("pi-agent");

		const header = root.createDiv("pi-agent-header");
		const titleRow = header.createDiv("pi-agent-title-row");
		titleRow.createSpan({ cls: "pi-agent-name", text: "pi" });
		this.titleEl = titleRow.createSpan("pi-agent-note");
		const newButton = titleRow.createEl("button", { cls: "pi-agent-icon-button", attr: { "aria-label": "New conversation" } });
		setIcon(newButton, "plus");
		newButton.onclick = () => void this.startNew();
		this.pickerEl = header.createEl("button", { cls: "pi-agent-picker" });
		this.pickerEl.onclick = (event) => this.openPicker(event);

		this.messagesEl = root.createDiv("pi-agent-messages");

		const composer = root.createDiv("pi-agent-composer");
		this.inputEl = composer.createEl("textarea", { attr: { rows: "3", placeholder: "Ask pi about this note…", "aria-label": "Message pi" } });
		this.inputEl.onkeydown = (event) => {
			if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
				event.preventDefault();
				void this.send();
			}
		};
		const footer = composer.createDiv("pi-agent-footer");
		this.statusEl = footer.createSpan("pi-agent-status");
		this.sendEl = footer.createEl("button", { cls: "mod-cta", text: "Send" });
		this.sendEl.onclick = () => void (this.state.busy ? this.stop() : this.send());

		this.showNote(this.app.workspace.getActiveFile());
		void this.plugin.agent
			.start()
			.then((ready) => this.statusEl.setText(`${ready.model ?? "no default model"} · ${ready.extensions.length} pi plugins`))
			.catch((error: Error) => this.statusEl.setText(`Agent not running: ${error.message.slice(0, 120)}`));
	}

	async onClose(): Promise<void> {
		await this.detach();
	}

	showNote(note: TFile | null): void {
		if (!note || note.extension !== "md" || note.path === this.note?.path) return;
		this.note = note;
		this.titleEl?.setText(`· ${note.basename}`);
		void this.open(this.plugin.sessions.forNote(note.path)[0]);
	}

	async open(record: SessionRecord | undefined): Promise<void> {
		await this.detach();
		this.conversationId = record?.conversationId;
		this.render({ blocks: [], busy: false });
		this.updatePicker();
		if (record && this.note) await this.attach(record.conversationId);
	}

	private async attach(conversationId: number): Promise<void> {
		const note = this.note!;
		const id = await this.plugin.agent.conversation(conversationId, note.path);
		if (id !== conversationId) {
			this.plugin.sessions.remove(conversationId);
			this.plugin.sessions.add(id, note.path);
		}
		this.conversationId = id;
		this.unwatch = await this.plugin.agent.watch(id, (state) => {
			if (this.conversationId === id) this.render(state);
		});
		this.updatePicker();
	}

	private async detach(): Promise<void> {
		const unwatch = this.unwatch;
		this.unwatch = undefined;
		await unwatch?.().catch(() => undefined);
	}

	private async startNew(): Promise<void> {
		await this.open(undefined);
		this.inputEl.focus();
	}

	private async send(): Promise<void> {
		const text = this.inputEl.value.trim();
		if (!text || !this.note) return;
		this.inputEl.value = "";
		try {
			if (this.conversationId === undefined || !this.unwatch) {
				const id = await this.plugin.agent.conversation(this.conversationId, this.note.path);
				if (!this.plugin.sessions.get(id)) this.plugin.sessions.add(id, this.note.path);
				await this.attach(id);
			}
			this.plugin.sessions.recordPrompt(this.conversationId!, text);
			this.updatePicker();
			await this.plugin.agent.prompt(this.conversationId!, text);
		} catch (error) {
			this.inputEl.value = text;
			new Notice(`pi: ${(error as Error).message}`);
		}
	}

	private async stop(): Promise<void> {
		if (this.conversationId !== undefined) await this.plugin.agent.abort(this.conversationId);
	}

	private openPicker(event: MouseEvent): void {
		if (!this.note) return;
		const menu = new Menu();
		for (const record of this.plugin.sessions.forNote(this.note.path)) {
			menu.addItem((item) =>
				item
					.setTitle(`${record.title} · ${ago(record.updatedAt)}`)
					.setChecked(record.conversationId === this.conversationId)
					.onClick(() => void this.open(record)),
			);
		}
		menu.addSeparator();
		menu.addItem((item) => item.setTitle("New conversation in this note").setIcon("plus").onClick(() => void this.startNew()));
		menu.addItem((item) => item.setTitle("Browse all conversations…").setIcon("search").onClick(() => this.plugin.browseConversations()));
		menu.showAtMouseEvent(event);
	}

	private updatePicker(): void {
		if (!this.note) return;
		const count = this.plugin.sessions.forNote(this.note.path).length;
		const current = this.conversationId === undefined ? undefined : this.plugin.sessions.get(this.conversationId);
		const noun = count === 1 ? "conversation" : "conversations";
		this.pickerEl.setText(`${current?.title ?? "New conversation"} · ${count} ${noun} in this note ▾`);
	}

	private render(state: ChatState): void {
		this.state = state;
		this.sendEl.setText(state.busy ? "Stop" : "Send");
		this.messagesEl.empty();
		if (state.blocks.length === 0) {
			this.messagesEl.createDiv({ cls: "pi-agent-empty", text: "Start a conversation about this note." });
		}
		for (const block of state.blocks) {
			if (block.kind === "user") this.messagesEl.createDiv({ cls: "pi-agent-user", text: block.text });
			else if (block.kind === "tool") this.messagesEl.createDiv({ cls: `pi-agent-tool is-${block.status}`, text: `${toolMark[block.status]} ${block.text}` });
			else if (block.kind === "notice") this.messagesEl.createDiv({ cls: "pi-agent-notice", text: block.text });
			else void MarkdownRenderer.render(this.app, block.text, this.messagesEl.createDiv("pi-agent-assistant"), this.note?.path ?? "", this);
		}
		if (state.busy) this.messagesEl.createDiv({ cls: "pi-agent-working", text: "pi is working…" });
		this.messagesEl.scrollTop = this.messagesEl.scrollHeight;
	}
}

const toolMark = { running: "…", done: "✓", error: "✗" } as const;

function ago(time: number): string {
	const minutes = Math.round((Date.now() - time) / 60000);
	if (minutes < 1) return "now";
	if (minutes < 60) return `${minutes} min`;
	if (minutes < 60 * 24) return `${Math.round(minutes / 60)} h`;
	return `${Math.round(minutes / 1440)} d`;
}

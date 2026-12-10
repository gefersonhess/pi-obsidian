import { ItemView, MarkdownRenderer, Menu, Notice, setIcon, type TFile, type WorkspaceLeaf } from "obsidian";
import type PiAgentPlugin from "./main";
import { NoteChat } from "./note-chat";
import type { SessionRecord } from "./session-index";

export const CHAT_VIEW = "pi-agent-chat";

export class ChatView extends ItemView {
	private chat: NoteChat;
	private noteNameEl!: HTMLElement;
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
		this.chat = new NoteChat(plugin.agent, plugin.sessions, () => this.render());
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
		this.noteNameEl = titleRow.createSpan("pi-agent-note");
		const newButton = titleRow.createEl("button", { cls: "pi-agent-icon-button", attr: { "aria-label": "New conversation" } });
		setIcon(newButton, "plus");
		newButton.onclick = () => void this.chat.startNew().then(() => this.inputEl.focus());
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
		this.sendEl.onclick = () => void (this.chat.state.busy ? this.chat.stop() : this.send());

		this.render();
		this.showNote(this.app.workspace.getActiveFile());
		void this.plugin.agent
			.start()
			.then((ready) => this.statusEl.setText(`${ready.model ?? "no default model"} · ${ready.extensions.length} pi plugins · ${ready.resources.skills.length} skills`))
			.catch((error: Error) => this.statusEl.setText(`Agent not running: ${error.message.slice(0, 120)}`));
	}

	async onClose(): Promise<void> {
		await this.chat.dispose();
	}

	showNote(note: TFile | null): void {
		if (note?.extension !== "md") return;
		void this.chat.showNote(note.path).catch((error: Error) => new Notice(`pi: ${error.message}`));
	}

	openConversation(record: SessionRecord): Promise<void> {
		return this.chat.open(record);
	}

	private async send(): Promise<void> {
		const text = this.inputEl.value.trim();
		if (!text) return;
		this.inputEl.value = "";
		try {
			await this.chat.send(text);
		} catch (error) {
			this.inputEl.value = text;
			new Notice(`pi: ${(error as Error).message}`);
		}
	}

	private openPicker(event: MouseEvent): void {
		if (this.chat.notePath === undefined) return;
		const menu = new Menu();
		for (const record of this.chat.conversations()) {
			menu.addItem((item) =>
				item
					.setTitle(`${record.title} · ${ago(record.updatedAt)}`)
					.setChecked(record.conversationId === this.chat.conversationId)
					.onClick(() => void this.chat.open(record)),
			);
		}
		menu.addSeparator();
		menu.addItem((item) => item.setTitle("New conversation in this note").setIcon("plus").onClick(() => void this.chat.startNew()));
		menu.addItem((item) => item.setTitle("Browse all conversations…").setIcon("search").onClick(() => this.plugin.browseConversations()));
		menu.showAtMouseEvent(event);
	}

	private render(): void {
		if (!this.messagesEl) return;
		const { notePath, state } = this.chat;
		const count = this.chat.conversations().length;
		this.noteNameEl.setText(notePath ? `· ${notePath.replace(/\.md$/, "").split("/").pop()}` : "");
		this.pickerEl.setText(`${this.chat.current?.title ?? "New conversation"} · ${count} ${count === 1 ? "conversation" : "conversations"} in this note ▾`);
		this.sendEl.setText(state.busy ? "Stop" : "Send");
		this.messagesEl.empty();
		if (state.blocks.length === 0) {
			this.messagesEl.createDiv({ cls: "pi-agent-empty", text: "Start a conversation about this note. /skill:name and your prompt templates work here." });
		}
		for (const block of state.blocks) {
			if (block.kind === "user") this.messagesEl.createDiv({ cls: "pi-agent-user", text: block.text });
			else if (block.kind === "tool") this.messagesEl.createDiv({ cls: `pi-agent-tool is-${block.status}`, text: `${toolMark[block.status]} ${block.text}` });
			else if (block.kind === "notice") this.messagesEl.createDiv({ cls: "pi-agent-notice", text: block.text });
			else void MarkdownRenderer.render(this.app, block.text, this.messagesEl.createDiv("pi-agent-assistant"), notePath ?? "", this);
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

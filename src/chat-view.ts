import { ItemView, MarkdownRenderer, Menu, Notice, setIcon, type TFile, type WorkspaceLeaf } from "obsidian";
import type { ReadyInfo } from "./agent-client";
import { type SlashItem, slashSuggestions } from "./slash-commands";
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
	private menuEl!: HTMLElement;
	private ready: ReadyInfo | undefined;
	private models: string[] = [];
	private loadingModels = false;
	private suggestions: SlashItem[] = [];
	private selected = 0;

	constructor(
		leaf: WorkspaceLeaf,
		private readonly plugin: PiAgentPlugin,
	) {
		super(leaf);
		this.chat = new NoteChat(plugin.agent, plugin.sessions, () => this.render(), () =>
			plugin.settings.defaultModel ? { model: plugin.settings.defaultModel } : {},
		);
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
		this.menuEl = composer.createDiv({ cls: "pi-agent-slash", attr: { role: "listbox", "aria-label": "Commands" } });
		this.inputEl = composer.createEl("textarea", { attr: { rows: "3", placeholder: "Ask pi… Type / for commands", "aria-label": "Message pi" } });
		this.inputEl.oninput = () => this.updateMenu();
		this.inputEl.onblur = () => window.setTimeout(() => this.closeMenu(), 150);
		this.inputEl.onkeydown = (event) => {
			if (event.isComposing) return;
			if (this.suggestions.length > 0) {
				if (event.key === "ArrowDown" || event.key === "ArrowUp") {
					event.preventDefault();
					const step = event.key === "ArrowDown" ? 1 : -1;
					this.selected = (this.selected + step + this.suggestions.length) % this.suggestions.length;
					this.renderMenu();
					return;
				}
				if (event.key === "Enter" || event.key === "Tab") {
					event.preventDefault();
					void this.applySuggestion(this.suggestions[this.selected]!);
					return;
				}
				if (event.key === "Escape") {
					event.preventDefault();
					this.closeMenu();
					return;
				}
			}
			if (event.key === "Enter" && !event.shiftKey) {
				event.preventDefault();
				void this.send();
			}
		};
		const footer = composer.createDiv("pi-agent-footer");
		this.statusEl = footer.createSpan("pi-agent-status");
		this.sendEl = footer.createEl("button", { cls: "mod-cta", text: "Send" });
		this.sendEl.onclick = () => void (this.chat.state.busy ? this.chat.stop() : this.send());

		this.render();
		const note = this.app.workspace.getActiveFile();
		void this.chat.showNote(note?.extension === "md" ? note.path : "").catch((error: Error) => new Notice(`pi: ${error.message}`));
		void this.plugin
			.ensureAgent()
			.then(() => this.plugin.agent.start())
			.then((ready) => {
				this.ready = ready;
				this.render();
				this.loadModels();
			})
			.catch((error: Error) => this.statusEl.setText(`Agent not running: ${error.message.slice(0, 120)}`));
	}

	private loadModels(): void {
		if (this.loadingModels) return;
		this.loadingModels = true;
		void this.plugin.agent
			.models()
			.then((models) => {
				this.models = models;
				if (this.inputEl.value.startsWith("/")) this.updateMenu();
			})
			.catch((error: Error) => new Notice(`pi: couldn't list models: ${error.message}`))
			.finally(() => (this.loadingModels = false));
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

	focusInput(): void {
		this.inputEl?.focus();
	}

	private async send(): Promise<void> {
		const text = this.inputEl.value.trim();
		if (!text) return;
		const command = /^\/(model|thinking|new)\b/.exec(text)?.[1];
		if (command) {
			new Notice(command === "new" ? "pi: pick /new from the menu." : `pi: no ${command === "model" ? "model" : "thinking level"} matches "${text.slice(command.length + 2)}".`);
			return;
		}
		this.inputEl.value = "";
		try {
			await this.chat.send(text);
		} catch (error) {
			this.inputEl.value = text;
			new Notice(`pi: ${(error as Error).message}`);
		}
	}

	private updateMenu(): void {
		if (this.models.length === 0 && this.ready && this.inputEl.value.startsWith("/model")) this.loadModels();
		const resources = this.ready?.resources;
		this.suggestions =
			slashSuggestions(this.inputEl.value, {
				models: this.models,
				thinkingLevels: this.chat.settings?.thinkingLevels ?? THINKING_LEVELS,
				skills: resources?.skills ?? [],
				prompts: resources?.prompts ?? [],
			}) ?? [];
		this.selected = 0;
		this.renderMenu();
	}

	private closeMenu(): void {
		this.suggestions = [];
		this.renderMenu();
	}

	private renderMenu(): void {
		this.menuEl.empty();
		this.menuEl.toggleClass("is-open", this.suggestions.length > 0);
		this.suggestions.slice(0, 50).forEach((item, index) => {
			const row = this.menuEl.createDiv({ cls: "pi-agent-slash-item", attr: { role: "option", "aria-selected": String(index === this.selected) } });
			row.toggleClass("is-selected", index === this.selected);
			row.createSpan({ cls: "pi-agent-slash-label", text: item.label });
			row.createSpan({ cls: "pi-agent-slash-detail", text: item.detail });
			row.onmousedown = (event) => {
				event.preventDefault();
				void this.applySuggestion(item);
			};
			if (index === this.selected) row.scrollIntoView({ block: "nearest" });
		});
	}

	private async applySuggestion(item: SlashItem): Promise<void> {
		const { action } = item;
		if (action.kind === "complete") {
			this.inputEl.value = action.text;
			this.updateMenu();
			this.inputEl.focus();
			return;
		}
		this.inputEl.value = "";
		this.closeMenu();
		try {
			if (action.kind === "model") await this.chat.choose({ model: action.model });
			else if (action.kind === "thinking") await this.chat.choose({ thinkingLevel: action.level });
			else await this.chat.startNew();
		} catch (error) {
			new Notice(`pi: ${(error as Error).message}`);
		}
		this.inputEl.focus();
	}

	private model(): string {
		return this.chat.settings?.model ?? this.chat.pending.model ?? this.plugin.settings.defaultModel ?? this.ready?.model ?? "pi's default model";
	}

	private thinking(): string {
		return this.chat.settings?.thinkingLevel ?? this.chat.pending.thinkingLevel ?? "default";
	}

	private where(): string {
		return this.chat.notePath ? "in this note" : "about the vault";
	}

	private openPicker(event: MouseEvent): void {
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
		menu.addItem((item) => item.setTitle(`New conversation ${this.where()}`).setIcon("plus").onClick(() => void this.chat.startNew()));
		menu.addItem((item) => item.setTitle("Browse all conversations…").setIcon("search").onClick(() => this.plugin.browseConversations()));
		menu.showAtMouseEvent(event);
	}

	private render(): void {
		if (!this.messagesEl) return;
		const { notePath, state } = this.chat;
		const count = this.chat.conversations().length;
		this.noteNameEl.setText(`· ${notePath ? notePath.replace(/\.md$/, "").split("/").pop() : "Vault"}`);
		this.pickerEl.setText(`${this.chat.current?.title ?? "New conversation"} · ${count} ${count === 1 ? "conversation" : "conversations"} ${this.where()} ▾`);
		this.sendEl.setText(state.busy ? "Stop" : "Send");
		if (this.ready) this.statusEl.setText(`${this.model()} · thinking ${this.thinking()} · ${this.ready.extensions.length} pi plugins`);
		this.messagesEl.empty();
		if (state.blocks.length === 0) {
			this.messagesEl.createDiv({ cls: "pi-agent-empty", text: `Start a conversation about ${this.chat.notePath ? "this note" : "your vault"}. Type / to pick the model, thinking level, a skill or a prompt template.` });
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

const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high"];

const toolMark = { running: "…", done: "✓", error: "✗" } as const;

function ago(time: number): string {
	const minutes = Math.round((Date.now() - time) / 60000);
	if (minutes < 1) return "now";
	if (minutes < 60) return `${minutes} min`;
	if (minutes < 60 * 24) return `${Math.round(minutes / 60)} h`;
	return `${Math.round(minutes / 1440)} d`;
}

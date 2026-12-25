import { ItemView, MarkdownRenderer, Menu, Modal, Notice, setIcon, type App, type TFile, type WorkspaceLeaf } from "obsidian";
import type { ReadyInfo } from "./agent-client";
import { dataUrl } from "./attachments";
import { changesEl } from "./changes";
import { ChoiceModal } from "./choice-modal";
import { ImageTray } from "./image-tray";
import { DEFAULT_THINKING_LEVEL, type Block, type ChatState, type MessageDraft, type NoteChange, type QueuedMessage } from "./protocol";
import { type SlashItem, slashSuggestions } from "./slash-commands";
import type PiAgentPlugin from "./main";
import { NoteChat } from "./note-chat";
import { mentionSuggestions } from "./note-mentions";
import { conversationName, noteName, type SessionRecord } from "./session-index";

export const CHAT_VIEW = "pi-agent-chat";

export class ChatView extends ItemView {
	/** Notes open beside the chat, never in place of it. */
	navigation = false;
	private chat: NoteChat;
	private noteNameEl!: HTMLElement;
	private pickerEl!: HTMLButtonElement;
	private messagesEl!: HTMLElement;
	private trailerEl!: HTMLElement;
	private queueEl!: HTMLElement;
	private renderedQueue = "[]";
	private rendered: { key: string; el: HTMLElement }[] = [];
	private openDetails = new Set<number>();
	private openChanges = new Set<number>();
	private shownConversation: number | undefined;
	private tray!: ImageTray;
	private inputEl!: HTMLTextAreaElement;
	private sendEl!: HTMLButtonElement;
	private statusEl!: HTMLElement;
	private contextEl!: HTMLElement;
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
		const top = header.createDiv("pi-agent-top-row");
		this.noteNameEl = top.createDiv("pi-agent-note");
		this.contextEl = top.createSpan("pi-agent-context");
		const row = header.createDiv("pi-agent-title-row");
		this.pickerEl = row.createEl("button", { cls: "pi-agent-picker", attr: { "aria-label": "Switch conversation" } });
		this.pickerEl.onclick = (event) => this.openPicker(event);
		const newButton = row.createEl("button", { cls: "pi-agent-icon-button clickable-icon", attr: { "aria-label": "New conversation" } });
		setIcon(newButton, "square-pen");
		newButton.onclick = () => void this.chat.startNew().then(() => this.inputEl.focus());

		this.messagesEl = root.createDiv("pi-agent-messages");
		this.trailerEl = this.messagesEl.createDiv("pi-agent-trailer");
		this.messagesEl.onclick = (event) => this.followLink(event);

		this.queueEl = root.createDiv({ cls: "pi-agent-queue", attr: { "aria-label": "Queued messages" } });

		const composer = root.createDiv("pi-agent-composer");
		this.menuEl = composer.createDiv({ cls: "pi-agent-slash", attr: { role: "listbox", "aria-label": "Suggestions" } });
		this.tray = new ImageTray(composer);
		this.inputEl = composer.createEl("textarea", { attr: { rows: "2", placeholder: "Ask pi… Type / for commands, @ for notes", "aria-label": "Message pi" } });
		this.inputEl.oninput = () => {
			this.fitInput();
			this.updateMenu();
		};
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
			if (event.key === "Escape" && (this.chat.state.busy || this.chat.state.summarizing === "manual")) {
				event.preventDefault();
				void this.stop();
			}
		};
		const footer = composer.createDiv("pi-agent-footer");
		this.statusEl = footer.createSpan("pi-agent-status");
		this.sendEl = footer.createEl("button", { cls: "mod-cta pi-agent-send" });
		this.sendEl.onclick = () => void (this.chat.state.busy ? this.stop() : this.send());

		this.register(this.plugin.agent.onStatus((id) => id === this.chat.conversationId && this.render()));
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

	/** Shows the conversation, with the note it belongs to open in the editor. */
	async openConversation(record: SessionRecord): Promise<void> {
		await this.plugin.openNote(record.notePath);
		await this.chat.open(record);
		this.focusInput();
	}

	/** Moves off conversation `id` after it was deleted. */
	forget(id: number): Promise<void> {
		return this.chat.forget(id);
	}

	get notePath(): string {
		return this.chat.notePath ?? "";
	}

	get conversationId(): number | undefined {
		return this.chat.conversationId;
	}

	/** Puts `text` in the message box and focuses it, with the cursor at the end. */
	prefill(text: string): void {
		this.inputEl.value = text + this.inputEl.value;
		this.fitInput();
		this.inputEl.focus();
		this.inputEl.setSelectionRange(text.length, text.length);
	}

	focusInput(): void {
		// Obsidian moves focus to the leaf after revealLeaf settles, so focus on the next frame.
		window.requestAnimationFrame(() => this.inputEl?.focus());
	}

	private async send(): Promise<void> {
		const text = this.inputEl.value.trim();
		if (!text && this.tray.empty) return;
		const command = /^\/(model|thinking|new)\b/.exec(text)?.[1];
		if (command) {
			new Notice(command === "new" ? "pi: pick /new from the menu." : `pi: no ${command === "model" ? "model" : "thinking level"} matches "${text.slice(command.length + 2)}".`);
			return;
		}
		const compact = /^\/compact(?:\s+([\s\S]+))?$/.exec(text);
		if (compact) {
			this.inputEl.value = "";
			this.fitInput();
			return this.compact(compact[1]);
		}
		const images = this.tray.take();
		this.inputEl.value = "";
		this.fitInput();
		try {
			await this.chat.send(text, await Promise.all(images.map((image) => image.content)));
		} catch (error) {
			this.tray.restore(images);
			this.inputEl.value = text;
			this.fitInput();
			new Notice(`pi: ${(error as Error).message}`);
		}
	}

	private async compact(instructions?: string): Promise<void> {
		try {
			const result = await this.chat.compact(instructions);
			if (result === "nothing") new Notice("pi: nothing to summarize yet. The latest messages, about 20,000 tokens, always stay as they are.");
		} catch (error) {
			new Notice(`pi: couldn't summarize: ${(error as Error).message}`);
		}
	}

	private async stop(): Promise<void> {
		try {
			this.returnToInput(await this.chat.stop());
		} catch (error) {
			new Notice(`pi: ${(error as Error).message}`);
		}
	}

	private async takeBack(message: QueuedMessage): Promise<void> {
		try {
			const draft = await this.chat.takeBack(message);
			if (draft) this.returnToInput([draft]);
			else new Notice("pi already started on that message.");
		} catch (error) {
			new Notice(`pi: ${(error as Error).message}`);
		}
	}

	private returnToInput(messages: MessageDraft[]): void {
		this.tray.restore(messages.flatMap(({ images }) => images.map((image) => ({ name: "image", content: Promise.resolve(image) }))));
		const text = messages.flatMap((message) => message.text || []).join("\n\n");
		if (!text) return;
		this.prefill(this.inputEl.value ? `${text}\n\n` : text);
	}

	private fitInput(): void {
		this.inputEl.style.height = "auto";
		this.inputEl.style.height = `${Math.min(this.inputEl.scrollHeight + 2, 240)}px`;
	}

	private followLink(event: MouseEvent): void {
		const link = (event.target as HTMLElement).closest("a.internal-link");
		const target = link?.getAttribute("data-href") ?? link?.getAttribute("href");
		if (!target) return;
		event.preventDefault();
		void this.app.workspace.openLinkText(target, this.chat.notePath ?? "", event.ctrlKey || event.metaKey);
	}

	private updateMenu(): void {
		if (this.models.length === 0 && this.ready && this.inputEl.value.startsWith("/model")) this.loadModels();
		const resources = this.ready?.resources;
		const items =
			slashSuggestions(this.inputEl.value, {
				models: this.models,
				thinkingLevels: this.chat.settings?.thinkingLevels ?? THINKING_LEVELS,
				skills: resources?.skills ?? [],
				prompts: resources?.prompts ?? [],
				commands: this.ready?.commands,
			}) ??
			mentionSuggestions(this.inputEl.value, this.inputEl.selectionStart, this.app.vault.getMarkdownFiles()) ??
			[];
		this.suggestions = items.slice(0, 50);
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
		this.suggestions.forEach((item, index) => {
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
			const caret = action.caret ?? action.text.length;
			this.inputEl.setSelectionRange(caret, caret);
			this.fitInput();
			this.updateMenu();
			this.inputEl.focus();
			return;
		}
		this.inputEl.value = "";
		this.closeMenu();
		try {
			if (action.kind === "model") await this.chat.choose({ model: action.model });
			else if (action.kind === "thinking") await this.chat.choose({ thinkingLevel: action.level });
			else if (action.kind === "compact") void this.compact();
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
		return this.chat.settings?.thinkingLevel ?? this.chat.pending.thinkingLevel ?? DEFAULT_THINKING_LEVEL;
	}

	private where(): string {
		return this.chat.notePath ? "in this note" : "about the vault";
	}

	private openPicker(event: MouseEvent): void {
		const menu = new Menu();
		for (const record of this.chat.conversations()) {
			menu.addItem((item) =>
				item
					.setTitle(`${conversationName(record)} · ${ago(record.updatedAt)}`)
					.setChecked(record.conversationId === this.chat.conversationId)
					.onClick(() => void this.openConversation(record)),
			);
		}
		menu.addSeparator();
		menu.addItem((item) => item.setTitle(`New conversation ${this.where()}`).setIcon("plus").onClick(() => void this.chat.startNew()));
		if (this.chat.current) {
			const current = this.chat.current;
			menu.addItem((item) =>
				item
					.setTitle("Rename conversation…")
					.setIcon("pencil")
					.onClick(() => new RenameConversationModal(this.app, current.title, (title) => this.chat.rename(title)).open()),
			);
			menu.addItem((item) =>
				item
					.setTitle("Delete conversation…")
					.setIcon("trash")
					.onClick(() => void this.plugin.deleteConversation(current)),
			);
		}
		menu.addItem((item) => item.setTitle("Browse all conversations…").setIcon("search").onClick(() => this.plugin.browseConversations()));
		menu.addSeparator();
		menu.addItem((item) => item.setTitle("Open a pi terminal session…").setIcon("terminal").onClick(() => void this.plugin.openTerminalSession()));
		if (this.chat.conversationId !== undefined)
			menu.addItem((item) => item.setTitle("Continue in the terminal").setIcon("square-terminal").onClick(() => void this.plugin.continueInTerminal()));
		menu.showAtMouseEvent(event);
	}

	private render(): void {
		if (!this.messagesEl) return;
		const { notePath, state } = this.chat;
		const count = this.chat.conversations().length;
		this.noteNameEl.setText(notePath ? noteName(notePath) : "Vault");
		this.pickerEl.setText(conversationName(this.chat.current ?? { notePath: notePath ?? "" }));
		this.pickerEl.setAttr("title", `${count} ${count === 1 ? "conversation" : "conversations"} ${this.where()}`);
		this.sendEl.setText(state.busy ? "Stop" : "Send");
		this.sendEl.toggleClass("is-busy", state.busy);
		this.renderStatus();
		this.renderContext();
		this.renderMessages(state);
		this.renderQueue(state.queued);
	}

	private renderContext(): void {
		const tokens = this.chat.state.contextTokens;
		const contextWindow = this.chat.settings?.contextWindow;
		this.contextEl.empty();
		if (tokens === undefined) return;
		const used = tokens.toLocaleString();
		this.contextEl.setText(contextWindow ? `${Math.min(100, Math.ceil((tokens / contextWindow) * 100))}% context` : `${used} tokens`);
		this.contextEl.setAttr(
			"aria-label",
			`About ${used}${contextWindow ? ` of ${contextWindow.toLocaleString()}` : ""} tokens used. pi summarizes earlier messages when it runs short; /compact does it now.`,
		);
	}

	private renderQueue(queued: QueuedMessage[]): void {
		const key = JSON.stringify(queued);
		if (key === this.renderedQueue) return;
		this.renderedQueue = key;
		const messages = this.messagesEl;
		const atBottom = messages.scrollHeight - messages.scrollTop - messages.clientHeight < 48;
		this.queueEl.empty();
		for (const message of queued) {
			const row = this.queueEl.createDiv("pi-agent-queued");
			row.createSpan({ cls: "pi-agent-queued-label", text: "Queued" });
			const images = message.images && `${message.images} ${message.images === 1 ? "image" : "images"}`;
			row.createSpan({ cls: "pi-agent-queued-text", text: [images, message.text].filter(Boolean).join(" · "), attr: { title: message.text } });
			const back = row.createEl("button", { cls: "clickable-icon", attr: { "aria-label": "Take back" } });
			setIcon(back, "x");
			back.onclick = () => void this.takeBack(message);
		}
		if (atBottom) messages.scrollTop = messages.scrollHeight;
	}

	private renderStatus(): void {
		if (!this.ready) {
			if (!this.statusEl.getText()) this.statusEl.setText("Starting pi…");
			return;
		}
		this.statusEl.empty();
		this.statusEl.setAttr("title", `Thinking ${this.thinking()}. ${this.ready.extensions.length} pi plugins, ${this.ready.resources.skills.length} skills. Click or type /model or /thinking to change.`);
		const modelEl = this.statusEl.createSpan({ cls: "pi-agent-status-link", text: this.model(), attr: { title: "Click to switch model" } });
		modelEl.onclick = () => void this.pickModel();
		this.statusEl.createSpan({ text: " · " });
		const thinkingEl = this.statusEl.createSpan({
			cls: "pi-agent-status-link",
			text: `thinking ${this.thinking()}`,
			attr: { title: "Click to change thinking level" },
		});
		thinkingEl.onclick = (event) => this.pickThinking(event);
		const mode = this.plugin.agent.status(this.chat.conversationId).get("mode") ?? this.chat.state.mode;
		if (mode === undefined && this.modes().length === 0) return;
		this.statusEl.createSpan({ text: " · " });
		const modeEl = this.statusEl.createSpan({
			cls: `pi-agent-status-link pi-agent-mode${mode ? ` pi-agent-mode-${mode}` : ""}`,
			text: mode ? `${mode} mode` : "mode",
			attr: { title: "Click to switch workflow mode" },
		});
		modeEl.onclick = (event) => this.pickMode(event, mode);
	}

	/** Workflow modes from pi-modes, read from its slash commands ("Switch to build mode"). */
	private modes(): string[] {
		return (this.ready?.commands ?? []).filter((command) => /^Switch to \S+ mode$/.test(command.description)).map((command) => command.name);
	}

	private pickMode(event: MouseEvent, current: string | undefined): void {
		const menu = new Menu();
		for (const mode of this.modes()) {
			menu.addItem((item) =>
				item
					.setTitle(mode)
					.setChecked(mode === current)
					.onClick(() => void this.chat.send(`/${mode}`).catch((error: Error) => new Notice(`pi: ${error.message}`))),
			);
		}
		menu.showAtMouseEvent(event);
	}

	private async pickModel(): Promise<void> {
		if (this.models.length === 0) {
			try {
				this.models = await this.plugin.agent.models();
			} catch (error) {
				new Notice(`pi: couldn't list models: ${(error as Error).message}`);
				return;
			}
		}
		new ChoiceModal(this.app, this.models, "Switch conversation model…", (model) => {
			void this.chat.choose({ model }).catch((error: Error) => new Notice(`pi: ${error.message}`));
		}).open();
	}

	private pickThinking(event: MouseEvent): void {
		const levels = this.chat.settings?.thinkingLevels ?? THINKING_LEVELS;
		const current = this.thinking();
		const menu = new Menu();
		for (const level of levels) {
			menu.addItem((item) =>
				item
					.setTitle(level)
					.setChecked(level === current)
					.onClick(() => void this.chat.choose({ thinkingLevel: level }).catch((error: Error) => new Notice(`pi: ${error.message}`))),
			);
		}
		menu.showAtMouseEvent(event);
	}

	private renderMessages({ blocks, busy, summarizing }: ChatState): void {
		const el = this.messagesEl;
		const switched = this.shownConversation !== this.chat.conversationId;
		if (switched) {
			this.shownConversation = this.chat.conversationId;
			this.openDetails.clear();
		}
		const atBottom = switched || el.scrollHeight - el.scrollTop - el.clientHeight < 48;
		blocks.forEach((block, index) => {
			const key = JSON.stringify(block);
			const old = this.rendered[index];
			if (old?.key === key) return;
			const fresh = this.blockEl(block, index);
			if (old) old.el.replaceWith(fresh);
			else el.insertBefore(fresh, this.trailerEl);
			this.rendered[index] = { key, el: fresh };
		});
		for (const gone of this.rendered.splice(blocks.length)) gone.el.remove();

		this.trailerEl.empty();
		this.trailerEl.className = "pi-agent-trailer";
		if (busy || summarizing) {
			const doing = [busy && "working", summarizing && "summarizing earlier messages"].filter(Boolean).join(" and ");
			const hint = busy ? " · Esc to stop" : summarizing === "manual" ? " · Esc to cancel" : "";
			this.trailerEl.addClass("pi-agent-working");
			this.trailerEl.createSpan({ cls: "pi-agent-dots" });
			this.trailerEl.createSpan({ text: `pi is ${doing}${hint}` });
		} else if (blocks.length === 0) {
			this.trailerEl.addClass("pi-agent-empty");
			this.trailerEl.createDiv({ text: `Ask about ${this.chat.notePath ? "this note" : "your vault"}.` });
			this.trailerEl.createDiv({ text: "Type / to pick the model, thinking level, a skill or a prompt template, and @ to mention a note. Shift+Enter adds a line." });
		}
		if (atBottom) el.scrollTop = el.scrollHeight;
	}

	private userEl({ text, images = [] }: Extract<Block, { kind: "user" }>): HTMLElement {
		const el = createDiv("pi-agent-user");
		if (text) el.createDiv({ text });
		if (images.length === 0) return el;
		const row = el.createDiv("pi-agent-images");
		images.forEach((ref, index) => {
			const img = row.createEl("img", { attr: { alt: `Image ${index + 1} sent with this message` } });
			void this.plugin.agent
				.image(this.chat.conversationId!, ref)
				.then((image) => (img.src = dataUrl(image)))
				.catch((error: Error) => img.setAttr("title", error.message));
		});
		return el;
	}

	private async undo(change: NoteChange): Promise<boolean> {
		try {
			await this.plugin.agent.undo(this.shownConversation!, change.id);
			return true;
		} catch (error) {
			new Notice(`pi: couldn't undo: ${(error as Error).message}`);
			return false;
		}
	}

	private blockEl(block: Block, index: number): HTMLElement {
		if (block.kind === "user") return this.userEl(block);
		if (block.kind === "tool") {
			const el = createEl("details", { cls: `pi-agent-tool is-${block.status}` });
			el.open = this.openDetails.has(index);
			el.ontoggle = () => (el.open ? this.openDetails.add(index) : this.openDetails.delete(index));
			const summary = el.createEl("summary", { attr: { "aria-label": "Show the call's arguments and output" } });
			setIcon(summary.createSpan("pi-agent-tool-icon"), toolIcon[block.status]);
			const [name, ...args] = block.text.split(" ");
			summary.createSpan({ cls: "pi-agent-tool-name", text: name });
			if (args.length > 0) summary.createSpan({ cls: "pi-agent-tool-args", text: args.join(" ") });
			el.createDiv({ cls: "pi-agent-tool-label", text: "Arguments" });
			el.createEl("pre", { text: block.args });
			el.createDiv({ cls: "pi-agent-tool-label", text: block.status === "running" ? "Running…" : "Output" });
			if (block.output) el.createEl("pre", { text: block.output });
			return el;
		}
		if (block.kind === "summary") {
			const el = createEl("details", { cls: "pi-agent-summary" });
			el.open = this.openDetails.has(index);
			el.ontoggle = () => (el.open ? this.openDetails.add(index) : this.openDetails.delete(index));
			el.createEl("summary", {
				text: `Earlier messages summarized${block.automatic ? " automatically" : ""}`,
				attr: { "aria-label": "Show the summary pi continues from" },
			});
			void MarkdownRenderer.render(this.app, block.text, el.createDiv("pi-agent-markdown markdown-rendered"), this.chat.notePath ?? "", this);
			return el;
		}
		if (block.kind === "notice") {
			const el = createDiv("pi-agent-notice");
			setIcon(el.createSpan("pi-agent-tool-icon"), "alert-triangle");
			el.createSpan({ text: block.text });
			return el;
		}
		if (block.kind === "changes") {
			return changesEl(block.changes, this.openChanges, {
				open: (path) => void this.plugin.openNote(path),
				undo: (change) => this.undo(change),
			});
		}
		const el = createDiv("pi-agent-assistant");
		void MarkdownRenderer.render(this.app, block.text, el.createDiv("pi-agent-markdown markdown-rendered"), this.chat.notePath ?? "", this);
		const actions = el.createDiv("pi-agent-answer-actions");
		const insert = actions.createEl("button", { cls: "clickable-icon", attr: { "aria-label": "Insert into the note (replaces its selection)" } });
		setIcon(insert, "text-cursor-input");
		insert.onmousedown = (event) => event.preventDefault();
		insert.onclick = () => this.plugin.insertIntoNote(block.text);
		const copy = actions.createEl("button", { cls: "clickable-icon", attr: { "aria-label": "Copy answer" } });
		setIcon(copy, "copy");
		copy.onclick = () => void navigator.clipboard.writeText(block.text).then(() => new Notice("Copied"));
		return el;
	}
}

const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high"];

const toolIcon = { running: "loader", done: "check", error: "x" } as const;

function ago(time: number): string {
	const minutes = Math.round((Date.now() - time) / 60000);
	if (minutes < 1) return "now";
	if (minutes < 60) return `${minutes} min`;
	if (minutes < 60 * 24) return `${Math.round(minutes / 60)} h`;
	return `${Math.round(minutes / 1440)} d`;
}

class RenameConversationModal extends Modal {
	constructor(
		app: App,
		private readonly initial: string,
		private readonly onRename: (title: string) => void,
	) {
		super(app);
	}

	onOpen(): void {
		this.modalEl.addClass("pi-agent-quick");
		this.setTitle("Rename conversation");
		const input = this.contentEl.createEl("input", { type: "text", value: this.initial, attr: { "aria-label": "Conversation title" } });
		input.onkeydown = (event) => {
			if (event.key !== "Enter" || event.isComposing) return;
			event.preventDefault();
			this.onRename(input.value);
			this.close();
		};
		window.setTimeout(() => {
			input.focus();
			input.select();
		});
	}
}

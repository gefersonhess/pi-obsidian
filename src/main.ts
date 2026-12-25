import { join } from "node:path";
import {
	type Editor,
	type EditorPosition,
	FileSystemAdapter,
	type FuzzyMatch,
	FuzzySuggestModal,
	MarkdownView,
	Modal,
	Notice,
	Plugin,
	PluginSettingTab,
	Setting,
	TFile,
	type App,
	type WorkspaceLeaf,
	renderResults,
	setIcon,
} from "obsidian";
import { AgentClient } from "./agent-client";
import { confirm, showDialog } from "./dialogs";
import type { TerminalSession } from "./protocol";
import { ChoiceModal } from "./choice-modal";
import { CHAT_VIEW, ChatView } from "./chat-view";
import { conversationName, SessionIndex, type SessionRecord } from "./session-index";

interface Settings {
	nodePath: string;
	/** `provider/model` for new conversations and quick prompts; unset follows pi's default. */
	defaultModel?: string;
	/** Where the chat opens: the right sidebar, or a split below the note (handy on tall screens). */
	chatPlacement: "sidebar" | "bottom";
}

interface PluginData {
	settings: Settings;
	sessions: SessionRecord[];
}

const DEFAULT_SETTINGS: Settings = { nodePath: "node", chatPlacement: "sidebar" };

export default class PiAgentPlugin extends Plugin {
	settings: Settings = DEFAULT_SETTINGS;
	sessions!: SessionIndex;
	agent!: AgentClient;
	/** The note editor used last, which keeps its selection while the chat has focus. */
	private editor: { editor: Editor; view: MarkdownView } | undefined;

	async onload(): Promise<void> {
		const data = ((await this.loadData()) ?? {}) as Partial<PluginData>;
		this.settings = { ...DEFAULT_SETTINGS, ...data.settings };
		this.sessions = new SessionIndex(data.sessions ?? [], () => void this.persist());
		this.agent = this.createAgent();

		this.registerView(CHAT_VIEW, (leaf) => new ChatView(leaf, this));
		this.addRibbonIcon("bot", "Open pi chat", () => void this.openChat());
		this.addCommand({ id: "open-chat", name: "Open chat for the current note", callback: () => void this.openChat() });
		this.addCommand({ id: "toggle-chat", name: "Toggle chat sidebar", callback: () => void this.toggleChat() });
		this.addCommand({
			id: "quick-prompt",
			name: "Quick prompt (throwaway, acts on the vault)",
			hotkeys: [{ modifiers: ["Mod", "Shift"], key: " " }],
			callback: () => new QuickPromptModal(this.app, this).open(),
		});
		this.addCommand({ id: "browse-conversations", name: "Browse all conversations", callback: () => this.browseConversations() });
		this.addCommand({
			id: "delete-conversation",
			name: "Delete the open conversation",
			checkCallback: (checking) => {
				const id = this.chatViews()[0]?.conversationId;
				const record = id === undefined ? undefined : this.sessions.get(id);
				if (record && !checking) void this.deleteConversation(record);
				return record !== undefined;
			},
		});
		this.addCommand({ id: "restart-agent", name: "Restart the agent", callback: () => void this.restartAgent() });
		this.addCommand({ id: "open-terminal-session", name: "Open a pi terminal session in the chat", callback: () => void this.openTerminalSession() });
		this.addCommand({ id: "continue-in-terminal", name: "Continue this conversation in the terminal", callback: () => void this.continueInTerminal() });
		this.addSettingTab(new PiAgentSettingTab(this.app, this));

		this.addCommand({ id: "ask-selection", name: "Ask pi about the selection", editorCallback: (editor) => void this.askAbout(editor) });
		this.addCommand({ id: "rewrite-selection", name: "Rewrite the selection with pi", editorCallback: (editor, view) => this.rewrite(editor, view.file?.path ?? "") });
		this.registerEvent(
			this.app.workspace.on("editor-menu", (menu, editor, view) => {
				if (!editor.somethingSelected()) return;
				menu.addItem((item) => item.setTitle("Ask pi about the selection").setIcon("bot").onClick(() => void this.askAbout(editor)));
				menu.addItem((item) => item.setTitle("Rewrite with pi…").setIcon("wand").onClick(() => this.rewrite(editor, view.file?.path ?? "")));
			}),
		);
		this.registerEvent(
			this.app.workspace.on("active-leaf-change", (leaf) => {
				if (leaf?.view instanceof MarkdownView) this.editor = { editor: leaf.view.editor, view: leaf.view };
			}),
		);
		this.app.workspace.onLayoutReady(() => {
			const view = this.app.workspace.getActiveViewOfType(MarkdownView);
			if (view) this.editor = { editor: view.editor, view };
		});
		this.registerEvent(this.app.workspace.on("file-open", (file) => this.chatViews().forEach((view) => view.showNote(file))));
		this.registerEvent(this.app.vault.on("rename", (file, oldPath) => this.sessions.moveNote(oldPath, file.path)));
		this.app.workspace.onLayoutReady(() => {
			void this.ensureAgent()
				.then(() => this.agent.start())
				.catch(() => undefined);
		});
	}

	async onunload(): Promise<void> {
		await this.agent.stop();
	}

	async openChat(): Promise<void> {
		await this.ensureAgent();
		let leaf = this.app.workspace.getLeavesOfType(CHAT_VIEW)[0];
		if (!leaf) {
			leaf =
				this.settings.chatPlacement === "bottom"
					? this.app.workspace.getLeaf("split", "horizontal")
					: this.app.workspace.getRightLeaf(false)!;
			await leaf.setViewState({ type: CHAT_VIEW, active: true });
		}
		await this.app.workspace.revealLeaf(leaf);
		if (leaf.view instanceof ChatView) leaf.view.focusInput();
	}

	async toggleChat(): Promise<void> {
		const right = this.app.workspace.rightSplit;
		const leaf = this.app.workspace.getLeavesOfType(CHAT_VIEW)[0];
		if (leaf && leaf.getRoot() === this.app.workspace.rootSplit) leaf.detach();
		else if (leaf && leaf.getRoot() === right && !right.collapsed && leaf.view.containerEl.isShown()) right.collapse();
		else await this.openChat();
	}

	/** Opens the chat with the selection quoted in the message box, ready for a question about it. */
	async askAbout(editor: Editor): Promise<void> {
		const selection = editor.getSelection().trim();
		if (!selection) {
			new Notice("pi: select some text first.");
			return;
		}
		await this.openChat();
		this.chatViews()[0]?.prefill(`${selection.replace(/^/gm, "> ")}\n\n`);
	}

	/** Asks how to change the selection, then replaces it with pi's rewrite. */
	rewrite(editor: Editor, notePath: string): void {
		const passage = editor.getSelection();
		if (!passage.trim()) {
			new Notice("pi: select some text first.");
			return;
		}
		const from = editor.getCursor("from");
		const to = editor.getCursor("to");
		new RewriteModal(this.app, async (request) => {
			const working = new Notice("pi is rewriting the selection…", 0);
			try {
				await this.ensureAgent();
				const text = await this.agent.rewrite(passage, request, notePath, this.settings.defaultModel);
				if (!samePosition(editor.getCursor("from"), from) || editor.getRange(from, to) !== passage) {
					new Notice("pi: the selection changed while pi worked, so nothing was replaced. The rewrite is on the clipboard.", 10000);
					await navigator.clipboard.writeText(text);
					return;
				}
				editor.replaceRange(text, from, to);
				editor.setSelection(from, editor.offsetToPos(editor.posToOffset(from) + text.length));
			} catch (error) {
				new Notice(`pi: couldn't rewrite: ${(error as Error).message}`, 10000);
			} finally {
				working.hide();
			}
		}).open();
	}

	/** Puts `text` into the last note editor: in place of its selection, or at its cursor. */
	insertIntoNote(text: string): void {
		const target = this.editor;
		if (!target || !target.view.file || !this.app.workspace.getLeavesOfType("markdown").some((leaf) => leaf.view === target.view)) {
			new Notice("pi: open a note to insert into.");
			return;
		}
		target.editor.replaceSelection(text);
		new Notice(`pi: inserted into ${target.view.file.basename}.`);
	}

	/** Copies a pi session from the terminal into a new conversation for the chat's note, and opens it. */
	async openTerminalSession(): Promise<void> {
		try {
			await this.ensureAgent();
			const sessions = await this.agent.terminalSessions();
			if (sessions.length === 0) {
				new Notice("pi: no pi sessions in this vault yet. Run pi in the vault folder to start one.");
				return;
			}
			new TerminalSessionModal(this.app, sessions, async (session) => {
				try {
					await this.openChat();
					const notePath = this.chatViews()[0]?.notePath ?? "";
					const id = await this.agent.importSession(session.path, notePath);
					if (this.settings.defaultModel) await this.agent.configure(id, { model: this.settings.defaultModel });
					const record = this.sessions.add(id, notePath);
					this.sessions.recordPrompt(id, session.title);
					await this.chatViews()[0]?.openConversation(record);
				} catch (error) {
					new Notice(`pi: couldn't open that session: ${(error as Error).message}`);
				}
			}).open();
		} catch (error) {
			new Notice(`pi: couldn't list terminal sessions: ${(error as Error).message}`);
		}
	}

	/** Copies the open conversation into a pi session and puts the command that resumes it on the clipboard. */
	async continueInTerminal(): Promise<void> {
		const id = this.chatViews()[0]?.conversationId;
		if (id === undefined) {
			new Notice("pi: open a conversation in the chat first.");
			return;
		}
		try {
			const { sessionId } = await this.agent.exportSession(id);
			const vault = (this.app.vault.adapter as FileSystemAdapter).getBasePath();
			const command = `cd ${JSON.stringify(vault)} && pi --session ${sessionId}`;
			await navigator.clipboard.writeText(command);
			new Notice(`pi: copied the command that continues this conversation in the terminal:\n${command}`, 10000);
		} catch (error) {
			new Notice(`pi: couldn't hand the conversation to the terminal: ${(error as Error).message}`);
		}
	}

	/** Brings the note to the front, reusing its tab when it has one. Does nothing for the vault ("") or a deleted note. */
	async openNote(path: string): Promise<void> {
		const { vault, workspace } = this.app;
		const note = vault.getAbstractFileByPath(path);
		if (!(note instanceof TFile)) return;
		const tabs = workspace.getLeavesOfType("markdown").filter((leaf) => leaf.getViewState().state?.file === path);
		const tab = tabs.find((leaf) => leaf.view.containerEl.isShown()) ?? tabs[0];
		if (tab) workspace.setActiveLeaf(tab, { focus: true });
		else await this.leafForNote().openFile(note);
	}

	/** Where a note opens: the usual tab, or above the chat when no other tab in the editor area is free, so the chat stays visible. */
	private leafForNote(): WorkspaceLeaf {
		const { workspace } = this.app;
		const leaves: WorkspaceLeaf[] = [];
		workspace.iterateRootLeaves((leaf) => void leaves.push(leaf));
		const chat = leaves.find((leaf) => leaf.view instanceof ChatView);
		const taken = leaves.every((leaf) => leaf === chat || leaf.getViewState().pinned);
		return chat && taken ? workspace.createLeafBySplit(chat, "horizontal", true) : workspace.getLeaf(false);
	}

	browseConversations(): void {
		new ConversationModal(
			this.app,
			this.sessions.all(),
			async (record) => {
				await this.openChat();
				await this.chatViews()[0]?.openConversation(record);
			},
			(record) => this.deleteConversation(record),
		).open();
	}

	/** After confirmation, stops the conversation and removes it from the chat's lists; true when deleted. */
	async deleteConversation(record: SessionRecord): Promise<boolean> {
		const ok = await confirm(this.app, "Delete conversation?", `"${conversationName(record)}" disappears from the chat and can't be reopened.`, "Delete");
		if (!ok) return false;
		await this.agent.abort(record.conversationId).catch(() => undefined);
		this.sessions.remove(record.conversationId);
		await Promise.all(this.chatViews().map((view) => view.forget(record.conversationId)));
		new Notice(`pi: deleted "${conversationName(record)}".`);
		return true;
	}

	async quick(text: string): Promise<void> {
		await this.ensureAgent();
		const working = new Notice("pi is working on it…", 0);
		try {
			new Notice(`pi: ${await this.agent.quick(text, this.app.workspace.getActiveFile()?.path, this.settings.defaultModel)}`, 15000);
		} catch (error) {
			new Notice(`pi failed: ${(error as Error).message}`, 15000);
		} finally {
			working.hide();
		}
	}

	async restartAgent(): Promise<void> {
		await this.agent.stop();
		this.agent = this.createAgent();
		const open = this.app.workspace.getLeavesOfType(CHAT_VIEW);
		open.forEach((leaf) => leaf.detach());
		if (open.length > 0) await this.openChat();
	}

	async persist(): Promise<void> {
		await this.saveData({ settings: this.settings, sessions: this.sessions.all() } satisfies PluginData);
	}

	async ensureAgent(): Promise<void> {
		try {
			if (!this.agent.prepare()) return;
			await this.agent.stop();
			const notice = new Notice("Installing the pi agent helper…", 0);
			try {
				await this.agent.install();
			} finally {
				notice.hide();
			}
		} catch (error) {
			new Notice(`pi agent setup failed: ${(error as Error).message}\nIf node or npm can't be found, set the full Node.js path in the plugin settings.`, 0);
			throw error;
		}
	}

	private chatViews(): ChatView[] {
		return this.app.workspace
			.getLeavesOfType(CHAT_VIEW)
			.map((leaf) => leaf.view)
			.filter((view): view is ChatView => view instanceof ChatView);
	}

	private createAgent(): AgentClient {
		const adapter = this.app.vault.adapter as FileSystemAdapter;
		const pluginDir = join(adapter.getBasePath(), this.manifest.dir!);
		return new AgentClient({
			nodePath: this.settings.nodePath,
			agentDir: join(pluginDir, "agent"),
			dataDir: join(pluginDir, "data"),
			vault: adapter.getBasePath(),
			log: (message) => console.error(`[pi-agent] ${message}`),
			dialog: (request) => showDialog(this.app, request),
		});
	}
}

class QuickPromptModal extends Modal {
	constructor(
		app: App,
		private readonly plugin: PiAgentPlugin,
	) {
		super(app);
	}

	onOpen(): void {
		this.modalEl.addClass("pi-agent-quick");
		this.setTitle("π Quick prompt");
		this.contentEl.createDiv({ cls: "pi-agent-quick-hint", text: "Throwaway conversation that acts on your vault. The open note is passed as context." });
		const input = this.contentEl.createEl("input", { type: "text", attr: { placeholder: "Tell pi what to do…", "aria-label": "Quick prompt" } });
		input.onkeydown = (event) => {
			if (event.key !== "Enter" || event.isComposing || !input.value.trim()) return;
			event.preventDefault();
			void this.plugin.quick(input.value.trim());
			this.close();
		};
		window.setTimeout(() => input.focus());
	}
}

function samePosition(a: EditorPosition, b: EditorPosition): boolean {
	return a.line === b.line && a.ch === b.ch;
}

class RewriteModal extends Modal {
	constructor(
		app: App,
		private readonly submit: (request: string) => void,
	) {
		super(app);
	}

	onOpen(): void {
		this.modalEl.addClass("pi-agent-quick");
		this.setTitle("Rewrite with pi");
		this.contentEl.createDiv({ cls: "pi-agent-quick-hint", text: "pi replaces the selected text with its rewrite." });
		const input = this.contentEl.createEl("input", { type: "text", attr: { placeholder: "e.g. make it shorter, fix the grammar, turn it into a list", "aria-label": "How to rewrite" } });
		input.onkeydown = (event) => {
			if (event.key !== "Enter" || event.isComposing || !input.value.trim()) return;
			event.preventDefault();
			this.submit(input.value.trim());
			this.close();
		};
		window.setTimeout(() => input.focus());
	}
}

class TerminalSessionModal extends FuzzySuggestModal<TerminalSession> {
	constructor(
		app: App,
		private readonly sessions: TerminalSession[],
		private readonly choose: (session: TerminalSession) => Promise<void>,
	) {
		super(app);
		this.setPlaceholder("Search pi sessions from the terminal…");
	}

	getItems(): TerminalSession[] {
		return this.sessions;
	}

	getItemText(session: TerminalSession): string {
		return `${session.title || "(empty)"} — ${new Date(session.modified).toLocaleString()} · ${session.messageCount} messages`;
	}

	onChooseItem(session: TerminalSession): void {
		void this.choose(session);
	}
}

class ConversationModal extends FuzzySuggestModal<SessionRecord> {
	constructor(
		app: App,
		private records: SessionRecord[],
		private readonly choose: (record: SessionRecord) => Promise<void>,
		private readonly remove: (record: SessionRecord) => Promise<boolean>,
	) {
		super(app);
		this.setPlaceholder("Search conversations…");
	}

	renderSuggestion(match: FuzzyMatch<SessionRecord>, el: HTMLElement): void {
		el.addClass("pi-agent-conversation-item");
		renderResults(el.createDiv(), this.getItemText(match.item), match.match);
		const trash = el.createEl("button", { cls: "clickable-icon pi-agent-conversation-delete", attr: { "aria-label": "Delete conversation" } });
		setIcon(trash, "trash");
		// Keep the click from also choosing the conversation.
		trash.onmousedown = (event) => event.stopPropagation();
		trash.onclick = async (event) => {
			event.preventDefault();
			event.stopPropagation();
			if (!(await this.remove(match.item))) return;
			this.records = this.records.filter((record) => record !== match.item);
			this.inputEl.dispatchEvent(new Event("input"));
		};
	}

	getItems(): SessionRecord[] {
		return this.records;
	}

	getItemText(record: SessionRecord): string {
		return `${conversationName(record)} — ${record.notePath}`;
	}

	onChooseItem(record: SessionRecord): void {
		void this.choose(record);
	}
}

class PiAgentSettingTab extends PluginSettingTab {
	constructor(
		app: App,
		private readonly plugin: PiAgentPlugin,
	) {
		super(app, plugin);
	}

	display(): void {
		this.containerEl.empty();
		new Setting(this.containerEl)
			.setName("Node.js path")
			.setDesc("Node 22.19 or later runs the agent helper. Use the full path if Obsidian can't find it, for example the output of `which node`.")
			.addText((text) =>
				text.setValue(this.plugin.settings.nodePath).onChange(async (value) => {
					this.plugin.settings.nodePath = value.trim() || DEFAULT_SETTINGS.nodePath;
					await this.plugin.persist();
				}),
			);
		new Setting(this.containerEl)
			.setName("Default model")
			.setDesc(`New conversations and quick prompts use ${this.plugin.settings.defaultModel ?? "pi's default model"}. Each conversation can switch from the chat header.`)
			.addButton((button) =>
				button.setButtonText("Choose").onClick(async () => {
					await this.plugin.ensureAgent();
					const models = await this.plugin.agent.models();
					new ChoiceModal(this.app, models, "Search your pi models…", (model) => void this.setDefaultModel(model)).open();
				}),
			)
			.addButton((button) => button.setButtonText("Use pi's default").onClick(() => void this.setDefaultModel(undefined)));
		new Setting(this.containerEl)
			.setName("Open chat in")
			.setDesc("Below the note suits tall screens. Changing it closes the open chat; reopen it to see the new place.")
			.addDropdown((dropdown) =>
				dropdown
					.addOption("sidebar", "Right sidebar")
					.addOption("bottom", "Below the note")
					.setValue(this.plugin.settings.chatPlacement)
					.onChange(async (value) => {
						this.plugin.settings.chatPlacement = value as Settings["chatPlacement"];
						await this.plugin.persist();
						this.app.workspace.detachLeavesOfType(CHAT_VIEW);
					}),
			);
		new Setting(this.containerEl)
			.setName("Restart the agent")
			.setDesc("Picks up changes to your pi config, logins and plugins.")
			.addButton((button) => button.setButtonText("Restart").onClick(() => void this.plugin.restartAgent()));
	}

	private async setDefaultModel(model: string | undefined): Promise<void> {
		this.plugin.settings.defaultModel = model;
		await this.plugin.persist();
		this.display();
	}
}

import { join } from "node:path";
import { showDialog } from "./dialogs";
import {
	FileSystemAdapter,
	FuzzySuggestModal,
	Modal,
	Notice,
	Plugin,
	PluginSettingTab,
	Setting,
	TFile,
	type App,
} from "obsidian";
import { AgentClient } from "./agent-client";
import { ChoiceModal } from "./choice-modal";
import { CHAT_VIEW, ChatView } from "./chat-view";
import { SessionIndex, type SessionRecord } from "./session-index";

interface Settings {
	nodePath: string;
	/** `provider/model` for new conversations and quick prompts; unset follows pi's default. */
	defaultModel?: string;
}

interface PluginData {
	settings: Settings;
	sessions: SessionRecord[];
}

const DEFAULT_SETTINGS: Settings = { nodePath: "node" };

export default class PiAgentPlugin extends Plugin {
	settings: Settings = DEFAULT_SETTINGS;
	sessions!: SessionIndex;
	agent!: AgentClient;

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
		this.addCommand({ id: "restart-agent", name: "Restart the agent", callback: () => void this.restartAgent() });
		this.addSettingTab(new PiAgentSettingTab(this.app, this));

		this.registerEvent(this.app.workspace.on("file-open", (file) => this.chatViews().forEach((view) => view.showNote(file))));
		this.registerEvent(this.app.vault.on("rename", (file, oldPath) => this.sessions.moveNote(oldPath, file.path)));
	}

	async onunload(): Promise<void> {
		await this.agent.stop();
	}

	async openChat(): Promise<void> {
		await this.ensureAgent();
		let leaf = this.app.workspace.getLeavesOfType(CHAT_VIEW)[0];
		if (!leaf) {
			leaf = this.app.workspace.getRightLeaf(false)!;
			await leaf.setViewState({ type: CHAT_VIEW, active: true });
		}
		await this.app.workspace.revealLeaf(leaf);
		if (leaf.view instanceof ChatView) leaf.view.focusInput();
	}

	async toggleChat(): Promise<void> {
		const right = this.app.workspace.rightSplit;
		const leaf = this.app.workspace.getLeavesOfType(CHAT_VIEW)[0];
		if (leaf && leaf.getRoot() === right && !right.collapsed && leaf.view.containerEl.isShown()) right.collapse();
		else await this.openChat();
	}

	browseConversations(): void {
		new ConversationModal(this.app, this.sessions.all(), async (record) => {
			const note = this.app.vault.getAbstractFileByPath(record.notePath);
			if (note instanceof TFile) await this.app.workspace.getLeaf(false).openFile(note);
			await this.openChat();
			await this.chatViews()[0]?.openConversation(record);
		}).open();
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

class ConversationModal extends FuzzySuggestModal<SessionRecord> {
	constructor(
		app: App,
		private readonly records: SessionRecord[],
		private readonly choose: (record: SessionRecord) => Promise<void>,
	) {
		super(app);
		this.setPlaceholder("Search conversations…");
	}

	getItems(): SessionRecord[] {
		return this.records;
	}

	getItemText(record: SessionRecord): string {
		return `${record.title} — ${record.notePath}`;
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

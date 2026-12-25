import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { spawn } from "node:child_process";
import type { ChatState, CompactResult, ConversationSettings, DialogRequest, ImageAttachment, ImageRef, SettingsChange, TerminalSession } from "./protocol";
import { HostProcess, type HostRecord } from "./host-process";

declare const AGENT_FILES: Record<string, string>;

const EXTRA_PATH = ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"];

export interface AgentClientOptions {
	nodePath: string;
	agentDir: string;
	dataDir: string;
	vault: string;
	log: (message: string) => void;
	/** Shows a dialog an extension opened and resolves with the answer. */
	dialog?: (request: DialogRequest) => Promise<unknown>;
}

export interface ReadyInfo {
	model: string | null;
	extensions: string[];
	failures: { source: string; message: string }[];
	resources: { contextFiles: string[]; skills: string[]; prompts: string[] };
	/** Slash commands that pi plugins add, such as /gateway. */
	commands?: { name: string; description: string }[];
}

export class AgentClient {
	private host: HostProcess | undefined;
	private ready: Promise<ReadyInfo> | undefined;
	private readonly stateListeners = new Map<number, Set<(state: ChatState) => void>>();
	private readonly statuses = new Map<number, Map<string, string>>();
	private readonly statusListeners = new Set<(conversationId: number) => void>();

	constructor(private readonly options: AgentClientOptions) {}

	/** Writes the helper bundled into this build; true when its dependencies need installing. */
	prepare(files: Record<string, string> = AGENT_FILES): boolean {
		const dir = this.options.agentDir;
		mkdirSync(dir, { recursive: true });
		const changed = (name: string) => {
			const path = join(dir, name);
			return !existsSync(path) || readFileSync(path, "utf8") !== files[name];
		};
		const dependenciesChanged = changed("package.json");
		// The patch edits the adapter where npm installed it, so a new patch needs an unpatched copy.
		const patchChanged = "patch-adapter.mjs" in files && changed("patch-adapter.mjs");
		for (const [name, content] of Object.entries(files)) {
			if (changed(name)) writeFileSync(join(dir, name), content);
		}
		if (patchChanged) rmSync(join(dir, "node_modules", "@elflodge", "pi-durable-extension-adapter"), { recursive: true, force: true });
		return dependenciesChanged || patchChanged || !existsSync(join(dir, "node_modules"));
	}

	install(): Promise<void> {
		return new Promise((resolve, reject) => {
			const child = spawn("npm", ["install", "--omit=dev", "--no-audit", "--no-fund"], {
				cwd: this.options.agentDir,
				env: this.env(),
				shell: process.platform === "win32",
			});
			let output = "";
			child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
			child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
			child.on("error", reject);
			child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`npm install failed (${code}): ${output.slice(-1500)}`))));
		});
	}

	start(): Promise<ReadyInfo> {
		if (this.ready && this.host?.running) return this.ready;
		const host = new HostProcess({
			command: this.options.nodePath,
			args: [join(this.options.agentDir, "host.js"), this.options.vault, this.options.dataDir],
			cwd: this.options.vault,
			env: this.env(),
		});
		this.host = host;
		this.statuses.clear();
		this.ready = new Promise<ReadyInfo>((resolve, reject) => {
			host.onRecord((record) => {
				if (record.type === "ready") resolve(record as unknown as ReadyInfo);
				else if (record.type === "state") this.emit(record);
				else if (record.type === "dialog" && record.method === "status") this.setStatus(record as unknown as DialogRequest);
				else if (record.type === "dialog") void this.answer(record as unknown as DialogRequest);
			});
			void host.closed().then((error) => {
				this.options.log(error.message);
				reject(error);
			});
		});
		const watched = [...this.stateListeners.keys()];
		void this.ready
			.then(() => Promise.all(watched.map((conversationId) => host.request({ type: "watch", conversationId }))))
			.catch(() => undefined);
		return this.ready;
	}

	async stop(): Promise<void> {
		await this.host?.close();
		this.host = undefined;
		this.ready = undefined;
	}

	async conversation(conversationId: number | undefined, notePath: string): Promise<number> {
		const data = await this.request<{ conversationId: number }>({ type: "conversation", conversationId, notePath });
		return data.conversationId;
	}

	async watch(conversationId: number, listener: (state: ChatState) => void): Promise<() => Promise<void>> {
		let listeners = this.stateListeners.get(conversationId);
		if (!listeners) this.stateListeners.set(conversationId, (listeners = new Set()));
		listeners.add(listener);
		await this.request({ type: "watch", conversationId });
		return async () => {
			listeners.delete(listener);
			if (listeners.size > 0) return;
			this.stateListeners.delete(conversationId);
			if (this.host?.running) await this.request({ type: "unwatch", conversationId });
		};
	}

	prompt(conversationId: number, text: string, images: ImageAttachment[] = []): Promise<unknown> {
		return this.request({ type: "prompt", conversationId, text, images });
	}

	image(conversationId: number, ref: ImageRef): Promise<ImageAttachment> {
		return this.request({ type: "image", conversationId, ...ref });
	}

	/** Takes a queued message back and returns its images; undefined when pi already started on it. */
	async unqueue(conversationId: number, messageId: number): Promise<ImageAttachment[] | undefined> {
		return (await this.request<{ images?: ImageAttachment[] }>({ type: "unqueue", conversationId, messageId })).images;
	}

	abort(conversationId: number): Promise<unknown> {
		return this.request({ type: "abort", conversationId });
	}

	async compact(conversationId: number, instructions?: string): Promise<CompactResult> {
		return (await this.request<{ result: CompactResult }>({ type: "compact", conversationId, instructions })).result;
	}

	/** Takes a change that pi made to a file back out; `changeId` is its NoteChange id. */
	undo(conversationId: number, changeId: number): Promise<unknown> {
		return this.request({ type: "undo", conversationId, changeId });
	}

	async quick(text: string, notePath: string | undefined, model?: string): Promise<string> {
		return (await this.request<{ answer: string }>({ type: "quick", text, notePath, model })).answer;
	}

	async models(): Promise<string[]> {
		return (await this.request<{ models: string[] }>({ type: "models" })).models;
	}

	async rewrite(passage: string, request: string, notePath: string, model?: string): Promise<string> {
		return (await this.request<{ text: string }>({ type: "rewrite", passage, request, notePath, model })).text;
	}

	async terminalSessions(): Promise<TerminalSession[]> {
		return (await this.request<{ sessions: TerminalSession[] }>({ type: "terminalSessions" })).sessions;
	}

	async importSession(path: string, notePath: string): Promise<number> {
		return (await this.request<{ conversationId: number }>({ type: "importSession", path, notePath })).conversationId;
	}

	exportSession(conversationId: number): Promise<{ path: string; sessionId: string }> {
		return this.request({ type: "exportSession", conversationId });
	}

	settings(conversationId: number): Promise<ConversationSettings> {
		return this.request({ type: "settings", conversationId });
	}

	configure(conversationId: number, change: SettingsChange): Promise<ConversationSettings> {
		return this.request({ type: "configure", conversationId, ...change });
	}

	/** Status-line texts pi plugins set for `conversationId` with ctx.ui.setStatus, by key, such as "mode". */
	status(conversationId: number | undefined): ReadonlyMap<string, string> {
		return (conversationId !== undefined && this.statuses.get(conversationId)) || new Map();
	}

	onStatus(listener: (conversationId: number) => void): () => void {
		this.statusListeners.add(listener);
		return () => this.statusListeners.delete(listener);
	}

	private setStatus({ conversationId, args }: DialogRequest): void {
		const [key, text] = args as [string, string | null];
		let texts = this.statuses.get(conversationId);
		if (!texts) this.statuses.set(conversationId, (texts = new Map()));
		if (text) texts.set(key, text.replace(/\x1b\[[0-9;]*m/g, ""));
		else texts.delete(key);
		for (const listener of this.statusListeners) listener(conversationId);
	}

	private async answer(request: DialogRequest): Promise<void> {
		const value = await (this.options.dialog?.(request) ?? Promise.resolve(undefined)).catch(() => undefined);
		if (request.method !== "notify") await this.host?.request({ type: "answer", dialogId: request.dialogId, value }).catch(() => undefined);
	}

	private async request<T>(command: HostRecord): Promise<T> {
		await this.start();
		return this.host!.request<T>(command);
	}

	private emit(record: HostRecord): void {
		for (const listener of this.stateListeners.get(record.conversationId as number) ?? []) listener(record.state as ChatState);
	}

	private env(): NodeJS.ProcessEnv {
		const path = [dirname(this.options.nodePath), ...EXTRA_PATH, process.env.PATH ?? ""].join(delimiter);
		return { ...process.env, PATH: path };
	}
}

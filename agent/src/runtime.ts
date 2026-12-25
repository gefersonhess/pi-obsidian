import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
	AssistantEntry,
	createRegistry,
	Harness,
	MemoryStorage,
	type Conversation,
	type ConversationId,
	type EntryId,
	type Extension,
	type ModelRef,
	type Registry,
	type Storage,
	type SubmissionId,
	ToolResultEntry,
	UserEntry,
} from "@earendil-works/pi-durable";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { estimateContextTokens } from "@earendil-works/pi-ai/utils/estimate";
import { clampThinkingLevel, getSupportedThinkingLevels, type ImageContent, type ModelThinkingLevel, type Models, type UserMessage } from "@earendil-works/pi-ai";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { fitImage } from "@earendil-works/pi-durable/images/fit";
import { createNodePiImages } from "@earendil-works/pi-durable/images/pi-images/node";
import { CodingTools, imageLimits, type ImageProcessor } from "@earendil-works/pi-durable/tools";
import { DEFAULT_THINKING_LEVEL, type ChatState, type CompactResult, type ConversationSettings, type ImageAttachment, type ImageRef, type SettingsChange, type TerminalSession } from "../../src/protocol";
import { chatState, findChange, imagesOf, lastAnswer, queuedImages } from "./blocks";
import { recordNoteChanges, undoChange, UndoEntry } from "./note-changes";

const context = BACKGROUND_CONTEXT;
const WATCH_WINDOW = { min: 200, max: 400 };

export type InputResult = { action: "continue" } | { action: "transform"; text: string; images?: ImageContent[] } | { action: "handled" };

export interface AttachedExtensions {
	input(text: string, options?: { images?: readonly ImageContent[] }): Promise<InputResult>;
	/** Runs the extension slash command `name`; false when no extension has it. */
	command?(name: string, args: string): Promise<boolean>;
	close(): Promise<void>;
}

export type AttachExtensions = (target: {
	harness: Harness;
	conversation: Conversation;
	registry: Registry;
	cwd: string;
}) => Promise<AttachedExtensions>;

export interface RuntimeOptions {
	vault: string;
	storage: Storage;
	models: Models;
	model?: ModelRef;
	attach?: AttachExtensions;
	extensions?: Extension[];
	expand?: (text: string) => string;
	/** Where pi keeps its sessions; pi's default when absent. */
	sessionDir?: string;
}

interface Workspace {
	harness: Harness;
	registry: Registry;
}

export class AgentRuntime {
	private readonly attached = new Map<number, Promise<AttachedExtensions>>();
	/** What the user typed for messages whose sent text differs, such as an expanded prompt template. */
	private readonly typed = new Map<number, string>();

	private constructor(
		private readonly options: RuntimeOptions,
		private readonly main: Workspace,
		private readonly images: ImageProcessor,
	) {}

	static async open(options: RuntimeOptions): Promise<AgentRuntime> {
		const main = await openWorkspace(options, options.storage);
		main.harness.resume();
		return new AgentRuntime(options, main, await createNodePiImages());
	}

	/** Calls `listener` with the error if the conversations database fails, after which nothing here works. */
	onFailure(listener: (error: unknown) => void): void {
		void this.main.harness.closed.then((end) => end.kind === "failed" && listener(end.error));
	}

	/** Opens the conversation with `id`, or a new one when it is absent or unknown, tied to `notePath`. */
	async conversation(id: number | undefined, notePath: string): Promise<number> {
		const instructions = noteInstructions(this.options.vault, notePath);
		const existing = Number.isSafeInteger(id) ? await this.main.harness.conversation(id as ConversationId, context) : undefined;
		if (existing) {
			await existing.configure({ instructions }, context);
			return existing.id;
		}
		const created = await this.main.harness.createConversation(
			{ ownership: { kind: "ownerless" }, agent: this.agent(instructions) },
			context,
		);
		return created.id;
	}

	async watch(id: number, listener: (state: ChatState) => void): Promise<() => Promise<void>> {
		const conversation = await this.get(id);
		const watch = await conversation.watch(context, WATCH_WINDOW);
		let measuredAt: number | undefined;
		let contextTokens = 0;
		const report = async (view: typeof watch.value) => {
			const tail = view.entries.at(-1)?.id;
			if (tail !== measuredAt) {
				contextTokens = estimateContextTokens((await conversation.context(context)).messages).tokens;
				measuredAt = tail;
			}
			listener({ ...chatState(view, this.typed), ...(contextTokens > 0 && { contextTokens }) });
		};
		await report(watch.value);
		watch.start(async (call) => {
			if (call.kind === "value") await report(call.value);
		});
		return async () => {
			await watch.stop();
		};
	}

	async prompt(id: number, text: string, images: ImageAttachment[] = []): Promise<void> {
		const conversation = await this.get(id);
		const fitted = images.length > 0 ? await this.fit(conversation, images) : [];
		const extensions = await this.extensions(this.main, conversation);
		const content = await this.input(extensions, text, fitted);
		if (content === undefined) return;
		await conversation.commit(async (tx) => {
			const submission = await conversation.admit(tx, { type: "input", content });
			if (content !== text) this.typed.set(submission, text);
		}, context);
	}

	/** Takes a queued message back and returns its images; undefined when pi already started on it. */
	async unqueue(id: number, messageId: number): Promise<ImageAttachment[] | undefined> {
		const images = queuedImages(await snapshot(await this.get(id)), messageId);
		const outcome = await this.main.harness.abortSubmission(messageId as SubmissionId, context, id as ConversationId);
		return outcome === "aborted" ? images : undefined;
	}

	/** An image sent earlier in conversation `id`. */
	async image(id: number, { entryId, index }: ImageRef): Promise<ImageAttachment> {
		const query = { minEntryId: entryId as EntryId, maxEntryId: entryId as EntryId };
		const { items } = await (await this.get(id)).entries(query, 1, undefined, context);
		const image = imagesOf(items[0]?.model)[index];
		if (!image) throw new Error("The image is no longer in the conversation");
		return image;
	}

	/** Replaces the earlier messages pi works from with a summary, which keeps what `instructions` ask for. */
	async compact(id: number, instructions?: string): Promise<CompactResult> {
		const conversation = await this.get(id);
		await this.extensions(this.main, conversation);
		const task = await conversation.compact(instructions, context);
		const { outcome } = (await this.main.harness.waitForTask(task, context)).state;
		if (outcome.status === "aborted") return "cancelled";
		if (outcome.status === "orphaned") throw new Error(outcome.reason);
		if (outcome.status !== "completed") throw new Error(outcome.error.message);
		return outcome.result.submissionId === undefined ? "nothing" : "done";
	}

	/** pi sessions started in the vault, as from pi in the terminal, newest first. */
	async terminalSessions(): Promise<TerminalSession[]> {
		const sessions = await SessionManager.list(this.options.vault, this.options.sessionDir);
		return sessions
			.sort((a, b) => b.modified.getTime() - a.modified.getTime())
			.map((session) => ({
				path: session.path,
				id: session.id,
				title: session.name ?? session.firstMessage.slice(0, 80),
				modified: session.modified.getTime(),
				messageCount: session.messageCount,
			}));
	}

	/** Copies the pi session at `path` into a new conversation for `notePath`, to continue it here. */
	async importSession(path: string, notePath: string): Promise<number> {
		const { messages } = SessionManager.open(path, this.options.sessionDir).buildSessionContext();
		const id = await this.conversation(undefined, notePath);
		const conversationId = id as ConversationId;
		await (await this.get(id)).commit(async (tx) => {
			for (const message of messages) {
				if (message.role === "user") await tx.appendEntry(UserEntry, conversationId, { model: [message] });
				if (message.role === "assistant") await tx.appendEntry(AssistantEntry, conversationId, { model: [message] });
				if (message.role === "toolResult") await tx.appendEntry(ToolResultEntry, conversationId, { model: [message], data: { diagnostics: [] } });
			}
		}, context);
		return id;
	}

	/** Copies conversation `id` into a new pi session in the vault, which `pi --session <id>` continues in the terminal. */
	async exportSession(id: number): Promise<{ path: string; sessionId: string }> {
		const { messages } = await (await this.get(id)).context(context);
		const session = SessionManager.create(this.options.vault, this.options.sessionDir);
		for (const message of messages) {
			if (message.role === "user" || message.role === "assistant" || message.role === "toolResult") session.appendMessage(message);
		}
		return { path: session.getSessionFile()!, sessionId: session.getSessionId() };
	}

	/** The models the user is logged in to, as `provider/model`. */
	async models(): Promise<string[]> {
		await this.options.models.refresh({ allowNetwork: true, signal: AbortSignal.timeout(10_000) }).catch(() => undefined);
		return (await this.options.models.getAvailable()).map((model) => `${model.provider}/${model.id}`);
	}

	/** The model and thinking level `id` runs with: its own choice, else the default. */
	async settings(id: number): Promise<ConversationSettings> {
		const agent = await (await this.get(id)).agent(context);
		const model = agent.model && this.options.models.getModel(agent.model.provider, agent.model.modelId);
		return {
			model: agent.model ? `${agent.model.provider}/${agent.model.modelId}` : null,
			thinkingLevel: model ? clampThinkingLevel(model, agent.thinkingLevel) : agent.thinkingLevel,
			thinkingLevels: model ? getSupportedThinkingLevels(model) : [agent.thinkingLevel],
			...(model && model.contextWindow > 0 && { contextWindow: model.contextWindow }),
		};
	}

	async configure(id: number, change: SettingsChange): Promise<ConversationSettings> {
		await (await this.get(id)).configure(
			{
				...(change.model !== undefined && { model: modelRef(change.model) }),
				...(change.thinkingLevel !== undefined && { thinkingLevel: change.thinkingLevel as ModelThinkingLevel }),
			},
			context,
		);
		return this.settings(id);
	}

	async abort(id: number): Promise<void> {
		await (await this.get(id)).abort(context);
	}

	/** Takes one of the conversation's note changes back out of its file. */
	async undo(id: number, changeId: number): Promise<void> {
		const conversation = await this.get(id);
		const view = await snapshot(conversation);
		if (chatState(view).busy) throw new Error("pi is still working. Undo when it's done.");
		const change = findChange(view, changeId);
		if (!change) throw new Error("That change was already undone.");
		await undoChange(this.options.vault, change);
		await conversation.commit((tx) => tx.appendEntry(UndoEntry, conversation.id, { data: { changeId } }), context);
	}

	/** Runs `text` in a conversation that is thrown away afterwards, and returns its answer. */
	async quick(text: string, notePath: string | undefined, model?: string): Promise<string> {
		const scratch = await openWorkspace(this.options, new MemoryStorage());
		try {
			const conversation = await scratch.harness.createConversation(
				{ ownership: { kind: "ownerless" }, agent: this.agent(quickInstructions(this.options.vault, notePath), model) },
				context,
			);
			const extensions = this.options.attach
				? await this.options.attach({ ...scratch, conversation, cwd: this.options.vault })
				: undefined;
			try {
				const content = await this.input(extensions, text);
				if (content === undefined) return "";
				const settled = await (await conversation.submit({ type: "input", content }, context)).wait(context);
				const watch = await conversation.watch(context);
				const answer = lastAnswer(watch.value);
				await watch.stop();
				return answer || `No answer (${settled.status}).`;
			} finally {
				await extensions?.close();
			}
		} finally {
			await scratch.harness.close(context);
		}
	}

	/** Rewrites `passage` from `notePath` as `request` says, and returns only the new text. */
	async rewrite(passage: string, request: string, notePath: string, model?: string): Promise<string> {
		const scratch = await openWorkspace(this.options, new MemoryStorage());
		try {
			const conversation = await scratch.harness.createConversation(
				{ ownership: { kind: "ownerless" }, agent: this.agent(rewriteInstructions(notePath), model) },
				context,
			);
			const content = `${request}\n\n<passage>\n${passage}\n</passage>`;
			const settled = await (await conversation.submit({ type: "input", content }, context)).wait(context);
			const watch = await conversation.watch(context);
			const answer = lastAnswer(watch.value);
			await watch.stop();
			if (!answer) throw new Error(`No answer (${settled.status}).`);
			return answer.replace(/^```[\w-]*\n([\s\S]*?)\n```$/, "$1");
		} finally {
			await scratch.harness.close(context);
		}
	}

	async close(): Promise<void> {
		const attached = await Promise.allSettled(this.attached.values());
		for (const result of attached) if (result.status === "fulfilled") await result.value.close();
		await this.main.harness.close(context);
	}

	/** `images` within the limits of the conversation's model: a provider rejects larger ones, now and on every later turn. */
	private async fit(conversation: Conversation, images: ImageAttachment[]): Promise<ImageContent[]> {
		const { model: ref } = await conversation.agent(context);
		const model = ref && this.options.models.getModel(ref.provider, ref.modelId);
		if (model && !model.input.includes("image")) throw new Error(`${model.id} can't read images. Pick another model or remove them.`);
		return Promise.all(
			images.map(async ({ mimeType, data }) => {
				const result = await fitImage(Buffer.from(data, "base64"), mimeType, imageLimits(model), this.images);
				if (result.kind === "omitted") throw new Error("An image is damaged or isn't a kind pi can read. Remove it and send again.");
				return result.image;
			}),
		);
	}

	private async input(
		extensions: Promise<AttachedExtensions> | AttachedExtensions | undefined,
		text: string,
		given: ImageContent[] = [],
	): Promise<UserMessage["content"] | undefined> {
		const attached = await extensions;
		const [, name, args = ""] = /^\/(\S+)\s*([\s\S]*)$/.exec(text) ?? [];
		if (name && attached?.command && (await attached.command(name, args))) return undefined;
		const result = attached ? await attached.input(text, given.length > 0 ? { images: given } : undefined) : { action: "continue" as const };
		if (result.action === "handled") return undefined;
		const content = result.action === "transform" ? result.text : text;
		const images = (result.action === "transform" && result.images) || given;
		const expanded = this.options.expand ? this.options.expand(content) : content;
		if (images.length === 0) return expanded;
		return [...(expanded ? [{ type: "text" as const, text: expanded }] : []), ...images];
	}

	private agent(instructions: string, model?: string) {
		const ref = model ? modelRef(model) : this.options.model;
		return { instructions, cwd: this.options.vault, thinkingLevel: DEFAULT_THINKING_LEVEL, ...(ref ? { model: ref } : {}) };
	}

	private async get(id: number): Promise<Conversation> {
		const conversation = await this.main.harness.conversation(id as ConversationId, context);
		if (!conversation) throw new Error(`Unknown conversation ${id}`);
		return conversation;
	}

	private extensions(workspace: Workspace, conversation: Conversation): Promise<AttachedExtensions> | undefined {
		const attach = this.options.attach;
		if (!attach) return undefined;
		let attached = this.attached.get(conversation.id);
		if (!attached) {
			attached = attach({ ...workspace, conversation, cwd: this.options.vault });
			attached.catch(() => this.attached.delete(conversation.id));
			this.attached.set(conversation.id, attached);
		}
		return attached;
	}
}

async function snapshot(conversation: Conversation) {
	const watch = await conversation.watch(context, WATCH_WINDOW);
	await watch.stop();
	return watch.value;
}

async function openWorkspace(options: RuntimeOptions, storage: Storage): Promise<Workspace> {
	const registry = createRegistry();
	const extensions = [CodingTools, ...(options.extensions ?? []), recordNoteChanges(options.vault)];
	for (const extension of extensions) registry.install(extension);
	const harness = await Harness.open(
		storage,
		{
			models: options.models,
			registry,
			settings: { extensions },
			env: ({ cwd }) => new NodeExecutionEnv({ cwd: cwd ?? options.vault }),
		},
		context,
	);
	return { harness, registry };
}

function noteInstructions(vault: string, notePath: string): string {
	return [
		`You are working inside the user's Obsidian vault at ${vault}. File paths are relative to it.`,
		notePath
			? `This conversation belongs to the note "${notePath}". When the user says "this note", they mean that file; read it before answering about it.`
			: "This conversation is about the vault as a whole, not one note.",
		'The user mentions a note as @path, or @"path" when it has spaces. The @ and the quotes are not part of the path.',
	].join("\n");
}

function rewriteInstructions(notePath: string): string {
	return [
		`You rewrite a passage from the note "${notePath}" in the user's Obsidian vault, as the user asks.`,
		"Reply with only the rewritten passage, in the same Markdown style, with no preamble, explanation or code fences. Don't use tools or edit files.",
	].join("\n");
}

function quickInstructions(vault: string, notePath: string | undefined): string {
	return [
		`You are working inside the user's Obsidian vault at ${vault}. File paths are relative to it.`,
		notePath ? `The user has the note "${notePath}" open.` : "",
		"Do what the user asks directly in the vault, then answer in one or two sentences saying what you did.",
	]
		.filter(Boolean)
		.join("\n");
}

function modelRef(model: string): ModelRef {
	const slash = model.indexOf("/");
	if (slash <= 0) throw new Error(`Expected provider/model, got ${model}`);
	return { provider: model.slice(0, slash), modelId: model.slice(slash + 1) };
}

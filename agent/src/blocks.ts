import { CompactionEntry } from "@earendil-works/pi-durable";
import type { Block, ChatState, ImageAttachment, ImageRef, NoteChange, QueuedMessage } from "../../src/protocol";
import { type ChangeGroup, describeChange, type FileChange, groupChanges, UndoEntry } from "./note-changes";

interface Part {
	type: string;
	text?: string;
	name?: string;
	id?: string;
	arguments?: Record<string, unknown>;
	mimeType?: string;
	data?: string;
}

interface Message {
	role: string;
	content?: string | Part[];
	stopReason?: string;
	errorMessage?: string;
	toolCallId?: string;
	isError?: boolean;
	automatic?: boolean;
	details?: { change?: FileChange };
}

interface ViewLike {
	readonly entries: readonly { readonly id: number; readonly kind: string; readonly model?: readonly unknown[]; readonly data?: unknown }[];
	readonly docs: Readonly<Record<string, unknown>>;
}

interface Live {
	run?: unknown;
	generation?: { message?: Message; retry?: { error: string } };
	runFailure?: { reason: string; detail?: string };
	compactions?: { trigger: string }[];
}

interface Inbox {
	items: { id: number; mode: string; content?: Message["content"]; entry?: unknown }[];
}

const ARG_PREVIEW = 80;
const OUTPUT_LIMIT = 4000;
/** The entry pi-modes appends on every mode switch; the extension adapter prefixes it with `piext.`. */
const MODE_ENTRY = "piext.pi-mode";

/** `typed` has the text the user typed for queued messages that were expanded before being sent. */
export function chatState(view: ViewLike, typed: ReadonlyMap<number, string> = new Map()): ChatState {
	const live = (view.docs["pi.live"] ?? {}) as Live;
	const busy = live.run !== undefined;
	const mode = modeOf(view);
	const entries = messagesOf(view);
	const messages = entries.map(({ message }) => message);
	const images = new Map(view.entries.flatMap((entry) => imageRefs(entry)));
	const undone = undoneChanges(view);
	const answerEnds = answerEndsIn(messages, busy);

	const blocks: Block[] = [];
	const pushChanges = (end: number) => {
		const changes = answerChanges(entries, end).map((group) => ({ ...described(group), undone: undone.has(group.id) }));
		if (changes.length > 0) blocks.push({ kind: "changes", text: changes.map((change) => change.path).join(", "), changes });
	};
	messages.forEach((message, index) => {
		if (answerEnds.has(index)) pushChanges(index);
		if (message.role === "user") {
			const text = textOf(message.content).trim();
			const refs = images.get(message);
			if (text || refs) blocks.push({ kind: "user", text, ...(refs && { images: refs }) });
		}
		if (message.role === "summary") blocks.push({ kind: "summary", text: summaryOf(textOf(message.content)), automatic: message.automatic === true });
		if (message.role !== "assistant") return;
		const results = resultsAfter(messages, index);
		for (const part of partsOf(message.content)) {
			if (part.type === "text") pushAnswer(blocks, part.text ?? "");
			if (part.type === "toolCall") {
				const result = results.get(part.id);
				const status = result === undefined ? (busy ? "running" : "error") : result.isError === true ? "error" : "done";
				const output = result && clip(textOf(result.content));
				blocks.push({ kind: "tool", text: describeCall(part), status, args: JSON.stringify(part.arguments ?? {}, null, 2), ...(output && { output }) });
			}
		}
		if (message.stopReason === "error" && message.errorMessage) blocks.push({ kind: "notice", text: message.errorMessage });
	});
	if (live.generation?.message) pushAnswer(blocks, textOf(live.generation.message.content));
	if (live.generation?.retry) blocks.push({ kind: "notice", text: `Retrying: ${live.generation.retry.error}` });
	if (!busy && live.runFailure && live.runFailure.reason !== "aborted") {
		const { reason, detail } = live.runFailure;
		blocks.push({ kind: "notice", text: detail ? `${reason}: ${detail}` : reason });
	}
	if (answerEnds.has(messages.length)) pushChanges(messages.length);
	const summarizing = summarizingOf(live);
	return { blocks, queued: queuedMessages(view, typed), busy, ...(mode && { mode }), ...(summarizing && { summarizing }) };
}

/** Where answers end in `messages`: before each user message and, once pi is done, the end, but ahead of a summary made after the answer. */
function answerEndsIn(messages: Message[], busy: boolean): Set<number> {
	const ends = messages.flatMap((message, index) => (message.role === "user" ? [index] : []));
	if (!busy) ends.push(messages.length);
	return new Set(
		ends.map((end) => {
			while (messages[end - 1]?.role === "summary") end--;
			return end;
		}),
	);
}

function summarizingOf({ compactions = [] }: Live): ChatState["summarizing"] {
	if (compactions.length === 0) return undefined;
	return compactions.some((compaction) => compaction.trigger === "manual") ? "manual" : "automatic";
}

/** pi-durable wraps the summary in a note to the model. */
function summaryOf(text: string): string {
	return /<summary>\n([\s\S]*)\n<\/summary>$/.exec(text)?.[1] ?? text;
}

function queuedMessages(view: ViewLike, typed: ReadonlyMap<number, string>): QueuedMessage[] {
	return inboxOf(view)
		.filter((item) => item.mode !== "write" && item.entry === undefined)
		.map((item) => {
			const images = imageParts(item).length;
			return { id: item.id, text: typed.get(item.id) ?? textOf(item.content), ...(images > 0 && { images }) };
		});
}

/** The images waiting with queued message `id`. */
export function queuedImages(view: ViewLike, id: number): ImageAttachment[] {
	const item = inboxOf(view).find((each) => each.id === id);
	return item ? imageParts(item) : [];
}

function inboxOf(view: ViewLike): Inbox["items"] {
	return (view.docs["pi.inbox"] as Inbox | undefined)?.items ?? [];
}

/** The change with `id`, unless it was undone. */
export function findChange(view: ViewLike, id: number): ChangeGroup | undefined {
	if (undoneChanges(view).has(id)) return undefined;
	const entries = messagesOf(view);
	const start = entries.findIndex((entry) => entry.id === id);
	const next = entries.findIndex(({ message }, index) => index > start && message.role === "user");
	return answerChanges(entries, next === -1 ? entries.length : next).find((group) => group.id === id);
}

function messagesOf(view: ViewLike): { id: number; message: Message }[] {
	return view.entries.flatMap(({ id, kind, model = [], data }) => {
		const automatic = (data as { reason?: string } | undefined)?.reason !== "manual";
		return (model as Message[]).map((message) => ({ id, message: kind === CompactionEntry.kind ? { ...message, role: "summary", automatic } : message }));
	});
}

function undoneChanges(view: ViewLike): Set<number> {
	return new Set(view.entries.flatMap((entry) => (entry.kind === UndoEntry.kind ? [(entry.data as { changeId: number }).changeId] : [])));
}

/** What the answer whose messages end before `end` changed. */
function answerChanges(entries: { id: number; message: Message }[], end: number): ChangeGroup[] {
	let start = end;
	while (start > 0 && entries[start - 1]!.message.role !== "user") start--;
	return groupChanges(entries.slice(start, end).flatMap(({ id, message }) => (message.details?.change ? [{ id, change: message.details.change }] : [])));
}

/** Diffs are kept because the state is rebuilt for every streamed piece of an answer. */
const descriptions = new WeakMap<FileChange, Omit<NoteChange, "undone">>();

function described(group: ChangeGroup): Omit<NoteChange, "undone"> {
	let description = descriptions.get(group.last);
	if (!description) descriptions.set(group.last, (description = describeChange(group)));
	return description;
}

/** The workflow mode the pi-modes extension last recorded, such as `build`. */
function modeOf(view: ViewLike): string | undefined {
	for (let i = view.entries.length - 1; i >= 0; i--) {
		const entry = view.entries[i]!;
		const mode = (entry.data as { mode?: unknown } | undefined)?.mode;
		if (entry.kind === MODE_ENTRY && typeof mode === "string") return mode;
	}
	return undefined;
}

export function lastAnswer(view: ViewLike): string {
	const blocks = chatState(view).blocks;
	return [...blocks].reverse().find((block) => block.kind === "assistant")?.text ?? "";
}

/** The results of the tool calls of the assistant message at `index`. Some providers reuse call ids across turns. */
function resultsAfter(messages: Message[], index: number): Map<string | undefined, Message> {
	const results = new Map<string | undefined, Message>();
	for (const message of messages.slice(index + 1)) {
		if (message.role !== "toolResult") break;
		results.set(message.toolCallId, message);
	}
	return results;
}

function clip(text: string): string {
	return text.length > OUTPUT_LIMIT ? `${text.slice(0, OUTPUT_LIMIT)}\n… ${text.length - OUTPUT_LIMIT} more characters` : text;
}

function pushAnswer(blocks: Block[], text: string): void {
	if (text.trim()) blocks.push({ kind: "assistant", text: text.trim() });
}

/** The images in an entry's messages, in the order an ImageRef's index counts them. */
export function imagesOf(model: readonly unknown[] = []): ImageAttachment[] {
	return (model as Message[]).flatMap((message) => imageParts(message));
}

function imageRefs({ id, model = [] }: ViewLike["entries"][number]): [Message, ImageRef[]][] {
	let index = 0;
	return (model as Message[]).flatMap((message) => {
		const refs = imageParts(message).map(() => ({ entryId: id, index: index++ }));
		return refs.length > 0 ? [[message, refs] as [Message, ImageRef[]]] : [];
	});
}

function imageParts({ content }: Pick<Message, "content">): ImageAttachment[] {
	return partsOf(content)
		.filter((part) => part.type === "image")
		.map(({ mimeType = "", data = "" }) => ({ mimeType, data }));
}

function partsOf(content: Message["content"]): Part[] {
	return typeof content === "string" ? [{ type: "text", text: content }] : (content ?? []);
}

function textOf(content: Message["content"]): string {
	return partsOf(content)
		.filter((part) => part.type === "text")
		.map((part) => part.text ?? "")
		.join("\n");
}

function describeCall(call: Part): string {
	const args = call.arguments ?? {};
	const main = args.path ?? args.command ?? Object.values(args)[0];
	if (main === undefined) return String(call.name);
	const preview = typeof main === "string" ? main : JSON.stringify(main);
	return `${call.name} ${preview.length > ARG_PREVIEW ? `${preview.slice(0, ARG_PREVIEW)}…` : preview}`;
}
